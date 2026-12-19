package config

import (
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"traveler-relay/internal/protocol"
)

const (
	DefaultHost                = "0.0.0.0"
	DefaultPort                = 4000
	DefaultDrain               = false
	DefaultMaxConnections      = 10000
	DefaultHTTPIdleTimeoutMs   = 15000
	DefaultIngressBudgetBytes  = int64(536870912) // 512 MiB
	DefaultDeliveryTimeoutMs   = 30000
	DefaultControlQueueBytes   = int64(1048576) // 1 MiB
	DefaultDataAttachTimeoutMs = 15000

	DefaultPingInterval = 20 * time.Second
	DefaultPongTimeout  = 30 * time.Second
)

// Config 描述 Traveler-relay 运行时全部配置项，优先读取 TRAVELER_RELAY_* 并兼容回退 PASEO_RELAY_*。
type Config struct {
	Host                string
	Port                int
	Drain               bool
	MaxConnections      int
	HTTPIdleTimeoutMs   int
	IngressBudgetBytes  int64
	DeliveryTimeoutMs   int
	ControlQueueBytes   int64
	DataAttachTimeoutMs int
	AuthSecret          string

	// 以下可选内部参数用于保活与看门狗调优（生产使用标准默认值，单测可注入短周期）。
	ControlNudgeDelay time.Duration
	PingInterval      time.Duration
	PongTimeout       time.Duration
	PendingMaxFrames  int
	PendingMaxBytes   int64
}

// Defaults 返回与开发手册 2.2 完全对齐的默认配置。
func Defaults() Config {
	return Config{
		Host:                DefaultHost,
		Port:                DefaultPort,
		Drain:               DefaultDrain,
		MaxConnections:      DefaultMaxConnections,
		HTTPIdleTimeoutMs:   DefaultHTTPIdleTimeoutMs,
		IngressBudgetBytes:  DefaultIngressBudgetBytes,
		DeliveryTimeoutMs:   DefaultDeliveryTimeoutMs,
		ControlQueueBytes:   DefaultControlQueueBytes,
		DataAttachTimeoutMs: DefaultDataAttachTimeoutMs,
		AuthSecret:          "",
		PingInterval:        DefaultPingInterval,
		PongTimeout:         DefaultPongTimeout,
		PendingMaxFrames:    protocol.PendingMaxFrames,
		PendingMaxBytes:     protocol.PendingMaxBytes,
	}
}

// LoadFromEnv 从当前进程环境变量加载配置。
func LoadFromEnv() (Config, error) {
	return Load(os.LookupEnv)
}

// Load 使用指定的环境变量查找函数加载并校验配置（优先 TRAVELER_RELAY_*，未设或为空时回退 PASEO_RELAY_*）。
func Load(lookup func(string) (string, bool)) (Config, error) {
	cfg := Defaults()

	if v, ok := lookupWithFallback(lookup, "HOST"); ok {
		host := strings.TrimSpace(v)
		if host == "" {
			return Config{}, fmt.Errorf("HOST 不能为空")
		}
		cfg.Host = host
	}

	if v, ok := lookupWithFallback(lookup, "PORT"); ok {
		n, err := parseIntRange(v, 1, 65535)
		if err != nil {
			return Config{}, fmt.Errorf("PORT 无效: %w", err)
		}
		cfg.Port = n
	}

	if v, ok := lookupWithFallback(lookup, "DRAIN"); ok {
		b, err := parseStrictBool(v)
		if err != nil {
			return Config{}, fmt.Errorf("DRAIN 无效: %w", err)
		}
		cfg.Drain = b
	}

	if v, ok := lookupWithFallback(lookup, "MAX_CONNECTIONS"); ok {
		n, err := parseIntRange(v, 1, 10_000_000)
		if err != nil {
			return Config{}, fmt.Errorf("MAX_CONNECTIONS 无效: %w", err)
		}
		cfg.MaxConnections = n
	}

	if v, ok := lookupWithFallback(lookup, "HTTP_IDLE_TIMEOUT_MS"); ok {
		n, err := parseIntRange(v, 100, 120_000)
		if err != nil {
			return Config{}, fmt.Errorf("HTTP_IDLE_TIMEOUT_MS 无效: %w", err)
		}
		cfg.HTTPIdleTimeoutMs = n
	}

	if v, ok := lookupWithFallback(lookup, "INGRESS_BUDGET_BYTES"); ok {
		n, err := parseInt64Range(v, 1, 64*1024*1024*1024)
		if err != nil {
			return Config{}, fmt.Errorf("INGRESS_BUDGET_BYTES 无效: %w", err)
		}
		cfg.IngressBudgetBytes = n
	}

	if v, ok := lookupWithFallback(lookup, "DELIVERY_TIMEOUT_MS"); ok {
		n, err := parseIntRange(v, 50, 300_000)
		if err != nil {
			return Config{}, fmt.Errorf("DELIVERY_TIMEOUT_MS 无效: %w", err)
		}
		cfg.DeliveryTimeoutMs = n
	}

	if v, ok := lookupWithFallback(lookup, "CONTROL_QUEUE_BYTES"); ok {
		n, err := parseInt64Range(v, 64, 64*1024*1024)
		if err != nil {
			return Config{}, fmt.Errorf("CONTROL_QUEUE_BYTES 无效: %w", err)
		}
		cfg.ControlQueueBytes = n
	}

	if v, ok := lookupWithFallback(lookup, "DATA_ATTACH_TIMEOUT_MS"); ok {
		n, err := parseIntRange(v, 50, 120_000)
		if err != nil {
			return Config{}, fmt.Errorf("DATA_ATTACH_TIMEOUT_MS 无效: %w", err)
		}
		cfg.DataAttachTimeoutMs = n
	}

	if v, ok := lookupWithFallback(lookup, "AUTH_SECRET"); ok {
		cfg.AuthSecret = v
	}

	return cfg, nil
}

