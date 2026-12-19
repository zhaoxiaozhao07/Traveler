package hub

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"traveler-relay/internal/protocol"
)

var (
	// ErrPeerClosed 表示目标 WebSocket 连接已关闭或正在关闭。
	ErrPeerClosed = errors.New("peer connection closed")
	// ErrSlowConsumer 表示目标连接写超时或控制队列溢出，触发慢消费者脱落。
	ErrSlowConsumer = errors.New("slow consumer")
)

// MetricsRecorder 定义核心中转层上报指标事件的解耦接口，避免 hub 与 server 产生循环依赖。
type MetricsRecorder interface {
	IncForwardedFrame(bytes int64)
	ObserveHandshake(accepted bool, version int, handshakeType string)
	IncSlowConsumerClose()
	IncConnectionRejection()
	IncDeliveryTimeout()
}

// NoopMetrics 为空的指标记录器实现，用于未注入监控组件时的安全兜底。
type NoopMetrics struct{}

func (NoopMetrics) IncForwardedFrame(int64)                    {}
func (NoopMetrics) ObserveHandshake(bool, int, string)         {}
func (NoopMetrics) IncSlowConsumerClose()                      {}
func (NoopMetrics) IncConnectionRejection()                    {}
func (NoopMetrics) IncDeliveryTimeout()                        {}

type outboundFrame struct {
	isControl bool
	msgType   websocket.MessageType
	payload   []byte
	deadline  time.Time
	done      chan error
}

// peerConn 封装单条 WebSocket 连接的单写者队列、慢消费者脱落、Ping/Pong 心跳与幂等关闭。
type peerConn struct {
	conn            *websocket.Conn
	params          protocol.ConnectionParams
	isControl       bool
	deliveryTimeout time.Duration
	controlQueueMax int64
	pingInterval    time.Duration
	pongTimeout     time.Duration
	metrics         MetricsRecorder

	// lifeCtx 控制保活与写操作上下文；readCtx 供 Read 循环使用，仅在强制关闭时取消。
	lifeCtx    context.Context
	lifeCancel context.CancelFunc
	readCtx    context.Context
	readCancel context.CancelFunc

	// stopping 关闭后表示进入关闭态，停止接收新写入和心跳；closed 在底层连接彻底关闭后关闭。
	stopping chan struct{}
	closed   chan struct{}

	writeMu      sync.Mutex
	writeQueue   []outboundFrame
	controlBytes int64
	writeClosed  bool
	writeNotify  chan struct{}

	slowCounted atomic.Bool
	closeOnce   sync.Once
	wg          sync.WaitGroup
}

func newPeerConn(
	conn *websocket.Conn,
	params protocol.ConnectionParams,
	deliveryTimeout time.Duration,
	controlQueueMax int64,
	pingInterval time.Duration,
	pongTimeout time.Duration,
	metrics MetricsRecorder,
) *peerConn {
	if metrics == nil {
		metrics = NoopMetrics{}
	}
	lifeCtx, lifeCancel := context.WithCancel(context.Background())
	readCtx, readCancel := context.WithCancel(context.Background())

	return &peerConn{
		conn:            conn,
		params:          params,
		isControl:       params.IsControl(),
		deliveryTimeout: deliveryTimeout,
		controlQueueMax: controlQueueMax,
		pingInterval:    pingInterval,
		pongTimeout:     pongTimeout,
		metrics:         metrics,
		lifeCtx:         lifeCtx,
		lifeCancel:      lifeCancel,
		readCtx:         readCtx,
		readCancel:      readCancel,
		stopping:        make(chan struct{}),
		closed:          make(chan struct{}),
		writeNotify:     make(chan struct{}, 1),
	}
}

// Start 启动单写者转发循环与标准 WebSocket Ping/Pong 保活循环。
func (p *peerConn) Start() {
	p.wg.Add(1)
	go func() {
		defer p.wg.Done()
		p.writeLoop()
	}()

	if p.pingInterval > 0 {
		p.wg.Add(1)
		go func() {
			defer p.wg.Done()
			p.pingLoop()
		}()
	}
}

