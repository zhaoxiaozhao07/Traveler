package server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"traveler-relay/internal/config"
	"traveler-relay/internal/hub"
	"traveler-relay/internal/protocol"
)

type testRelayEnv struct {
	srv     *httptest.Server
	manager *hub.Manager
	metrics *Metrics
	wsBase  string
	httpURL string
}

func startTestRelay(t *testing.T, mutate func(*config.Config)) *testRelayEnv {
	t.Helper()
	cfg := config.Defaults()
	cfg.PingInterval = -1 // 默认测试不触发高频后台心跳，保活单测单独开启
	if mutate != nil {
		mutate(&cfg)
	}

	metrics := NewMetrics()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	manager := hub.NewManager(cfg, metrics, logger)
	handler := NewHandler(manager, metrics, logger)

	srv := httptest.NewUnstartedServer(handler)
	srv.Config = NewHTTPServer(cfg, handler)
	srv.Start()

	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = manager.Shutdown(ctx)
		srv.Close()
	})

	wsBase := "ws" + strings.TrimPrefix(srv.URL, "http")
	return &testRelayEnv{
		srv:     srv,
		manager: manager,
		metrics: metrics,
		wsBase:  wsBase,
		httpURL: srv.URL,
	}
}

func dialWS(t *testing.T, url string, opts *websocket.DialOptions) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, url, opts)
	if err != nil {
		t.Fatalf("连接 WebSocket 失败 (%s): %v", url, err)
	}
	conn.SetReadLimit(protocol.MaxDataPayloadBytes)
	return conn
}

func readJSONTimeout(t *testing.T, conn *websocket.Conn, timeout time.Duration) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	msgType, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("读取 JSON 帧失败: %v", err)
	}
	if msgType != websocket.MessageText {
		t.Fatalf("期望文本帧，实际为 %v", msgType)
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("反序列化 JSON 帧失败 (%q): %v", string(data), err)
	}
	return out
}

func expectClose(t *testing.T, conn *websocket.Conn, timeout time.Duration, wantCode websocket.StatusCode, wantReasonSubstr string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	for {
		_, _, err := conn.Read(ctx)
		if err != nil {
			var ce websocket.CloseError
			if !errors.As(err, &ce) {
				t.Fatalf("期望收到 CloseError(code=%d)，实际错误: %v", wantCode, err)
			}
			if ce.Code != wantCode {
				t.Fatalf("期望关闭码 %d，实际收到 %d (reason=%q)", wantCode, ce.Code, ce.Reason)
			}
			if wantReasonSubstr != "" && !strings.Contains(ce.Reason, wantReasonSubstr) {
				t.Fatalf("期望关闭原因包含 %q，实际收到 %q", wantReasonSubstr, ce.Reason)
			}
			return
		}
	}
}

func waitCondition(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("等待条件超时: %s", desc)
}

func generateValidPubKeyB64(t *testing.T) string {
	t.Helper()
	priv, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("生成 X25519 密钥失败: %v", err)
	}
	return base64.StdEncoding.EncodeToString(priv.PublicKey().Bytes())
}

