package server

import (
	"fmt"
	"strings"
	"sync/atomic"

	"traveler-relay/internal/hub"
	"traveler-relay/internal/protocol"
)

// MetricsContentType 为 Prometheus Text Exposition 0.0.4 标准响应头。
const MetricsContentType = "text/plain; version=0.0.4; charset=utf-8"

// Metrics 实现零第三方依赖的并发安全 Prometheus 指标收集器，同时满足 hub.MetricsRecorder 接口。
type Metrics struct {
	forwardedFrames     atomic.Int64
	forwardedBytes      atomic.Int64
	handshakeRejections atomic.Int64
	slowConsumerCloses  atomic.Int64
	connectionRejects   atomic.Int64
	deliveryTimeouts    atomic.Int64

	// 固定基数握手明细计数器（严禁携带 serverId 或 connectionId 标签）。
	hsAcceptedV1Hello     atomic.Int64
	hsAcceptedV1E2EEHello atomic.Int64
	hsAcceptedV2Hello     atomic.Int64
	hsAcceptedV2E2EEHello atomic.Int64
	hsRejectedV1Hello     atomic.Int64
	hsRejectedV1E2EEHello atomic.Int64
	hsRejectedV2Hello     atomic.Int64
	hsRejectedV2E2EEHello atomic.Int64
}

// NewMetrics 创建新的 Prometheus 指标收集器实例。
func NewMetrics() *Metrics {
	return &Metrics{}
}

// IncForwardedFrame 递增已转发帧数与累计字节数。
func (m *Metrics) IncForwardedFrame(bytes int64) {
	m.forwardedFrames.Add(1)
	if bytes > 0 {
		m.forwardedBytes.Add(bytes)
	}
}

// ObserveHandshake 记录客户端握手帧公钥校验结果（按协议版本与握手类型固定基数分类）。
func (m *Metrics) ObserveHandshake(accepted bool, version int, handshakeType string) {
	if !accepted {
		m.handshakeRejections.Add(1)
	}

	switch {
	case accepted && version == 1 && handshakeType == protocol.HandshakeTypeHello:
		m.hsAcceptedV1Hello.Add(1)
	case accepted && version == 1 && handshakeType == protocol.HandshakeTypeE2EEHello:
		m.hsAcceptedV1E2EEHello.Add(1)
	case accepted && version == 2 && handshakeType == protocol.HandshakeTypeHello:
		m.hsAcceptedV2Hello.Add(1)
	case accepted && version == 2 && handshakeType == protocol.HandshakeTypeE2EEHello:
		m.hsAcceptedV2E2EEHello.Add(1)
	case !accepted && version == 1 && handshakeType == protocol.HandshakeTypeHello:
		m.hsRejectedV1Hello.Add(1)
	case !accepted && version == 1 && handshakeType == protocol.HandshakeTypeE2EEHello:
		m.hsRejectedV1E2EEHello.Add(1)
	case !accepted && version == 2 && handshakeType == protocol.HandshakeTypeHello:
		m.hsRejectedV2Hello.Add(1)
	case !accepted && version == 2 && handshakeType == protocol.HandshakeTypeE2EEHello:
		m.hsRejectedV2E2EEHello.Add(1)
	}
}

// IncSlowConsumerClose 递增因写超时或控制队列溢出触发的慢消费者关闭次数。
func (m *Metrics) IncSlowConsumerClose() {
	m.slowConsumerCloses.Add(1)
}

// IncConnectionRejection 递增因容量上限或内存压力拒绝的连接升级次数。
func (m *Metrics) IncConnectionRejection() {
	m.connectionRejects.Add(1)
}

// IncDeliveryTimeout 递增单帧写超时次数。
func (m *Metrics) IncDeliveryTimeout() {
	m.deliveryTimeouts.Add(1)
}

// ForwardedFrames 返回累计转发帧数。
func (m *Metrics) ForwardedFrames() int64 { return m.forwardedFrames.Load() }

// ForwardedBytes 返回累计转发字节数。
func (m *Metrics) ForwardedBytes() int64 { return m.forwardedBytes.Load() }

// HandshakeRejections 返回累计握手公钥校验拒绝次数。
func (m *Metrics) HandshakeRejections() int64 { return m.handshakeRejections.Load() }

// SlowConsumerCloses 返回累计慢消费者关闭次数。
func (m *Metrics) SlowConsumerCloses() int64 { return m.slowConsumerCloses.Load() }