// Read 从底层 WebSocket 读取下一条完整消息。
func (p *peerConn) Read() (websocket.MessageType, []byte, error) {
	return p.conn.Read(p.readCtx)
}

// Stopping 返回连接进入关闭态时被关闭的只读通道。
func (p *peerConn) Stopping() <-chan struct{} {
	return p.stopping
}

// Closed 返回底层连接已彻底关闭后被关闭的只读通道。
func (p *peerConn) Closed() <-chan struct{} {
	return p.closed
}

// LifeCtx 返回当前连接的生命周期上下文。
func (p *peerConn) LifeCtx() context.Context {
	return p.lifeCtx
}

// EnqueueControl 将一条控制通道 JSON 文本消息压入有界写队列；超字节上限时触发 1013 Slow consumer。
func (p *peerConn) EnqueueControl(payload []byte) error {
	p.writeMu.Lock()
	if p.writeClosed {
		p.writeMu.Unlock()
		return ErrPeerClosed
	}

	size := int64(len(payload))
	if p.controlBytes+size > p.controlQueueMax {
		p.writeClosed = true
		p.failPendingLocked(ErrSlowConsumer)
		p.writeMu.Unlock()
		p.triggerSlowConsumer(false)
		return ErrSlowConsumer
	}

	p.writeQueue = append(p.writeQueue, outboundFrame{
		isControl: true,
		msgType:   websocket.MessageText,
		payload:   payload,
		deadline:  time.Now().Add(p.deliveryTimeout),
	})
	p.controlBytes += size
	p.signalWrite()
	p.writeMu.Unlock()
	return nil
}

// SendFrame 将一条数据帧提交给目标连接的单写者循环，并在 deliveryTimeout 内同步等待写出完成。
func (p *peerConn) SendFrame(ctx context.Context, msgType websocket.MessageType, payload []byte) error {
	done := make(chan error, 1)
	req := outboundFrame{
		isControl: false,
		msgType:   msgType,
		payload:   payload,
		deadline:  time.Now().Add(p.deliveryTimeout),
		done:      done,
	}

	p.writeMu.Lock()
	if p.writeClosed {
		p.writeMu.Unlock()
		return ErrPeerClosed
	}
	p.writeQueue = append(p.writeQueue, req)
	p.signalWrite()
	p.writeMu.Unlock()

	select {
	case err := <-done:
		return err
	case <-p.closed:
		return ErrPeerClosed
	case <-ctx.Done():
		return ctx.Err()
	}
}

// CloseAsync 异步发送指定 WebSocket 关闭码并关闭连接，绝不阻塞调用方或持有会话锁的路径。
func (p *peerConn) CloseAsync(code websocket.StatusCode, reason string) {
	p.closeOnce.Do(func() {
		p.markStopping(ErrPeerClosed)
		go func() {
			_ = p.conn.Close(code, reason)
			p.finishClose()
		}()
	})
}

// CloseSync 同步发送指定 WebSocket 关闭码并等待底层关闭完成。
func (p *peerConn) CloseSync(code websocket.StatusCode, reason string) {
	p.closeOnce.Do(func() {
		p.markStopping(ErrPeerClosed)
		_ = p.conn.Close(code, reason)
		p.finishClose()
	})
}

// CloseNow 立即强制关闭底层连接而不等待对端 Close 握手（用于心跳失联或停机兜底）。
func (p *peerConn) CloseNow() {
	p.closeOnce.Do(func() {
		p.markStopping(ErrPeerClosed)
		p.readCancel()
		_ = p.conn.CloseNow()
		p.finishClose()
	})
}

// ForceCloseNow 无论先前是否已发起优雅关闭握手，均强制切断底层连接以快速完成停机回收。
func (p *peerConn) ForceCloseNow() {
	p.markStopping(ErrPeerClosed)
	p.lifeCancel()
	p.readCancel()
	_ = p.conn.CloseNow()
	p.finishClose()
}

