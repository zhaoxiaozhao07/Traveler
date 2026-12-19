package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/coder/websocket"

	"traveler-relay/internal/config"
	"traveler-relay/internal/hub"
	"traveler-relay/internal/protocol"
)

func TestRunGracefulShutdownDrainsAndClosesConnections(t *testing.T) {
	cfg := config.Defaults()
	cfg.Host = "127.0.0.1"
	cfg.Port = 0 // 随机可用端口
	cfg.PingInterval = -1

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	type readyInfo struct {
		addr string
		mgr  *hub.Manager
	}
	readyCh := make(chan readyInfo, 1)
	errCh := make(chan error, 1)

	go func() {
		errCh <- run(ctx, cfg, logger, func(addr string, mgr *hub.Manager) {
			readyCh <- readyInfo{addr: addr, mgr: mgr}
		})
	}()

	var info readyInfo
	select {
	case info = <-readyCh:
	case err := <-errCh:
		t.Fatalf("服务未能正常启动: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatalf("等待服务就绪超时")
	}

	// 验证 /health 与 /ready 正常返回 200
	resp, err := http.Get("http://" + info.addr + "/ready")
	if err != nil {
		t.Fatalf("访问 /ready 失败: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("启动后 /ready 期望 200，实际 %d", resp.StatusCode)
	}

	// 建立活跃的 Control WS 连接
	dialCtx, dialCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer dialCancel()
	wsConn, _, err := websocket.Dial(dialCtx, "ws://"+info.addr+"/ws?serverId=srv_shutdown&role=server&v=2", nil)
	if err != nil {
		t.Fatalf("连接 WS 失败: %v", err)
	}
	defer wsConn.CloseNow()

	// 读取初始 sync 确保连接已完全注册
	readCtx, readCancel := context.WithTimeout(context.Background(), time.Second)
	_, _, err = wsConn.Read(readCtx)
	readCancel()
	if err != nil {
		t.Fatalf("读取初始 sync 失败: %v", err)
	}

	// 取消上下文模拟收到 SIGTERM / SIGINT 信号
	cancel()

	// 活跃连接应收到 1012 Server disconnected
	closeCtx, closeCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer closeCancel()
	_, _, err = wsConn.Read(closeCtx)
	var ce websocket.CloseError
	if !errors.As(err, &ce) || ce.Code != protocol.CloseServiceRestart {
		t.Fatalf("停机排空期望活跃连接收到 1012，实际 err=%v", err)
	}

	select {
	case runErr := <-errCh:
		if runErr != nil {
			t.Fatalf("优雅关闭应返回 nil，实际错误: %v", runErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("等待 run 优雅退出超时")
	}

	if st := info.mgr.Stats(); st.ActiveWebSockets != 0 || !st.Draining {
		t.Fatalf("关闭后状态异常: %+v", st)
	}
}
