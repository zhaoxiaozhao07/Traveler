package config

import (
	"testing"
	"time"
)

func TestLoadDefaults(t *testing.T) {
	cfg, err := Load(func(string) (string, bool) { return "", false })
	if err != nil {
		t.Fatalf("加载默认配置失败: %v", err)
	}

	if cfg.Host != "0.0.0.0" {
		t.Fatalf("期望默认 Host 为 0.0.0.0，实际为 %q", cfg.Host)
	}
	if cfg.Port != 4000 {
		t.Fatalf("期望默认 Port 为 4000，实际为 %d", cfg.Port)
	}
	if cfg.Drain {
		t.Fatalf("期望默认 Drain 为 false")
	}
	if cfg.MaxConnections != 10000 {
		t.Fatalf("期望默认 MaxConnections 为 10000，实际为 %d", cfg.MaxConnections)
	}
	if cfg.HTTPIdleTimeoutMs != 15000 {
		t.Fatalf("期望默认 HTTPIdleTimeoutMs 为 15000，实际为 %d", cfg.HTTPIdleTimeoutMs)
	}
	if cfg.IngressBudgetBytes != 536870912 {
		t.Fatalf("期望默认 IngressBudgetBytes 为 536870912，实际为 %d", cfg.IngressBudgetBytes)
	}
	if cfg.DeliveryTimeoutMs != 30000 {
		t.Fatalf("期望默认 DeliveryTimeoutMs 为 30000，实际为 %d", cfg.DeliveryTimeoutMs)
	}
	if cfg.ControlQueueBytes != 1048576 {
		t.Fatalf("期望默认 ControlQueueBytes 为 1048576，实际为 %d", cfg.ControlQueueBytes)
	}
	if cfg.DataAttachTimeoutMs != 15000 {
		t.Fatalf("期望默认 DataAttachTimeoutMs 为 15000，实际为 %d", cfg.DataAttachTimeoutMs)
	}
	if cfg.AuthSecret != "" {
		t.Fatalf("期望默认 AuthSecret 为空，实际为 %q", cfg.AuthSecret)
	}
	if cfg.EffectiveControlNudgeDelay() != 10*time.Second {
		t.Fatalf("期望默认催促延迟为 10s，实际为 %v", cfg.EffectiveControlNudgeDelay())
	}
	if cfg.EffectivePingInterval() != 20*time.Second {
		t.Fatalf("期望默认 Ping 间隔为 20s，实际为 %v", cfg.EffectivePingInterval())
	}
	if cfg.EffectivePongTimeout() != 30*time.Second {
		t.Fatalf("期望默认 Pong 超时为 30s，实际为 %v", cfg.EffectivePongTimeout())
	}
}

func TestLoadTravelerOverridesPaseoFallback(t *testing.T) {
	env := map[string]string{
		"PASEO_RELAY_HOST":                    "127.0.0.1",
		"TRAVELER_RELAY_HOST":                 "192.168.1.10",
		"PASEO_RELAY_PORT":                    "4001",
		"PASEO_RELAY_DRAIN":                   "true",
		"TRAVELER_RELAY_MAX_CONNECTIONS":      "2500",
		"PASEO_RELAY_MAX_CONNECTIONS":         "5000",
		"PASEO_RELAY_HTTP_IDLE_TIMEOUT_MS":    "8000",
		"PASEO_RELAY_INGRESS_BUDGET_BYTES":    "134217728",
		"TRAVELER_RELAY_DELIVERY_TIMEOUT_MS":  "12000",
		"PASEO_RELAY_CONTROL_QUEUE_BYTES":     "65536",
		"PASEO_RELAY_DATA_ATTACH_TIMEOUT_MS":  "9000",
		"TRAVELER_RELAY_AUTH_SECRET":          "top-secret-key",
	}

	cfg, err := Load(func(k string) (string, bool) {
		v, ok := env[k]
		return v, ok
	})
	if err != nil {
		t.Fatalf("加载环境变量配置失败: %v", err)
	}

	if cfg.Host != "192.168.1.10" {
		t.Fatalf("TRAVELER_RELAY_HOST 应优先于 PASEO_RELAY_HOST，实际为 %q", cfg.Host)
	}
	if cfg.Port != 4001 {
		t.Fatalf("未设置 TRAVELER_RELAY_PORT 时应回退 PASEO_RELAY_PORT=4001，实际为 %d", cfg.Port)
	}
	if !cfg.Drain {
		t.Fatalf("应回退 PASEO_RELAY_DRAIN=true")
	}
	if cfg.MaxConnections != 2500 {
		t.Fatalf("TRAVELER_RELAY_MAX_CONNECTIONS 应优先，实际为 %d", cfg.MaxConnections)
	}
	if cfg.HTTPIdleTimeoutMs != 8000 {
		t.Fatalf("期望 HTTPIdleTimeoutMs=8000，实际为 %d", cfg.HTTPIdleTimeoutMs)
	}
	if cfg.IngressBudgetBytes != 134217728 {
		t.Fatalf("期望 IngressBudgetBytes=134217728，实际为 %d", cfg.IngressBudgetBytes)
	}
	if cfg.DeliveryTimeoutMs != 12000 {
		t.Fatalf("期望 DeliveryTimeoutMs=12000，实际为 %d", cfg.DeliveryTimeoutMs)
	}
	if cfg.ControlQueueBytes != 65536 {
		t.Fatalf("期望 ControlQueueBytes=65536，实际为 %d", cfg.ControlQueueBytes)
	}
	if cfg.DataAttachTimeoutMs != 9000 {
		t.Fatalf("期望 DataAttachTimeoutMs=9000，实际为 %d", cfg.DataAttachTimeoutMs)
	}
	if cfg.EffectiveControlNudgeDelay() != 6*time.Second {
		t.Fatalf("9s attach 超时按 2/3 比例应为 6s 催促，实际为 %v", cfg.EffectiveControlNudgeDelay())
	}
	if cfg.AuthSecret != "top-secret-key" {
		t.Fatalf("期望 AuthSecret=top-secret-key，实际为 %q", cfg.AuthSecret)
	}
}

func TestLoadValidationErrors(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
	}{
		{"端口越界", map[string]string{"TRAVELER_RELAY_PORT": "70000"}},
		{"端口非数字", map[string]string{"PASEO_RELAY_PORT": "abc"}},
		{"非法布尔值", map[string]string{"PASEO_RELAY_DRAIN": "yes"}},
		{"最大连接数为0", map[string]string{"TRAVELER_RELAY_MAX_CONNECTIONS": "0"}},
		{"HTTP空闲超时过小", map[string]string{"PASEO_RELAY_HTTP_IDLE_TIMEOUT_MS": "10"}},
		{"预算为负", map[string]string{"PASEO_RELAY_INGRESS_BUDGET_BYTES": "-1"}},
		{"控制队列过小", map[string]string{"PASEO_RELAY_CONTROL_QUEUE_BYTES": "32"}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Load(func(k string) (string, bool) {
				v, ok := tc.env[k]
				return v, ok
			})
			if err == nil {
				t.Fatalf("用例 %q 预期校验失败，但返回 nil", tc.name)
			}
		})
	}
}
