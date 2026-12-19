package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"traveler-relay/internal/config"
	"traveler-relay/internal/hub"
	"traveler-relay/internal/server"
)

const defaultShutdownTimeout = 10 * time.Second

func main() {
	logger := newLogger()

	cfg, err := config.LoadFromEnv()
	if err != nil {
		logger.Error("加载环境变量配置失败", "err", err)
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := run(ctx, cfg, logger, nil); err != nil {
		logger.Error("Traveler-relay 运行异常退出", "err", err)
		os.Exit(1)
	}
}

// run 装配全部组件、监听网络并在 ctx 取消（收到 SIGTERM/SIGINT）后执行优雅排空与关闭。
// onReady 回调用于测试或外部探活获知实际绑定地址。
func run(ctx context.Context, cfg config.Config, logger *slog.Logger, onReady func(addr string, mgr *hub.Manager)) error {
	if logger == nil {
		logger = slog.Default()
	}

	metrics := server.NewMetrics()
	manager := hub.NewManager(cfg, metrics, logger)
	handler := server.NewHandler(manager, metrics, logger)
	httpSrv := server.NewHTTPServer(cfg, handler)

	ln, err := net.Listen("tcp", cfg.ListenAddr())
	if err != nil {
		return fmt.Errorf("监听地址 %s 失败: %w", cfg.ListenAddr(), err)
	}

	logger.Info("Traveler-relay 中转服务已启动",
		"listen_addr", ln.Addr().String(),
		"drain", cfg.Drain,
		"max_connections", cfg.MaxConnections,
		"ingress_budget_bytes", cfg.IngressBudgetBytes,
		"delivery_timeout_ms", cfg.DeliveryTimeoutMs,
		"control_queue_bytes", cfg.ControlQueueBytes,
		"data_attach_timeout_ms", cfg.DataAttachTimeoutMs,
		"http_idle_timeout_ms", cfg.HTTPIdleTimeoutMs,
		"auth_secret_enabled", cfg.AuthSecret != "",
	)

	if onReady != nil {
		onReady(ln.Addr().String(), manager)
	}

	serveErrCh := make(chan error, 1)
	go func() {
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErrCh <- err
			return
		}
		serveErrCh <- nil
	}()

	select {
	case err := <-serveErrCh:
		return err
	case <-ctx.Done():
		logger.Info("收到退出信号，开始优雅排空与停机")
		manager.SetDraining(true)

		shutdownCtx, cancel := context.WithTimeout(context.Background(), defaultShutdownTimeout)
		defer cancel()

		var errs []error
		if err := httpSrv.Shutdown(shutdownCtx); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errs = append(errs, fmt.Errorf("关闭 HTTP 监听失败: %w", err))
		}
		if err := manager.Shutdown(shutdownCtx); err != nil {
			errs = append(errs, fmt.Errorf("排空活跃 WebSocket 会话超时: %w", err))
		}
		if err := <-serveErrCh; err != nil {
			errs = append(errs, err)
		}

		logger.Info("Traveler-relay 已完成优雅关闭")
		return errors.Join(errs...)
	}
}

func newLogger() *slog.Logger {
	level := slog.LevelInfo
	switch strings.ToLower(strings.TrimSpace(os.Getenv("TRAVELER_RELAY_LOG_LEVEL"))) {
	case "debug":
		level = slog.LevelDebug
	case "warn":
		level = slog.LevelWarn
	case "error":
		level = slog.LevelError
	}

	opts := &slog.HandlerOptions{Level: level}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("TRAVELER_RELAY_LOG_FORMAT")), "text") {
		return slog.New(slog.NewTextHandler(os.Stdout, opts))
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, opts))
}
