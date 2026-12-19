package protocol

import "github.com/coder/websocket"

const (
	// MaxFrameWireBytes 为 WebSocket 单帧线缆体积硬上限（32 MiB）。
	MaxFrameWireBytes int64 = 32 * 1024 * 1024

	// MaxClientFrameHeaderBytes 为带掩码客户端帧的最大帧头字节数（2B基础头 + 8B扩展长度 + 4B掩码）。
	MaxClientFrameHeaderBytes int64 = 14

	// MaxDataPayloadBytes 为数据通道单条消息最大载荷字节数（32 MiB - 14B = 33554418），与 paseo-relay 完全一致。
	MaxDataPayloadBytes int64 = MaxFrameWireBytes - MaxClientFrameHeaderBytes

	// MaxControlPayloadBytes 为 v2 Daemon 控制通道单帧入站载荷上限（64 KiB = 65536）。
	MaxControlPayloadBytes int64 = 64 * 1024

	// MaxRouteIDBytes 为 serverId 与 connectionId 的最大 UTF-8 字节长度。
	MaxRouteIDBytes = 256

	// PendingMaxFrames 为 Client 等待 Daemon Data WS 配对期间允许缓冲的最大帧数。
	PendingMaxFrames = 16

	// PendingMaxBytes 为 Client 等待 Daemon Data WS 配对期间允许缓冲的最大累计字节数（256 KiB）。
	PendingMaxBytes int64 = 256 * 1024
)

// 标准 WebSocket 关闭状态码常量（对齐 RFC 6455 与 paseo-relay 协议规范）。
const (
	CloseNormalClosure   websocket.StatusCode = websocket.StatusNormalClosure   // 1000 正常关闭
	CloseGoingAway       websocket.StatusCode = websocket.StatusGoingAway       // 1001 对端离开/客户端断开
	CloseProtocolError   websocket.StatusCode = websocket.StatusProtocolError   // 1002 协议错误
	CloseUnsupportedData websocket.StatusCode = websocket.StatusUnsupportedData // 1003 不支持的消息类型或控制指令
	ClosePolicyViolation websocket.StatusCode = websocket.StatusPolicyViolation // 1008 策略违规（非法公钥/顶替/未鉴权）
	CloseMessageTooBig   websocket.StatusCode = websocket.StatusMessageTooBig   // 1009 帧尺寸超限
	CloseInternalError   websocket.StatusCode = websocket.StatusInternalError   // 1011 控制通道僵死或内部错误
	CloseServiceRestart  websocket.StatusCode = websocket.StatusServiceRestart  // 1012 服务端断开或会话过期
	CloseTryAgainLater   websocket.StatusCode = websocket.StatusTryAgainLater   // 1013 慢消费者/容量受限/投递不可用
)

// 标准 WebSocket 关闭原因文案常量。
const (
	ReasonNormalClosure        = "Normal closure"
	ReasonClientDisconnected   = "Client disconnected"
	ReasonUnsupportedControl   = "Unsupported control message"
	ReasonInvalidHandshakeKey  = "Invalid handshake key"
	ReasonReplacedByNewConn    = "Replaced by new connection"
	ReasonUnauthorized         = "Unauthorized"
	ReasonMessageTooBig        = "Message too big"
	ReasonControlUnresponsive  = "Control unresponsive"
	ReasonInternalError        = "Internal error"
	ReasonServerDisconnected   = "Server disconnected"
	ReasonSessionExpired       = "Session expired"
	ReasonSlowConsumer         = "Slow consumer"
	ReasonRelayIngressCapacity = "Relay ingress capacity"
	ReasonRelayMemoryPressure  = "Relay memory pressure"
	ReasonDeliveryUnavailable  = "Delivery unavailable"
)
