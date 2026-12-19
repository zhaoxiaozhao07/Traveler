package protocol

import (
	"encoding/json"
	"errors"
	"sort"
	"time"
)

// v2 控制通道 JSON 消息类型常量。
const (
	ControlTypeSync         = "sync"
	ControlTypeConnected    = "connected"
	ControlTypeDisconnected = "disconnected"
	ControlTypePing         = "ping"
	ControlTypePong         = "pong"
)

// ErrUnsupportedControlMessage 表示 Control WS 收到非法或不支持的控制消息。
var ErrUnsupportedControlMessage = errors.New("unsupported control message")

// SyncMessage 表示 Relay 向 Daemon Control WS 推送的当前活跃客户端连接快照。
type SyncMessage struct {
	Type          string   `json:"type"`
	ConnectionIDs []string `json:"connectionIds"`
}

// ConnectedMessage 表示新客户端接入后 Relay 向 Control WS 发送的通知。
type ConnectedMessage struct {
	Type         string `json:"type"`
	ConnectionID string `json:"connectionId"`
}

// DisconnectedMessage 表示客户端全部断开后 Relay 向 Control WS 发送的通知。
type DisconnectedMessage struct {
	Type         string `json:"type"`
	ConnectionID string `json:"connectionId"`
}

// PingMessage 表示 Daemon Control WS 发往 Relay 的心跳探测消息。
type PingMessage struct {
	Type string `json:"type"`
}

// PongMessage 表示 Relay 对 Control WS ping 的响应，附带 Unix 毫秒时间戳。
type PongMessage struct {
	Type string `json:"type"`
	TS   int64  `json:"ts"`
}

// MarshalSync 序列化 v2 sync 控制帧，确保空列表编码为 JSON 数组 [] 而非 null。
func MarshalSync(connectionIDs []string) []byte {
	ids := make([]string, len(connectionIDs))
	copy(ids, connectionIDs)
	sort.Strings(ids)
	b, _ := json.Marshal(SyncMessage{
		Type:          ControlTypeSync,
		ConnectionIDs: ids,
	})
	return b
}

// MarshalConnected 序列化 v2 connected 控制帧。
func MarshalConnected(connectionID string) []byte {
	b, _ := json.Marshal(ConnectedMessage{
		Type:         ControlTypeConnected,
		ConnectionID: connectionID,
	})
	return b
}

// MarshalDisconnected 序列化 v2 disconnected 控制帧。
func MarshalDisconnected(connectionID string) []byte {
	b, _ := json.Marshal(DisconnectedMessage{
		Type:         ControlTypeDisconnected,
		ConnectionID: connectionID,
	})
	return b
}

// MarshalPong 序列化 v2 pong 响应帧。
func MarshalPong(now time.Time) []byte {
	b, _ := json.Marshal(PongMessage{
		Type: ControlTypePong,
		TS:   now.UnixMilli(),
	})
	return b
}

// ParseControlPing 严格校验来自 Control WS 的文本帧是否为合法的 {"type":"ping"} JSON 对象。
func ParseControlPing(payload []byte) error {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(payload, &raw); err != nil || raw == nil {
		return ErrUnsupportedControlMessage
	}

	rawType, ok := raw["type"]
	if !ok {
		return ErrUnsupportedControlMessage
	}

	var msgType string
	if err := json.Unmarshal(rawType, &msgType); err != nil || msgType != ControlTypePing {
		return ErrUnsupportedControlMessage
	}

	return nil
}