// ListenAddr 返回 "host:port" 格式的监听地址。
func (c Config) ListenAddr() string {
	return net.JoinHostPort(c.Host, strconv.Itoa(c.Port))
}

// HTTPIdleTimeout 返回升级前 HTTP 握手与空闲超时。
func (c Config) HTTPIdleTimeout() time.Duration {
	if c.HTTPIdleTimeoutMs <= 0 {
		return time.Duration(DefaultHTTPIdleTimeoutMs) * time.Millisecond
	}
	return time.Duration(c.HTTPIdleTimeoutMs) * time.Millisecond
}

// DeliveryTimeout 返回单帧写入超时阈值。
func (c Config) DeliveryTimeout() time.Duration {
	if c.DeliveryTimeoutMs <= 0 {
		return time.Duration(DefaultDeliveryTimeoutMs) * time.Millisecond
	}
	return time.Duration(c.DeliveryTimeoutMs) * time.Millisecond
}

// DataAttachTimeout 返回客户端等待 Daemon Data WS 配对的最大超时时间。
func (c Config) DataAttachTimeout() time.Duration {
	if c.DataAttachTimeoutMs <= 0 {
		return time.Duration(DefaultDataAttachTimeoutMs) * time.Millisecond
	}
	return time.Duration(c.DataAttachTimeoutMs) * time.Millisecond
}

// EffectiveControlNudgeDelay 返回 Control WS 重发 sync 催促的触发延迟。
// 未显式指定时按 DataAttachTimeout 的 2/3 计算（默认 15s 对应精确的 10s）。
func (c Config) EffectiveControlNudgeDelay() time.Duration {
	if c.ControlNudgeDelay > 0 {
		return c.ControlNudgeDelay
	}
	attach := c.DataAttachTimeout()
	return (attach * 2) / 3
}

// EffectivePendingMaxFrames 返回未配对客户端最大缓冲帧数。
func (c Config) EffectivePendingMaxFrames() int {
	if c.PendingMaxFrames <= 0 {
		return protocol.PendingMaxFrames
	}
	return c.PendingMaxFrames
}

// EffectivePendingMaxBytes 返回未配对客户端最大缓冲字节数。
func (c Config) EffectivePendingMaxBytes() int64 {
	if c.PendingMaxBytes <= 0 {
		return protocol.PendingMaxBytes
	}
	return c.PendingMaxBytes
}

// EffectivePingInterval 返回标准 WebSocket Ping 保活间隔。
func (c Config) EffectivePingInterval() time.Duration {
	if c.PingInterval < 0 {
		return 0
	}
	if c.PingInterval == 0 {
		return DefaultPingInterval
	}
	return c.PingInterval
}

// EffectivePongTimeout 返回等待标准 WebSocket Pong 的最长超时时间。
func (c Config) EffectivePongTimeout() time.Duration {
	if c.PongTimeout <= 0 {
		return DefaultPongTimeout
	}
	return c.PongTimeout
}

func lookupWithFallback(lookup func(string) (string, bool), suffix string) (string, bool) {
	if v, ok := lookup("TRAVELER_RELAY_" + suffix); ok && v != "" {
		return v, true
	}
	if v, ok := lookup("PASEO_RELAY_" + suffix); ok && v != "" {
		return v, true
	}
	return "", false
}

func parseStrictBool(raw string) (bool, error) {
	switch strings.TrimSpace(raw) {
	case "true":
		return true, nil
	case "false":
		return false, nil
	default:
		return false, fmt.Errorf("必须为 true 或 false，收到 %q", raw)
	}
}

func parseIntRange(raw string, minVal, maxVal int) (int, error) {
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil {
		return 0, fmt.Errorf("必须为整数: %w", err)
	}
	if n < minVal || n > maxVal {
		return 0, fmt.Errorf("必须在 [%d, %d] 范围内，收到 %d", minVal, maxVal, n)
	}
	return n, nil
}

func parseInt64Range(raw string, minVal, maxVal int64) (int64, error) {
	n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("必须为整数: %w", err)
	}
	if n < minVal || n > maxVal {
		return 0, fmt.Errorf("必须在 [%d, %d] 范围内，收到 %d", minVal, maxVal, n)
	}
	return n, nil
}
