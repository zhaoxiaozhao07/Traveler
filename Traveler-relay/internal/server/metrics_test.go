package server

import (
	"strings"
	"testing"

	"traveler-relay/internal/hub"
)

func TestMetricsRenderPrometheus004(t *testing.T) {
	m := NewMetrics()
	m.IncForwardedFrame(128)
	m.IncForwardedFrame(256)
	m.ObserveHandshake(true, 2, "e2ee_hello")
	m.ObserveHandshake(false, 2, "e2ee_hello")
	m.ObserveHandshake(false, 1, "hello")
	m.IncSlowConsumerClose()

	out := m.Render(hub.Stats{
		Ready:             true,
		Draining:          false,
		ActiveWebSockets:  4,
		ActiveSessions:    2,
		ReservedBytes:     1024,
		MaxConnections:    10000,
		IngressBudgetByte: 536870912,
	})

	requiredLines := []string{
		"# TYPE paseo_relay_ready gauge",
		"paseo_relay_ready 1",
		"# TYPE paseo_relay_active_websockets gauge",
		"paseo_relay_active_websockets 4",
		"# TYPE paseo_relay_active_sessions gauge",
		"paseo_relay_active_sessions 2",
		"# TYPE paseo_relay_forwarded_frames_total counter",
		"paseo_relay_forwarded_frames_total 2",
		"# TYPE paseo_relay_forwarded_bytes_total counter",
		"paseo_relay_forwarded_bytes_total 384",
		"# TYPE paseo_relay_handshake_rejections_total counter",
		"paseo_relay_handshake_rejections_total 2",
		"# TYPE paseo_relay_slow_consumer_closes_total counter",
		"paseo_relay_slow_consumer_closes_total 1",
		`paseo_relay_handshake_accepted_total{routing_version="v2",type="e2ee_hello"} 1`,
		`paseo_relay_handshake_rejected_total{routing_version="v2",type="e2ee_hello"} 1`,
		`paseo_relay_handshake_rejected_total{routing_version="v1",type="hello"} 1`,
	}

	for _, line := range requiredLines {
		if !strings.Contains(out, line) {
			t.Fatalf("Prometheus 输出缺少预期行 %q\n完整输出:\n%s", line, out)
		}
	}

	if strings.Contains(out, "serverId") || strings.Contains(out, "connectionId") {
		t.Fatalf("指标输出严禁包含高基数路由标识 serverId/connectionId")
	}
}
