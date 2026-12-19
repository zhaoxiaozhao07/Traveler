package hub

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/coder/websocket"

	"traveler-relay/internal/config"
	"traveler-relay/internal/protocol"
)

// Stats 提供中转注册表与容量账本的只读瞬时快照。
type Stats struct {
	Ready             bool
	Draining          bool
	ActiveWebSockets  int64
	ActiveSessions    int64
	ReservedBytes     int64
	MaxConnections    int64
	IngressBudgetByte int64
}

// Manager 维护全局 serverId -> Session 并发注册表、资源预算与全生命周期调度。
type Manager struct {
	cfg     config.Config
	budget  *Budget
	metrics MetricsRecorder
	logger  *slog.Logger

	mu       sync.RWMutex
	sessions map[string]*Session

	connWG sync.WaitGroup
}

// NewManager 初始化中转核心管理器。
func NewManager(cfg config.Config, metrics MetricsRecorder, logger *slog.Logger) *Manager {
	if metrics == nil {
		metrics = NoopMetrics{}
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &Manager{
		cfg:      cfg,
		budget:   NewBudget(cfg.MaxConnections, cfg.IngressBudgetBytes, cfg.Drain),
		metrics:  metrics,
		logger:   logger,
		sessions: make(map[string]*Session),
	}
}

// Config 返回管理器当前生效配置。
func (m *Manager) Config() config.Config {
	return m.cfg
}

// Budget 返回底层容量预算账本。
func (m *Manager) Budget() *Budget {
	return m.budget
}

// Metrics 返回指标记录器。
func (m *Manager) Metrics() MetricsRecorder {
	return m.metrics
}

// SetDraining 动态切换节点排空状态。
func (m *Manager) SetDraining(draining bool) {
	m.budget.SetDraining(draining)
}

// IsDraining 返回节点是否处于排空态。
func (m *Manager) IsDraining() bool {
	return m.budget.IsDraining()
}

// IsReady 返回节点当前是否处于可接纳新连接就绪状态。
func (m *Manager) IsReady() bool {
	return m.budget.IsReady()
}

// ActiveSessions 返回当前注册表中活跃的 serverId 会话数量。
func (m *Manager) ActiveSessions() int64 {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return int64(len(m.sessions))
}

// Stats 返回节点当前核心运行快照。
func (m *Manager) Stats() Stats {
	return Stats{
		Ready:             m.budget.IsReady(),
		Draining:          m.budget.IsDraining(),
		ActiveWebSockets:  m.budget.ActiveConnections(),
		ActiveSessions:    m.ActiveSessions(),
		ReservedBytes:     m.budget.ReservedBytes(),
		MaxConnections:    m.budget.MaxConnections(),
		IngressBudgetByte: m.budget.IngressBudgetBytes(),
	}
}

// AdmitUpgrade 在 WebSocket 升级前执行排空拦截与连接容量准入检查。
// 返回的 release 函数必须在升级失败或连接退出时确保调用一次。
func (m *Manager) AdmitUpgrade(params protocol.ConnectionParams) (func(), error) {
	if m.budget.IsDraining() {
		// 排空期间拒绝新建会话；仅允许已有活跃会话下的 Daemon Data WS 完成在途配对。
		m.mu.RLock()
		_, exists := m.sessions[params.ServerID]
		m.mu.RUnlock()
		if !exists || !params.IsDaemonData() {
			return nil, ErrDraining
		}
	}

	if err := m.budget.TryAcquireConnection(); err != nil {
		m.metrics.IncConnectionRejection()
		return nil, err
	}

	var once sync.Once
	release := func() {
		once.Do(func() {
			m.budget.ReleaseConnection()
		})
	}
	return release, nil
}

// HandleConn 接管已升级完成的 WebSocket 连接并阻塞运行至连接关闭清理完毕。
func (m *Manager) HandleConn(wsConn *websocket.Conn, params protocol.ConnectionParams) {
	m.connWG.Add(1)
	defer m.connWG.Done()

	if params.IsControl() {
		wsConn.SetReadLimit(protocol.MaxControlPayloadBytes)
	} else {
		wsConn.SetReadLimit(protocol.MaxDataPayloadBytes)
	}

	p := newPeerConn(
		wsConn,
		params,
		m.cfg.DeliveryTimeout(),
		m.cfg.ControlQueueBytes,
		m.cfg.EffectivePingInterval(),
		m.cfg.EffectivePongTimeout(),
		m.metrics,
	)
	p.Start()
	defer func() {
		p.CloseNow()
		p.WaitLoops()
	}()

	session := m.acquireSession(params.ServerID)
	defer m.releaseSession(params.ServerID, session)

	switch {
	case params.Version == 1:
		m.serveV1(session, p)
	case params.IsControl():
		m.serveV2Control(session, p)
	case params.IsV2Client():
		m.serveV2Client(session, p)
	case params.IsDaemonData():
		m.serveV2DaemonData(session, p)
	}
}

func (m *Manager) serveV2Control(session *Session, p *peerConn) {
	session.attachControl(p)
	defer session.detachControl(p)

	for {
		msgType, payload, err := p.Read()
		if err != nil {
			return
		}

		// Control WS 仅允许 UTF-8 JSON 文本帧 {"type":"ping"}。
		if msgType != websocket.MessageText {
			p.CloseSync(protocol.CloseUnsupportedData, protocol.ReasonUnsupportedControl)
			return
		}
		if err := protocol.ParseControlPing(payload); err != nil {
			p.CloseSync(protocol.CloseUnsupportedData, protocol.ReasonUnsupportedControl)
			return
		}

		pong := protocol.MarshalPong(time.Now())
		if err := p.EnqueueControl(pong); err != nil {
			return
		}
	}
}

func (m *Manager) serveV2Client(session *Session, p *peerConn) {
	cs := session.attachV2Client(p)
	defer session.detachV2Client(p)

	for {
		msgType, payload, err := p.Read()
		if err != nil {
			return
		}

		// Client -> Daemon 帧必须执行无状态 X25519 公钥规范校验。
		outcome, hsType := protocol.ValidateHandshake(payload)
		switch outcome {
		case protocol.HandshakeAccepted:
			m.metrics.ObserveHandshake(true, 2, hsType)
		case protocol.HandshakeRejected:
			m.metrics.ObserveHandshake(false, 2, hsType)
			p.CloseSync(protocol.ClosePolicyViolation, protocol.ReasonInvalidHandshakeKey)
			return
		}

		if !m.budget.ReserveBytes(int64(len(payload))) {
			p.CloseSync(protocol.CloseTryAgainLater, protocol.ReasonRelayIngressCapacity)
			return
		}

		if err := session.forwardFromV2Client(p, cs, msgType, payload); err != nil {
			return
		}
	}
}

func (m *Manager) serveV2DaemonData(session *Session, p *peerConn) {
	session.attachV2DaemonData(p)
	defer session.detachV2DaemonData(p)

	for {
		msgType, payload, err := p.Read()
		if err != nil {
			return
		}

		if !m.budget.ReserveBytes(int64(len(payload))) {
			p.CloseSync(protocol.CloseTryAgainLater, protocol.ReasonRelayIngressCapacity)
			return
		}

		if err := session.forwardFromV2DaemonData(p, msgType, payload); err != nil {
			return
		}
	}
}

func (m *Manager) serveV1(session *Session, p *peerConn) {
	session.attachV1(p)
	defer session.detachV1(p)

	for {
		msgType, payload, err := p.Read()
		if err != nil {
			return
		}

		if p.params.Role == protocol.RoleClient {
			outcome, hsType := protocol.ValidateHandshake(payload)
			switch outcome {
			case protocol.HandshakeAccepted:
				m.metrics.ObserveHandshake(true, 1, hsType)
			case protocol.HandshakeRejected:
				m.metrics.ObserveHandshake(false, 1, hsType)
				p.CloseSync(protocol.ClosePolicyViolation, protocol.ReasonInvalidHandshakeKey)
				return
			}
		}

		if !m.budget.ReserveBytes(int64(len(payload))) {
			p.CloseSync(protocol.CloseTryAgainLater, protocol.ReasonRelayIngressCapacity)
			return
		}

		if err := session.forwardV1(p, msgType, payload); err != nil {
			return
		}
	}
}

// Shutdown 进入排空态，通知所有活跃连接关闭并等待连接协程退出（超时后强制关闭残留连接）。
func (m *Manager) Shutdown(ctx context.Context) error {
	m.SetDraining(true)

	m.mu.RLock()
	sessions := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		sessions = append(sessions, s)
	}
	m.mu.RUnlock()

	for _, s := range sessions {
		s.closeAll(protocol.CloseServiceRestart, protocol.ReasonServerDisconnected)
	}

	done := make(chan struct{})
	go func() {
		m.connWG.Wait()
		close(done)
	}()

	select {
	case <-done:
		return nil
	case <-ctx.Done():
		for _, s := range sessions {
			s.forceCloseAll()
		}
		<-done
		return ctx.Err()
	}
}

func (m *Manager) acquireSession(serverID string) *Session {
	m.mu.Lock()
	defer m.mu.Unlock()

	if s, ok := m.sessions[serverID]; ok {
		s.activeConns++
		return s
	}
	s := newSession(serverID, m)
	s.activeConns = 1
	m.sessions[serverID] = s
	return s
}

func (m *Manager) releaseSession(serverID string, target *Session) {
	m.mu.Lock()
	defer m.mu.Unlock()

	cur, ok := m.sessions[serverID]
	if !ok || cur != target {
		return
	}
	if cur.activeConns > 0 {
		cur.activeConns--
	}
	if cur.activeConns == 0 {
		cur.mu.Lock()
		empty := cur.isEmptyLocked()
		cur.mu.Unlock()
		if empty {
			delete(m.sessions, serverID)
		}
	}
}

func (m *Manager) cleanupSessionIfEmpty(serverID string, target *Session) {
	m.mu.Lock()
	defer m.mu.Unlock()

	cur, ok := m.sessions[serverID]
	if !ok || cur != target || cur.activeConns > 0 {
		return
	}
	cur.mu.Lock()
	empty := cur.isEmptyLocked()
	cur.mu.Unlock()
	if empty {
		delete(m.sessions, serverID)
	}
}