func TestOperationsEndpointsAndMetricsFormat(t *testing.T) {
	env := startTestRelay(t, nil)

	// /health
	resp, err := http.Get(env.httpURL + "/health")
	if err != nil {
		t.Fatalf("请求 /health 失败: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != `{"status":"ok"}` {
		t.Fatalf("/health 响应异常: status=%d body=%q", resp.StatusCode, string(body))
	}

	// /ready
	resp, err = http.Get(env.httpURL + "/ready")
	if err != nil {
		t.Fatalf("请求 /ready 失败: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != `{"status":"ready"}` {
		t.Fatalf("/ready 响应异常: status=%d body=%q", resp.StatusCode, string(body))
	}

	// /metrics
	resp, err = http.Get(env.httpURL + "/metrics")
	if err != nil {
		t.Fatalf("请求 /metrics 失败: %v", err)
	}
	body, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/metrics 状态码应为 200，实际 %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != MetricsContentType {
		t.Fatalf("/metrics Content-Type 期望 %q，实际 %q", MetricsContentType, ct)
	}
	text := string(body)
	for _, metricName := range []string{
		"paseo_relay_ready",
		"paseo_relay_active_websockets",
		"paseo_relay_active_sessions",
		"paseo_relay_forwarded_frames_total",
		"paseo_relay_forwarded_bytes_total",
		"paseo_relay_handshake_rejections_total",
		"paseo_relay_slow_consumer_closes_total",
	} {
		if !strings.Contains(text, metricName) {
			t.Fatalf("/metrics 缺少核心指标 %s", metricName)
		}
	}

	// 未知路径 -> 404
	resp, err = http.Get(env.httpURL + "/unknown")
	if err != nil {
		t.Fatalf("请求 /unknown 失败: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("未知路径期望 404，实际 %d", resp.StatusCode)
	}
}

func TestWSUpgradeValidationAndAuthSecret(t *testing.T) {
	const secret = "relay-private-secret"
	env := startTestRelay(t, func(cfg *config.Config) {
		cfg.AuthSecret = secret
	})

	// 1. 未带密钥 -> 401
	resp, err := http.Get(env.httpURL + "/ws?role=client&serverId=s1&v=2")
	if err != nil {
		t.Fatalf("请求失败: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized || string(body) != protocol.ErrMsgUnauthorized {
		t.Fatalf("未鉴权期望 401 Unauthorized，实际 status=%d body=%q", resp.StatusCode, string(body))
	}

	// 2. 带正确密钥但参数非法 -> 400 + 精确错误消息
	badQueries := []struct {
		query string
		want  string
	}{
		{"serverId=s1&v=2", protocol.ErrMsgInvalidRole},
		{"role=bad&serverId=s1&v=2", protocol.ErrMsgInvalidRole},
		{"role=client&v=2", protocol.ErrMsgMissingServerID},
		{"role=client&serverId=" + strings.Repeat("a", 257) + "&v=2", protocol.ErrMsgServerIDTooLong},
		{"role=client&serverId=s1&v=9", protocol.ErrMsgInvalidVersion},
		{"role=client&serverId=s1&v=2&connectionId=" + strings.Repeat("c", 257), protocol.ErrMsgConnectionIDTooLong},
	}
	for _, tc := range badQueries {
		req, _ := http.NewRequest(http.MethodGet, env.httpURL+"/ws?"+tc.query, nil)
		req.Header.Set("x-relay-secret", secret)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("请求失败: %v", err)
		}
		b, _ := io.ReadAll(r.Body)
		r.Body.Close()
		if r.StatusCode != http.StatusBadRequest || string(b) != tc.want {
			t.Fatalf("query=%q 期望 400 %q，实际 %d %q", tc.query, tc.want, r.StatusCode, string(b))
		}
	}

	// 3. 参数与密钥均正确但非 Upgrade 请求 -> 426
	req426, _ := http.NewRequest(http.MethodGet, env.httpURL+"/ws?role=client&serverId=s1&v=2", nil)
	req426.Header.Set("x-relay-secret", secret)
	r426, err := http.DefaultClient.Do(req426)
	if err != nil {
		t.Fatalf("请求失败: %v", err)
	}
	r426.Body.Close()
	if r426.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("非 WebSocket Upgrade 期望 426，实际 %d", r426.StatusCode)
	}

	// 4. 通过 Header 与 Query 双方式成功升级 WebSocket
	headers := http.Header{"x-relay-secret": {secret}}
	ctrl := dialWS(t, env.wsBase+"/ws?role=server&serverId=auth_srv&v=2", &websocket.DialOptions{HTTPHeader: headers})
	syncMsg := readJSONTimeout(t, ctrl, time.Second)
	if syncMsg["type"] != "sync" {
		t.Fatalf("期望收到 sync，实际: %v", syncMsg)
	}

	client := dialWS(t, env.wsBase+"/ws?role=client&serverId=auth_srv&v=2&relaySecret="+secret, nil)
	connMsg := readJSONTimeout(t, ctrl, time.Second)
	if connMsg["type"] != "connected" {
		t.Fatalf("期望收到 connected，实际: %v", connMsg)
	}

	_ = client.Close(websocket.StatusNormalClosure, "bye")
	_ = ctrl.Close(websocket.StatusNormalClosure, "bye")
	waitCondition(t, 2*time.Second, "连接归零", func() bool {
		return env.manager.Stats().ActiveWebSockets == 0
	})
}

func TestV2PairingPendingBufferFlushAndBidirectionalForward(t *testing.T) {
	env := startTestRelay(t, nil)

	control := dialWS(t, env.wsBase+"/ws?serverId=srv_pair&role=server&v=2", nil)
	defer control.CloseNow()

	// 1. Control 首次上线收到空 sync
	syncMsg := readJSONTimeout(t, control, time.Second)
	if syncMsg["type"] != "sync" || len(syncMsg["connectionIds"].([]any)) != 0 {
		t.Fatalf("初始 sync 应为空数组，实际: %v", syncMsg)
	}

	// 2. Client 接入（不传 connectionId，自动分配 conn_<16hex>）
	client := dialWS(t, env.wsBase+"/ws?serverId=srv_pair&role=client&v=2", nil)
	defer client.CloseNow()

	connectedMsg := readJSONTimeout(t, control, time.Second)
	if connectedMsg["type"] != "connected" {
		t.Fatalf("期望 connected 通知，实际: %v", connectedMsg)
	}
	connID, _ := connectedMsg["connectionId"].(string)
	if !strings.HasPrefix(connID, "conn_") || len(connID) != 21 {
		t.Fatalf("自动生成的 connectionId 格式异常: %q", connID)
	}

	// 3. 在 Data WS 尚未配对前，Client 先发合法 e2ee_hello 文本帧和一条二进制密文帧
	helloBytes, _ := json.Marshal(map[string]any{
		"type": "e2ee_hello",
		"key":  generateValidPubKeyB64(t),
	})
	ctx := context.Background()
	if err := client.Write(ctx, websocket.MessageText, helloBytes); err != nil {
		t.Fatalf("发送 e2ee_hello 失败: %v", err)
	}
	binPayload := []byte{0x00, 0x01, 0xFE, 0xFF, 0x42}
	if err := client.Write(ctx, websocket.MessageBinary, binPayload); err != nil {
		t.Fatalf("发送二进制缓冲帧失败: %v", err)
	}

	// 确认字节已计入全局预算
	waitCondition(t, time.Second, "预握手帧已入缓冲", func() bool {
		return env.manager.Stats().ReservedBytes == int64(len(helloBytes)+len(binPayload))
	})

	// 4. Daemon Data WS attach 后，应严格按序收到两帧冲刷数据
	dataWS := dialWS(t, fmt.Sprintf("%s/ws?serverId=srv_pair&role=server&v=2&connectionId=%s", env.wsBase, connID), nil)
	defer dataWS.CloseNow()

	rCtx, rCancel := context.WithTimeout(ctx, 2*time.Second)
	defer rCancel()

	t1, p1, err := dataWS.Read(rCtx)
	if err != nil || t1 != websocket.MessageText || !bytes.Equal(p1, helloBytes) {
		t.Fatalf("第 1 帧冲刷不匹配: type=%v err=%v", t1, err)
	}
	t2, p2, err := dataWS.Read(rCtx)
	if err != nil || t2 != websocket.MessageBinary || !bytes.Equal(p2, binPayload) {
		t.Fatalf("第 2 帧冲刷不匹配: type=%v err=%v", t2, err)
	}

	// 5. 配对后双向透传
	if err := dataWS.Write(ctx, websocket.MessageText, []byte(`{"type":"e2ee_ready"}`)); err != nil {
		t.Fatalf("Daemon 写入 e2ee_ready 失败: %v", err)
	}
	tc, pc, err := client.Read(rCtx)
	if err != nil || tc != websocket.MessageText || string(pc) != `{"type":"e2ee_ready"}` {
		t.Fatalf("Client 读取 e2ee_ready 失败: type=%v payload=%q err=%v", tc, string(pc), err)
	}

	// 6. Client 主动断开 -> Daemon Data WS 收 1001 Client disconnected，Control 收 disconnected
	_ = client.Close(websocket.StatusNormalClosure, "client bye")
	expectClose(t, dataWS, 2*time.Second, protocol.CloseGoingAway, protocol.ReasonClientDisconnected)

	discMsg := readJSONTimeout(t, control, 2*time.Second)
	if discMsg["type"] != "disconnected" || discMsg["connectionId"] != connID {
		t.Fatalf("期望 disconnected(%s)，实际: %v", connID, discMsg)
	}

	_ = control.Close(websocket.StatusNormalClosure, "control bye")
	waitCondition(t, 2*time.Second, "连接与会话与预算全部归零", func() bool {
		st := env.manager.Stats()
		return st.ActiveWebSockets == 0 && st.ActiveSessions == 0 && st.ReservedBytes == 0
	})
}

func TestV2DaemonDisconnectClosesClientWith1012(t *testing.T) {
	env := startTestRelay(t, nil)

	client := dialWS(t, env.wsBase+"/ws?serverId=srv_dd&role=client&v=2&connectionId=c_dd", nil)
	defer client.CloseNow()
	dataWS := dialWS(t, env.wsBase+"/ws?serverId=srv_dd&role=server&v=2&connectionId=c_dd", nil)
	defer dataWS.CloseNow()

	_ = dataWS.Close(websocket.StatusNormalClosure, "daemon restart")
	expectClose(t, client, 2*time.Second, protocol.CloseServiceRestart, protocol.ReasonServerDisconnected)
}

func TestV2ControlReplacementAndSyncActiveClients(t *testing.T) {
	env := startTestRelay(t, nil)

	oldCtrl := dialWS(t, env.wsBase+"/ws?serverId=srv_rep&role=server&v=2", nil)
	defer oldCtrl.CloseNow()
	_ = readJSONTimeout(t, oldCtrl, time.Second)

	client := dialWS(t, env.wsBase+"/ws?serverId=srv_rep&role=client&v=2&connectionId=clt_alive", nil)
	defer client.CloseNow()
	_ = readJSONTimeout(t, oldCtrl, time.Second) // connected

	// 新 Control WS 上线：顶替旧 Control（1008），并下发当前活跃客户端 sync
	newCtrl := dialWS(t, env.wsBase+"/ws?serverId=srv_rep&role=server&v=2", nil)
	defer newCtrl.CloseNow()

	expectClose(t, oldCtrl, 2*time.Second, protocol.ClosePolicyViolation, protocol.ReasonReplacedByNewConn)

	syncMsg := readJSONTimeout(t, newCtrl, time.Second)
	ids, _ := syncMsg["connectionIds"].([]any)
	if syncMsg["type"] != "sync" || len(ids) != 1 || ids[0] != "clt_alive" {
		t.Fatalf("新 Control 应收到包含 clt_alive 的 sync，实际: %v", syncMsg)
	}
}

func TestV2DaemonDataReplacementKeepsClientAlive(t *testing.T) {
	env := startTestRelay(t, nil)

	client := dialWS(t, env.wsBase+"/ws?serverId=srv_drep&role=client&v=2&connectionId=c_same", nil)
	defer client.CloseNow()

	oldData := dialWS(t, env.wsBase+"/ws?serverId=srv_drep&role=server&v=2&connectionId=c_same", nil)
	defer oldData.CloseNow()

	newData := dialWS(t, env.wsBase+"/ws?serverId=srv_drep&role=server&v=2&connectionId=c_same", nil)
	defer newData.CloseNow()

	expectClose(t, oldData, 2*time.Second, protocol.ClosePolicyViolation, protocol.ReasonReplacedByNewConn)

	// 验证 Client 仍存活且能与新 Data WS 正常通信
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := newData.Write(ctx, websocket.MessageText, []byte("from-new-data")); err != nil {
		t.Fatalf("新 Data WS 写入失败: %v", err)
	}
	_, payload, err := client.Read(ctx)
	if err != nil || string(payload) != "from-new-data" {
		t.Fatalf("Client 应继续收到新 Data WS 的消息，实际 payload=%q err=%v", string(payload), err)
	}
}

func TestV2ControlPingPongAndInvalidMessages(t *testing.T) {
	env := startTestRelay(t, nil)

	// 1. 合法 ping -> pong 并递增转发指标
	ctrl := dialWS(t, env.wsBase+"/ws?serverId=srv_ctrl&role=server&v=2", nil)
	_ = readJSONTimeout(t, ctrl, time.Second) // sync
	beforeFrames := env.metrics.ForwardedFrames()
	beforeBytes := env.metrics.ForwardedBytes()

	ctx := context.Background()
	if err := ctrl.Write(ctx, websocket.MessageText, []byte(`{"type":"ping"}`)); err != nil {
		t.Fatalf("发送 control ping 失败: %v", err)
	}
	pong := readJSONTimeout(t, ctrl, time.Second)
	if pong["type"] != "pong" {
		t.Fatalf("期望 pong 响应，实际: %v", pong)
	}
	if _, ok := pong["ts"].(float64); !ok {
		t.Fatalf("pong 缺少数值型 ts 字段: %v", pong)
	}
	if env.metrics.ForwardedFrames() != beforeFrames+1 || env.metrics.ForwardedBytes() <= beforeBytes {
		t.Fatalf("pong 应计入转发指标: before=(%d,%d) after=(%d,%d)",
			beforeFrames, beforeBytes, env.metrics.ForwardedFrames(), env.metrics.ForwardedBytes())
	}
	_ = ctrl.Close(websocket.StatusNormalClosure, "ok")

	// 2. 非法 JSON 文本 -> 1003
	ctrlBadJSON := dialWS(t, env.wsBase+"/ws?serverId=srv_ctrl_bad1&role=server&v=2", nil)
	_ = readJSONTimeout(t, ctrlBadJSON, time.Second)
	_ = ctrlBadJSON.Write(ctx, websocket.MessageText, []byte(`{"type":"unknown"}`))
	expectClose(t, ctrlBadJSON, 2*time.Second, protocol.CloseUnsupportedData, "")

	// 3. Binary 控制帧 -> 1003
	ctrlBin := dialWS(t, env.wsBase+"/ws?serverId=srv_ctrl_bad2&role=server&v=2", nil)
	_ = readJSONTimeout(t, ctrlBin, time.Second)
	_ = ctrlBin.Write(ctx, websocket.MessageBinary, []byte(`{"type":"ping"}`))
	expectClose(t, ctrlBin, 2*time.Second, protocol.CloseUnsupportedData, "")

	// 4. 超过 64 KiB 控制帧 -> 1009
	ctrlBig := dialWS(t, env.wsBase+"/ws?serverId=srv_ctrl_big&role=server&v=2", nil)
	_ = readJSONTimeout(t, ctrlBig, time.Second)
	oversize := bytes.Repeat([]byte(" "), int(protocol.MaxControlPayloadBytes)+1)
	_ = ctrlBig.Write(ctx, websocket.MessageText, oversize)
	expectClose(t, ctrlBig, 2*time.Second, protocol.CloseMessageTooBig, "")
}

func TestV2PendingBufferOverflowFrameCountAndBytes(t *testing.T) {
	env := startTestRelay(t, nil)
	ctx := context.Background()

	// 1. 超过 16 帧（第 17 帧触发 1013 Relay ingress capacity）
	c1 := dialWS(t, env.wsBase+"/ws?serverId=srv_buf1&role=client&v=2&connectionId=c1", nil)
	for i := 0; i < protocol.PendingMaxFrames; i++ {
		if err := c1.Write(ctx, websocket.MessageBinary, []byte{byte(i)}); err != nil {
			t.Fatalf("第 %d 帧写入失败: %v", i+1, err)
		}
	}
	_ = c1.Write(ctx, websocket.MessageBinary, []byte{0xFF})
	expectClose(t, c1, 2*time.Second, protocol.CloseTryAgainLater, protocol.ReasonRelayIngressCapacity)

	// 2. 累计字节超过 256 KiB（每帧 64 KiB，第 5 帧超限触发 1013 Relay ingress capacity）
	c2 := dialWS(t, env.wsBase+"/ws?serverId=srv_buf2&role=client&v=2&connectionId=c2", nil)
	chunk64K := bytes.Repeat([]byte{0xAB}, 64*1024)
	for i := 0; i < 4; i++ {
		if err := c2.Write(ctx, websocket.MessageBinary, chunk64K); err != nil {
			t.Fatalf("第 %d 个 64KiB 块写入失败: %v", i+1, err)
		}
	}
	_ = c2.Write(ctx, websocket.MessageBinary, []byte{0x01})
	expectClose(t, c2, 2*time.Second, protocol.CloseTryAgainLater, protocol.ReasonRelayIngressCapacity)

	waitCondition(t, 2*time.Second, "超限关闭后全局预算与连接归零", func() bool {
		st := env.manager.Stats()
		return st.ActiveWebSockets == 0 && st.ReservedBytes == 0
	})
}

func TestV2WatchdogNudgeAndUnresponsiveControl(t *testing.T) {
	env := startTestRelay(t, func(cfg *config.Config) {
		cfg.DataAttachTimeoutMs = 240
		cfg.ControlNudgeDelay = 120 * time.Millisecond
	})

	ctrl := dialWS(t, env.wsBase+"/ws?serverId=srv_wd&role=server&v=2", nil)
	defer ctrl.CloseNow()
	_ = readJSONTimeout(t, ctrl, time.Second) // 初始空 sync

	client := dialWS(t, env.wsBase+"/ws?serverId=srv_wd&role=client&v=2&connectionId=c_wd", nil)
	defer client.CloseNow()

	// 立即收到 connected
	connected := readJSONTimeout(t, ctrl, time.Second)
	if connected["type"] != "connected" || connected["connectionId"] != "c_wd" {
		t.Fatalf("期望 connected(c_wd)，实际: %v", connected)
	}

	// 满 nudgeDelay (120ms，生产为 10s) 收到重发全量 sync 催促
	nudge := readJSONTimeout(t, ctrl, time.Second)
	ids, _ := nudge["connectionIds"].([]any)
	if nudge["type"] != "sync" || len(ids) != 1 || ids[0] != "c_wd" {
		t.Fatalf("期望催促重发 sync([c_wd])，实际: %v", nudge)
	}

	// 满 data_attach_timeout (240ms，生产为 15s)：Client 关 1013，Control 关 1011
	expectClose(t, client, 2*time.Second, protocol.CloseTryAgainLater, protocol.ReasonDeliveryUnavailable)
	expectClose(t, ctrl, 2*time.Second, protocol.CloseInternalError, protocol.ReasonControlUnresponsive)
}

func TestV2NoControlAttachTimeoutClosesClientWith1012(t *testing.T) {
	env := startTestRelay(t, func(cfg *config.Config) {
		cfg.DataAttachTimeoutMs = 150
		cfg.ControlNudgeDelay = 100 * time.Millisecond
	})

	client := dialWS(t, env.wsBase+"/ws?serverId=srv_noctrl&role=client&v=2&connectionId=c_lonely", nil)
	defer client.CloseNow()

	expectClose(t, client, 2*time.Second, protocol.CloseServiceRestart, protocol.ReasonServerDisconnected)
}

func TestHandshakeValidationEndToEndV1AndV2(t *testing.T) {
	env := startTestRelay(t, nil)
	ctx := context.Background()

	// --- v2：配对后发送合法 binary hello + 非法低阶点 binary hello ---
	clientV2 := dialWS(t, env.wsBase+"/ws?serverId=srv_hs2&role=client&v=2&connectionId=c_hs", nil)
	defer clientV2.CloseNow()
	dataV2 := dialWS(t, env.wsBase+"/ws?serverId=srv_hs2&role=server&v=2&connectionId=c_hs", nil)
	defer dataV2.CloseNow()

	validHello, _ := json.Marshal(map[string]any{"type": "hello", "key": generateValidPubKeyB64(t)})
	if err := clientV2.Write(ctx, websocket.MessageBinary, validHello); err != nil {
		t.Fatalf("发送合法 hello 失败: %v", err)
	}
	rCtx, rCancel := context.WithTimeout(ctx, time.Second)
	defer rCancel()
	if _, got, err := dataV2.Read(rCtx); err != nil || !bytes.Equal(got, validHello) {
		t.Fatalf("Daemon 应收到合法 hello: err=%v", err)
	}

	lowOrderRaw, _ := hex.DecodeString("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800")
	badHello, _ := json.Marshal(map[string]any{"type": "hello", "key": base64.StdEncoding.EncodeToString(lowOrderRaw)})

	beforeReject := env.metrics.HandshakeRejections()
	_ = clientV2.Write(ctx, websocket.MessageBinary, badHello)
	expectClose(t, clientV2, 2*time.Second, protocol.ClosePolicyViolation, protocol.ReasonInvalidHandshakeKey)

	// Daemon 不得收到被拦截的非法握手帧，而是应收到因 Client 断开导致的 1001
	expectClose(t, dataV2, 2*time.Second, protocol.CloseGoingAway, protocol.ReasonClientDisconnected)
	if env.metrics.HandshakeRejections() != beforeReject+1 {
		t.Fatalf("期望 handshake_rejections 递增 1，实际 %d -> %d", beforeReject, env.metrics.HandshakeRejections())
	}

	// --- v1：合法重试放行，全零公钥拦截 1008 ---
	srvV1 := dialWS(t, env.wsBase+"/ws?serverId=srv_hs1&role=server&v=1", nil)
	defer srvV1.CloseNow()
	cltV1 := dialWS(t, env.wsBase+"/ws?serverId=srv_hs1&role=client&v=1", nil)
	defer cltV1.CloseNow()

	validE2EE, _ := json.Marshal(map[string]any{"type": "e2ee_hello", "key": generateValidPubKeyB64(t)})
	if err := cltV1.Write(ctx, websocket.MessageText, validE2EE); err != nil {
		t.Fatalf("v1 发送合法 e2ee_hello 失败: %v", err)
	}
	if _, got, err := srvV1.Read(rCtx); err != nil || !bytes.Equal(got, validE2EE) {
		t.Fatalf("v1 Server 应收到合法 e2ee_hello: err=%v", err)
	}

	zeroKey := base64.StdEncoding.EncodeToString(make([]byte, 32))
	badE2EE, _ := json.Marshal(map[string]any{"type": "e2ee_hello", "key": zeroKey})
	_ = cltV1.Write(ctx, websocket.MessageText, badE2EE)
	expectClose(t, cltV1, 2*time.Second, protocol.ClosePolicyViolation, protocol.ReasonInvalidHandshakeKey)

	// 确认 v1 Server 短时间内绝未收到 badE2EE
	noMsgCtx, noMsgCancel := context.WithTimeout(ctx, 100*time.Millisecond)
	defer noMsgCancel()
	if _, leaked, err := srvV1.Read(noMsgCtx); err == nil {
		t.Fatalf("非法握手帧不应转发给 v1 Server，实际收到: %q", string(leaked))
	}
	if env.metrics.HandshakeRejections() != beforeReject+2 {
		t.Fatalf("期望 handshake_rejections 累计递增 2，实际 %d -> %d", beforeReject, env.metrics.HandshakeRejections())
	}
}

func TestSlowConsumerControlQueueAndDataTimeout(t *testing.T) {
	// 场景 1：Control 队列字节上限极小，批量触发 connected 溢出 -> Control 收 1013 Slow consumer
	envCtrl := startTestRelay(t, func(cfg *config.Config) {
		cfg.ControlQueueBytes = 128
		cfg.DeliveryTimeoutMs = 300
	})

	ctrl := dialWS(t, envCtrl.wsBase+"/ws?serverId=srv_sc_ctrl&role=server&v=2", nil)
	defer ctrl.CloseNow()

	// 不主动消费 ctrl，快速接入多个长 connectionId 客户端冲爆 128 字节控制队列
	var clients []*websocket.Conn
	for i := 0; i < 6; i++ {
		cid := fmt.Sprintf("slow_%d_%s", i, strings.Repeat("x", 100))
		c := dialWS(t, envCtrl.wsBase+"/ws?serverId=srv_sc_ctrl&role=client&v=2&connectionId="+cid, nil)
		clients = append(clients, c)
	}
	defer func() {
		for _, c := range clients {
			c.CloseNow()
		}
	}()

	// 读取并消费掉前导可能已写出的帧，直到收到 1013 Slow consumer
	expectClose(t, ctrl, 3*time.Second, protocol.CloseTryAgainLater, protocol.ReasonSlowConsumer)
	if envCtrl.metrics.SlowConsumerCloses() < 1 {
		t.Fatalf("期望 slow_consumer_closes_total >= 1，实际为 %d", envCtrl.metrics.SlowConsumerCloses())
	}

	// 场景 2：Data 通道慢消费者（接收端停止读，发送端持续推送大帧直到写阻塞超 DeliveryTimeoutMs）
	envData := startTestRelay(t, func(cfg *config.Config) {
		cfg.DeliveryTimeoutMs = 250
	})

	// 使用原生 TCP 连接充当完全不读内核缓冲区的慢消费者 Daemon Data WS
	slowRaw := dialRawWebSocket(t, envData.srv.Listener.Addr().String(), "/ws?serverId=srv_sc_data&role=server&v=2&connectionId=c_slow")
	defer slowRaw.Close()

	client := dialWS(t, envData.wsBase+"/ws?serverId=srv_sc_data&role=client&v=2&connectionId=c_slow", nil)
	defer client.CloseNow()

	// 持续发送 2 MiB 二进制帧撑满 loopback TCP 缓冲区并触发单帧 250ms 写超时
	bigPayload := bytes.Repeat([]byte{0x5A}, 2*1024*1024)
	doneSend := make(chan struct{})
	go func() {
		defer close(doneSend)
		for i := 0; i < 32; i++ {
			wCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			err := client.Write(wCtx, websocket.MessageBinary, bigPayload)
			cancel()
			if err != nil {
				return
			}
		}
	}()

	waitCondition(t, 5*time.Second, "数据通道慢消费者计数递增", func() bool {
		return envData.metrics.SlowConsumerCloses() >= 1
	})

	_ = slowRaw.Close()
	client.CloseNow()
	<-doneSend

	waitCondition(t, 3*time.Second, "慢消费者脱落清理完成", func() bool {
		st := envData.manager.Stats()
		return st.ActiveWebSockets == 0 && st.ReservedBytes == 0
	})
}

func TestDataFrameOversizeClosesWith1009(t *testing.T) {
	env := startTestRelay(t, nil)

	// 1. 发送恰好等于 MaxDataPayloadBytes (33554418) 的最大合法数据帧，应成功转发
	srvConn := dialWS(t, env.wsBase+"/ws?serverId=srv_max_ok&role=server&v=1", nil)
	defer srvConn.CloseNow()
	cltConn := dialWS(t, env.wsBase+"/ws?serverId=srv_max_ok&role=client&v=1", nil)
	defer cltConn.CloseNow()

	maxLegal := make([]byte, protocol.MaxDataPayloadBytes)
	maxLegal[0] = 0xAA
	maxLegal[len(maxLegal)-1] = 0x55

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := cltConn.Write(ctx, websocket.MessageBinary, maxLegal); err != nil {
		t.Fatalf("发送最大合法数据帧 (33554418B) 失败: %v", err)
	}
	msgType, got, err := srvConn.Read(ctx)
	if err != nil || msgType != websocket.MessageBinary || len(got) != int(protocol.MaxDataPayloadBytes) || got[0] != 0xAA || got[len(got)-1] != 0x55 {
		t.Fatalf("最大合法数据帧转发异常: type=%v len=%d err=%v", msgType, len(got), err)
	}

	// 2. 发送 MaxDataPayloadBytes + 1 (33554419) 字节超限数据帧，必须触发 1009 Message too big
	overConn := dialWS(t, env.wsBase+"/ws?serverId=srv_big&role=server&v=1", nil)
	defer overConn.CloseNow()

	oversize := make([]byte, protocol.MaxDataPayloadBytes+1)
	go func() {
		wCtx, wCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer wCancel()
		_ = overConn.Write(wCtx, websocket.MessageBinary, oversize)
	}()

	expectClose(t, overConn, 10*time.Second, protocol.CloseMessageTooBig, "")
}

func TestCapacityLimitsAndDrainingReadiness503(t *testing.T) {
	env := startTestRelay(t, func(cfg *config.Config) {
		cfg.MaxConnections = 2
	})

	c1 := dialWS(t, env.wsBase+"/ws?serverId=s_cap&role=server&v=2", nil)
	c2 := dialWS(t, env.wsBase+"/ws?serverId=s_cap&role=client&v=2&connectionId=c1", nil)

	// 连接数满 2 -> /ready 返回 503，第 3 条升级请求返回 503
	rReady, err := http.Get(env.httpURL + "/ready")
	if err != nil {
		t.Fatalf("请求 /ready 失败: %v", err)
	}
	bReady, _ := io.ReadAll(rReady.Body)
	rReady.Body.Close()
	if rReady.StatusCode != http.StatusServiceUnavailable || string(bReady) != `{"status":"unready"}` {
		t.Fatalf("满容时 /ready 期望 503 unready，实际 %d %q", rReady.StatusCode, string(bReady))
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_, resp3, err := websocket.Dial(ctx, env.wsBase+"/ws?serverId=s_cap2&role=server&v=2", nil)
	if err == nil || resp3 == nil || resp3.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("超容量连接期望 503，实际 resp=%v err=%v", resp3, err)
	}

	// 关闭一条后恢复 ready=200
	_ = c2.Close(websocket.StatusNormalClosure, "done")
	waitCondition(t, 2*time.Second, "连接数降为 1 恢复就绪", func() bool {
		return env.manager.IsReady()
	})

	// 开启 Drain -> /ready 立即 503 且拒绝新建会话
	env.manager.SetDraining(true)
	rDrain, _ := http.Get(env.httpURL + "/ready")
	rDrain.Body.Close()
	if rDrain.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("Drain 态下 /ready 期望 503，实际 %d", rDrain.StatusCode)
	}
	_, respDrain, err := websocket.Dial(ctx, env.wsBase+"/ws?serverId=s_new_drain&role=server&v=2", nil)
	if err == nil || respDrain == nil || respDrain.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("Drain 态新建会话期望 503，实际 resp=%v err=%v", respDrain, err)
	}

	_ = c1.Close(websocket.StatusNormalClosure, "done")
}