// Render 渲染符合 Prometheus Text Exposition 0.0.4 规范的指标文本。
func (m *Metrics) Render(stats hub.Stats) string {
	readyVal := 0
	if stats.Ready {
		readyVal = 1
	}
	drainingVal := 0
	if stats.Draining {
		drainingVal = 1
	}

	var b strings.Builder
	b.Grow(2048)

	writeMetric(&b, "paseo_relay_ready", "gauge",
		"Whether this relay node is ready to admit new connections.", int64(readyVal))
	writeMetric(&b, "paseo_relay_draining", "gauge",
		"Whether this relay node is currently draining.", int64(drainingVal))
	writeMetric(&b, "paseo_relay_active_websockets", "gauge",
		"Open WebSocket connections on this node.", stats.ActiveWebSockets)
	writeMetric(&b, "paseo_relay_active_sessions", "gauge",
		"Relay sessions owned by this node.", stats.ActiveSessions)
	writeMetric(&b, "paseo_relay_ingress_reserved_bytes", "gauge",
		"Ingress and pending buffer bytes currently reserved on this node.", stats.ReservedBytes)
	writeMetric(&b, "paseo_relay_forwarded_frames_total", "counter",
		"Total WebSocket frames forwarded by this node.", m.forwardedFrames.Load())
	writeMetric(&b, "paseo_relay_forwarded_bytes_total", "counter",
		"Total WebSocket payload bytes forwarded by this node.", m.forwardedBytes.Load())
	writeMetric(&b, "paseo_relay_handshake_rejections_total", "counter",
		"Total client handshake frames rejected by the X25519 key validator.", m.handshakeRejections.Load())
	writeMetric(&b, "paseo_relay_slow_consumer_closes_total", "counter",
		"Total connections closed due to slow consumer timeout or queue overflow.", m.slowConsumerCloses.Load())
	writeMetric(&b, "paseo_relay_connection_rejections_total", "counter",
		"Total WebSocket upgrades rejected due to connection capacity or memory pressure.", m.connectionRejects.Load())
	writeMetric(&b, "paseo_relay_delivery_timeouts_total", "counter",
		"Total downstream frame deliveries that exceeded delivery timeout.", m.deliveryTimeouts.Load())

	// 兼容官方 paseo-relay 固定基数握手细分计数器。
	b.WriteString("# HELP paseo_relay_handshake_accepted_total Client E2EE handshake frames accepted by the handshake input validator.\n")
	b.WriteString("# TYPE paseo_relay_handshake_accepted_total counter\n")
	fmt.Fprintf(&b, "paseo_relay_handshake_accepted_total{routing_version=\"v1\",type=\"hello\"} %d\n", m.hsAcceptedV1Hello.Load())
	fmt.Fprintf(&b, "paseo_relay_handshake_accepted_total{routing_version=\"v1\",type=\"e2ee_hello\"} %d\n", m.hsAcceptedV1E2EEHello.Load())
	fmt.Fprintf(&b, "paseo_relay_handshake_accepted_total{routing_version=\"v2\",type=\"hello\"} %d\n", m.hsAcceptedV2Hello.Load())
	fmt.Fprintf(&b, "paseo_relay_handshake_accepted_total{routing_version=\"v2\",type=\"e2ee_hello\"} %d\n", m.hsAcceptedV2E2EEHello.Load())

	b.WriteString("# HELP paseo_relay_handshake_rejected_total Client E2EE handshake frames rejected by the handshake input validator.\n")
	b.WriteString("# TYPE paseo_relay_handshake_rejected_total counter\n")
	fmt.Fprintf(&b, "paseo_relay_handshake_rejected_total{routing_version=\"v1\",type=\"hello\"} %d\n", m.hsRejectedV1Hello.Load())
	fmt.Fprintf(&b, "paseo_relay_handshake_rejected_total{routing_version=\"v1\",type=\"e2ee_hello\"} %d\n", m.hsRejectedV1E2EEHello.Load())
	fmt.Fprintf(&b, "paseo_relay_handshake_rejected_total{routing_version=\"v2\",type=\"hello\"} %d\n", m.hsRejectedV2Hello.Load())
	fmt.Fprintf(&b, "paseo_relay_handshake_rejected_total{routing_version=\"v2\",type=\"e2ee_hello\"} %d\n", m.hsRejectedV2E2EEHello.Load())

	return b.String()
}

func writeMetric(b *strings.Builder, name, kind, help string, value int64) {
	fmt.Fprintf(b, "# HELP %s %s\n# TYPE %s %s\n%s %d\n", name, help, name, kind, name, value)
}
