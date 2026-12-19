package hub

import (
	"errors"
	"sync"
	"sync/atomic"
)

var (
	// ErrConnectionCapacity 表示节点当前 WebSocket 连接数已达上限。
	ErrConnectionCapacity = errors.New("relay connection capacity reached")
	// ErrMemoryPressure 表示节点入站转发缓冲字节预算已耗尽。
	ErrMemoryPressure = errors.New("relay memory pressure")
	// ErrDraining 表示节点当前处于排空态，拒绝新建会话。
	ErrDraining = errors.New("relay node is draining")
)

// Budget 维护节点级连接数上限、入站/在途缓冲总字节账本与排空状态。
type Budget struct {
	maxConnections     int64
	ingressBudgetBytes int64

	draining atomic.Bool

	mu                sync.Mutex
	activeConnections int64
	reservedBytes     int64
}

// NewBudget 创建节点级资源预算账本。
func NewBudget(maxConnections int, ingressBudgetBytes int64, initialDrain bool) *Budget {
	if maxConnections < 1 {
		maxConnections = 1
	}
	if ingressBudgetBytes < 1 {
		ingressBudgetBytes = 1
	}
	b := &Budget{
		maxConnections:     int64(maxConnections),
		ingressBudgetBytes: ingressBudgetBytes,
	}
	b.draining.Store(initialDrain)
	return b
}

// SetDraining 切换节点排空状态。置为 true 后 /ready 立即返回 503 且拒绝新建会话。
func (b *Budget) SetDraining(draining bool) {
	b.draining.Store(draining)
}

// IsDraining 返回节点当前是否处于排空态。
func (b *Budget) IsDraining() bool {
	return b.draining.Load()
}

// TryAcquireConnection 尝试为一条新 WebSocket 连接申请准入配额。
func (b *Budget) TryAcquireConnection() error {
	b.mu.Lock()
	defer b.mu.Unlock()

	if b.reservedBytes >= b.ingressBudgetBytes {
		return ErrMemoryPressure
	}
	if b.activeConnections >= b.maxConnections {
		return ErrConnectionCapacity
	}
	b.activeConnections++
	return nil
}

// ReleaseConnection 归还一条已关闭 WebSocket 的连接配额。
func (b *Budget) ReleaseConnection() {
	b.mu.Lock()
	if b.activeConnections > 0 {
		b.activeConnections--
	}
	b.mu.Unlock()
}

// ReserveBytes 为单帧入站或预握手缓冲申请字节配额；超出节点总预算时返回 false。
func (b *Budget) ReserveBytes(n int64) bool {
	if n < 0 {
		return false
	}
	if n == 0 {
		return true
	}

	b.mu.Lock()
	defer b.mu.Unlock()

	if b.reservedBytes+n > b.ingressBudgetBytes {
		return false
	}
	b.reservedBytes += n
	return true
}

// ReleaseBytes 归还已转发或已丢弃帧占用的字节配额。
func (b *Budget) ReleaseBytes(n int64) {
	if n <= 0 {
		return
	}

	b.mu.Lock()
	b.reservedBytes -= n
	if b.reservedBytes < 0 {
		b.reservedBytes = 0
	}
	b.mu.Unlock()
}

// ActiveConnections 返回当前已打开的活跃 WebSocket 连接数。
func (b *Budget) ActiveConnections() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.activeConnections
}

// ReservedBytes 返回当前在途或待配对缓冲占用的总字节数。
func (b *Budget) ReservedBytes() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.reservedBytes
}

// MaxConnections 返回节点配置的最大连接数上限。
func (b *Budget) MaxConnections() int64 {
	return b.maxConnections
}

// IngressBudgetBytes 返回节点配置的入站缓冲总字节预算。
func (b *Budget) IngressBudgetBytes() int64 {
	return b.ingressBudgetBytes
}

// IsReady 判断节点是否具备接纳新连接的能力：非排空态、未达连接数上限且内存预算未耗尽。
func (b *Budget) IsReady() bool {
	if b.draining.Load() {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.activeConnections < b.maxConnections && b.reservedBytes < b.ingressBudgetBytes
}