func TestHTTPIdleTimeoutPreUpgradeAndExemptPostUpgrade(t *testing.T) {
	env := startTestRelay(t, func(cfg *config.Config) {
		cfg.HTTPIdleTimeoutMs = 150
	})

	// 1. 升级前：打开原生 TCP 连接不发送任何 HTTP 头，应在 150ms 后被服务端断开
	raw, err := net.DialTimeout("tcp", env.srv.Listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatalf("TCP 连接失败: %v", err)
	}
	defer raw.Close()
	_ = raw.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 16)
	_, readErr := raw.Read(buf)
	if readErr == nil {
		t.Fatalf("空闲未升级连接应被超时断开")
	}

	// 2. 升级后：空闲等待 450ms（3 倍 HTTPIdleTimeoutMs），WebSocket 仍存活可通信
	ctrl := dialWS(t, env.wsBase+"/ws?serverId=srv_idle&role=server&v=2", nil)
	defer ctrl.CloseNow()
	_ = readJSONTimeout(t, ctrl, time.Second) // sync

	time.Sleep(450 * time.Millisecond)

	if err := ctrl.Write(context.Background(), websocket.MessageText, []byte(`{"type":"ping"}`)); err != nil {
		t.Fatalf("升级后超 HTTP_IDLE_TIMEOUT 仍应存活，写入失败: %v", err)
	}
	pong := readJSONTimeout(t, ctrl, time.Second)
	if pong["type"] != "pong" {
		t.Fatalf("期望收到 pong，实际: %v", pong)
	}
}