// WaitLoops 等待写协程、心跳协程与底层关闭流程完全退出。
func (p *peerConn) WaitLoops() {
	p.wg.Wait()
	<-p.closed
}

func (p *peerConn) markStopping(failErr error) {
	p.writeMu.Lock()
	if !p.writeClosed {
		p.writeClosed = true
		p.failPendingLocked(failErr)
	}
	p.writeMu.Unlock()

	select {
	case <-p.stopping:
	default:
		close(p.stopping)
	}
	p.signalWrite()
}

func (p *peerConn) finishClose() {
	p.lifeCancel()
	p.readCancel()
	select {
	case <-p.closed:
	default:
		close(p.closed)
	}
}

func (p *peerConn) signalWrite() {
	select {
	case p.writeNotify <- struct{}{}:
	default:
	}
}

func (p *peerConn) failPendingLocked(err error) {
	for _, item := range p.writeQueue {
		if item.done != nil {
			select {
			case item.done <- err:
			default:
			}
		}
	}
	p.writeQueue = nil
	p.controlBytes = 0
}

func (p *peerConn) popNextFrame() (outboundFrame, bool) {
	p.writeMu.Lock()
	defer p.writeMu.Unlock()

	if len(p.writeQueue) == 0 {
		return outboundFrame{}, false
	}
	item := p.writeQueue[0]
	p.writeQueue[0] = outboundFrame{}
	p.writeQueue = p.writeQueue[1:]
	if len(p.writeQueue) == 0 {
		p.writeQueue = nil
	}
	if item.isControl {
		p.controlBytes -= int64(len(item.payload))
		if p.controlBytes < 0 {
			p.controlBytes = 0
		}
	}
	return item, true
}

func (p *peerConn) triggerSlowConsumer(isTimeout bool) {
	if isTimeout {
		p.metrics.IncDeliveryTimeout()
	}
	if p.slowCounted.CompareAndSwap(false, true) {
		p.metrics.IncSlowConsumerClose()
	}
	p.closeOnce.Do(func() {
		p.markStopping(ErrSlowConsumer)
		go func() {
			_ = p.conn.Close(protocol.CloseTryAgainLater, protocol.ReasonSlowConsumer)
			p.finishClose()
		}()
	})
}

func (p *peerConn) writeLoop() {
	for {
		item, ok := p.popNextFrame()
		if !ok {
			select {
			case <-p.stopping:
				return
			case <-p.writeNotify:
				continue
			}
		}

		remaining := time.Until(item.deadline)
		if remaining <= 0 {
			if item.done != nil {
				item.done <- ErrSlowConsumer
			}
			p.triggerSlowConsumer(true)
			return
		}

		writeCtx, cancel := context.WithTimeout(p.lifeCtx, remaining)
		err := p.conn.Write(writeCtx, item.msgType, item.payload)
		cancel()

		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) && p.lifeCtx.Err() == nil {
				if item.done != nil {
					item.done <- ErrSlowConsumer
				}
				p.triggerSlowConsumer(true)
				return
			}
			if item.done != nil {
				item.done <- err
			}
			return
		}

		p.metrics.IncForwardedFrame(int64(len(item.payload)))
		if item.done != nil {
			item.done <- nil
		}
	}
}

func (p *peerConn) pingLoop() {
	ticker := time.NewTicker(p.pingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-p.stopping:
			return
		case <-ticker.C:
			pingCtx, cancel := context.WithTimeout(p.lifeCtx, p.pongTimeout)
			err := p.conn.Ping(pingCtx)
			cancel()
			if err != nil {
				select {
				case <-p.stopping:
					return
				default:
					// 超过 PongTimeout 无响应，按半开死连接立即清理。
					p.CloseNow()
					return
				}
			}
		}
	}
}