func TestWebSocketPingPongKeepaliveClosesDeadPeer(t *testing.T) {
	env := startTestRelay(t, func(cfg *config.Config) {
		cfg.PingInterval = 80 * time.Millisecond
		cfg.PongTimeout = 140 * time.Millisecond
	})

	// 1. 正常消费的客户端会自动回复 Pong，保持存活超过多轮 Ping 周期
	healthy := dialWS(t, env.wsBase+"/ws?serverId=srv_ka_ok&role=server&v=2", nil)
	defer healthy.CloseNow()
	_ = readJSONTimeout(t, healthy, time.Second)

	// 后台持续读以确保 coder/websocket 自动应答服务端 Ping
	readErrCh := make(chan error, 1)
	go func() {
		_, _, err := healthy.Read(context.Background())
		readErrCh <- err
	}()
	select {
	case err := <-readErrCh:
		t.Fatalf("正常回复 Pong 的连接不应被保活断开: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	_ = healthy.Close(websocket.StatusNormalClosure, "ok")

	// 2. 静默不回 Pong 的半开连接应在 PingInterval + PongTimeout 后被清理
	dead := dialRawWebSocket(t, env.srv.Listener.Addr().String(), "/ws?serverId=srv_ka_dead&role=server&v=1")
	defer dead.Close()

	waitCondition(t, 2*time.Second, "无 Pong 半开死连接被保活清理", func() bool {
		return env.manager.Stats().ActiveWebSockets == 0
	})
}

func TestV1CompatibilityForwardingAndReplacement(t *testing.T) {
	env := startTestRelay(t, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	srv1 := dialWS(t, env.wsBase+"/ws?serverId=srv_v1_compat&role=server", nil)
	defer srv1.CloseNow()
	clt1 := dialWS(t, env.wsBase+"/ws?serverId=srv_v1_compat&role=client&v=1", nil)
	defer clt1.CloseNow()

	if err := clt1.Write(ctx, websocket.MessageText, []byte("hello-v1")); err != nil {
		t.Fatalf("v1 Client 写文本失败: %v", err)
	}
	if err := clt1.Write(ctx, websocket.MessageBinary, []byte{1, 2, 3, 4}); err != nil {
		t.Fatalf("v1 Client 写二进制失败: %v", err)
	}

	t1, p1, err := srv1.Read(ctx)
	if err != nil || t1 != websocket.MessageText || string(p1) != "hello-v1" {
		t.Fatalf("v1 Server 读取文本异常: type=%v data=%q err=%v", t1, string(p1), err)
	}
	t2, p2, err := srv1.Read(ctx)
	if err != nil || t2 != websocket.MessageBinary || !bytes.Equal(p2, []byte{1, 2, 3, 4}) {
		t.Fatalf("v1 Server 读取二进制异常: type=%v data=%v err=%v", t2, p2, err)
	}

	if err := srv1.Write(ctx, websocket.MessageText, []byte("reply-v1")); err != nil {
		t.Fatalf("v1 Server 写回失败: %v", err)
	}
	_, pr, err := clt1.Read(ctx)
	if err != nil || string(pr) != "reply-v1" {
		t.Fatalf("v1 Client 读取失败: data=%q err=%v", string(pr), err)
	}

	// 新 v1 Server 顶替旧 v1 Server -> 旧连接收 1008 Replaced by new connection
	srv2 := dialWS(t, env.wsBase+"/ws?serverId=srv_v1_compat&role=server&v=1", nil)
	defer srv2.CloseNow()
	expectClose(t, srv1, 2*time.Second, protocol.ClosePolicyViolation, protocol.ReasonReplacedByNewConn)
}

func TestV2LateOrphanDaemonDataWSAutoReclaimed(t *testing.T) {
	env := startTestRelay(t, func(cfg *config.Config) {
		cfg.DataAttachTimeoutMs = 150
	})

	// 模拟客户端刚闪断后，迟到的 Daemon Data WS 独自连入不存在客户端的 connectionId
	orphanData := dialWS(t, env.wsBase+"/ws?serverId=srv_orphan_data&role=server&v=2&connectionId=conn_already_gone", nil)
	defer orphanData.CloseNow()

	// 应在 DataAttachTimeout 后自动以 1001 Client disconnected 回收，且不残留空会话
	expectClose(t, orphanData, 2*time.Second, protocol.CloseGoingAway, protocol.ReasonClientDisconnected)
	waitCondition(t, 2*time.Second, "孤儿 Data WS 回收后活跃会话归零", func() bool {
		return env.manager.ActiveSessions() == 0 && env.manager.Stats().ActiveWebSockets == 0
	})
}

// dialRawWebSocket 使用原生 TCP 完成 WebSocket 握手，用于构造超限帧、慢消费与半开连接等底层测试。
func dialRawWebSocket(t *testing.T, addr, path string) net.Conn {
	t.Helper()
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("原始 TCP 连接失败: %v", err)
	}

	keyBytes := make([]byte, 16)
	_, _ = rand.Read(keyBytes)
	wsKey := base64.StdEncoding.EncodeToString(keyBytes)

	req := fmt.Sprintf(
		"GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: %s\r\n\r\n",
		path, addr, wsKey,
	)
	if _, err := conn.Write([]byte(req)); err != nil {
		conn.Close()
		t.Fatalf("发送 Upgrade 请求失败: %v", err)
	}

	br := bufio.NewReader(conn)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101") {
		conn.Close()
		t.Fatalf("期望 101 Switching Protocols，实际: %q err=%v", statusLine, err)
	}

	h := sha1.Sum([]byte(wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	expectedAccept := base64.StdEncoding.EncodeToString(h[:])
	gotAccept := ""
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			conn.Close()
			t.Fatalf("读取握手响应头失败: %v", err)
		}
		if line == "\r\n" {
			break
		}
		if strings.HasPrefix(strings.ToLower(line), "sec-websocket-accept:") {
			gotAccept = strings.TrimSpace(strings.SplitN(line, ":", 2)[1])
		}
	}
	if gotAccept != expectedAccept {
		conn.Close()
		t.Fatalf("Sec-WebSocket-Accept 校验不匹配")
	}

	return conn
}
