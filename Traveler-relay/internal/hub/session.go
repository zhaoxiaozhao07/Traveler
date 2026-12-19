package hub

import (
	"errors"
	"sync"
	"time"

	"github.com/coder/websocket"

	"traveler-relay/internal/protocol"
)

type pendingFrame struct {
	msgType websocket.MessageType
	payload []byte
}

type v2ClientState struct {
	conn         *peerConn
	pending      []pendingFrame
	pendingBytes int64
	flushDone    chan struct{}
}

type v2Slot struct {
	connectionID    string
	generation      uint64
	clients         map[*peerConn]*v2ClientState
	data            *peerConn
	nudgeTimer      *time.Timer
	attachTimer     *time.Timer
	orphanDataTimer *time.Timer
}

// Session 管理单个 serverId 下的 v2 双通道（Control WS / Data WS / Client WS）及 v1 兼容会话状态机。
type Session struct {
	serverID string
	manager  *Manager

	// activeConns 记录当前正在 HandleConn 中持有本 Session 引用的活跃连接数，仅在持有 manager.mu 时读写。
	activeConns int

	mu       sync.Mutex
	nextGen  uint64
	control  *peerConn
	slots    map[string]*v2Slot
	v1Server *peerConn
	v1Client *peerConn
}

func newSession(serverID string, manager *Manager) *Session {
	return &Session{
		serverID: serverID,
		manager:  manager,
		slots:    make(map[string]*v2Slot),
	}
}

// isEmptyLocked 判断当前会话下是否已无任何活跃连接（调用方必须已持有 s.mu）。
func (s *Session) isEmptyLocked() bool {
	return s.control == nil && len(s.slots) == 0 && s.v1Server == nil && s.v1Client == nil
}

// activeClientIDsLocked 收集当前所有存在活跃客户端的 connectionId（调用方必须已持有 s.mu）。
func (s *Session) activeClientIDsLocked() []string {
	ids := make([]string, 0, len(s.slots))
	for connID, slot := range s.slots {
		if len(slot.clients) > 0 {
			ids = append(ids, connID)
		}
	}
	return ids
}

// attachControl 注册新的 v2 Daemon Control WS，顶替旧连接并下发当前客户端 sync 快照。
func (s *Session) attachControl(p *peerConn) {
	s.mu.Lock()
	old := s.control
	s.control = p
	syncPayload := protocol.MarshalSync(s.activeClientIDsLocked())
	// 在锁内入队以严格保证 sync 排在后续任何 connected / disconnected 之前。
	_ = p.EnqueueControl(syncPayload)
	s.mu.Unlock()

	if old != nil {
		old.CloseAsync(protocol.ClosePolicyViolation, protocol.ReasonReplacedByNewConn)
	}
}

// detachControl 注销已断开的 v2 Daemon Control WS（仅在仍为当前活跃控制连接时清空）。
func (s *Session) detachControl(p *peerConn) {
	s.mu.Lock()
	if s.control == p {
		s.control = nil
	}
	empty := s.isEmptyLocked()
	s.mu.Unlock()

	if empty {
		s.manager.cleanupSessionIfEmpty(s.serverID, s)
	}
}

// attachV2Client 注册新的 v2 Client WS，向在线 Control WS 发送 connected 并启动配对看门狗。
func (s *Session) attachV2Client(p *peerConn) *v2ClientState {
	connID := p.params.ConnectionID
	cs := &v2ClientState{conn: p}

	s.mu.Lock()
	slot, ok := s.slots[connID]
	if !ok {
		s.nextGen++
		slot = &v2Slot{
			connectionID: connID,
			generation:   s.nextGen,
			clients:      make(map[*peerConn]*v2ClientState),
		}
		s.slots[connID] = slot
	}
	slot.clients[p] = cs

	if s.control != nil {
		_ = s.control.EnqueueControl(protocol.MarshalConnected(connID))
	}

	if slot.data == nil {
		s.startWatchdogLocked(slot)
	} else {
		stopSlotTimersLocked(slot)
	}
	s.mu.Unlock()

	return cs
}

// startWatchdogLocked 为等待 Daemon Data WS 配对的槽位启动催促（默认 10s）与超时（默认 15s）看门狗。
func (s *Session) startWatchdogLocked(slot *v2Slot) {
	attachTimeout := s.manager.cfg.DataAttachTimeout()
	nudgeDelay := s.manager.cfg.EffectiveControlNudgeDelay()
	connID := slot.connectionID
	gen := slot.generation

	if slot.nudgeTimer == nil && nudgeDelay > 0 && nudgeDelay < attachTimeout {
		slot.nudgeTimer = time.AfterFunc(nudgeDelay, func() {
			s.onNudgeTimeout(connID, gen)
		})
	}
	if slot.attachTimer == nil && attachTimeout > 0 {
		slot.attachTimer = time.AfterFunc(attachTimeout, func() {
			s.onAttachTimeout(connID, gen)
		})
	}
}

func stopSlotTimersLocked(slot *v2Slot) {
	if slot.nudgeTimer != nil {
		slot.nudgeTimer.Stop()
		slot.nudgeTimer = nil
	}
	if slot.attachTimer != nil {
		slot.attachTimer.Stop()
		slot.attachTimer = nil
	}
	if slot.orphanDataTimer != nil {
		slot.orphanDataTimer.Stop()
		slot.orphanDataTimer = nil
	}
}

func (s *Session) startOrphanDataTimerLocked(slot *v2Slot) {
	attachTimeout := s.manager.cfg.DataAttachTimeout()
	if slot.orphanDataTimer == nil && attachTimeout > 0 {
		connID := slot.connectionID
		gen := slot.generation
		slot.orphanDataTimer = time.AfterFunc(attachTimeout, func() {
			s.onOrphanDataTimeout(connID, gen)
		})
	}
}

func (s *Session) onOrphanDataTimeout(connID string, gen uint64) {
	var orphanData *peerConn
	var empty bool

	s.mu.Lock()
	slot, ok := s.slots[connID]
	if !ok || slot.generation != gen || len(slot.clients) > 0 {
		s.mu.Unlock()
		return
	}
	stopSlotTimersLocked(slot)
	orphanData = slot.data
	slot.data = nil
	delete(s.slots, connID)
	empty = s.isEmptyLocked()
	s.mu.Unlock()

	if orphanData != nil {
		orphanData.CloseAsync(protocol.CloseGoingAway, protocol.ReasonClientDisconnected)
	}
	if empty {
		s.manager.cleanupSessionIfEmpty(s.serverID, s)
	}
}

func (s *Session) onNudgeTimeout(connID string, gen uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()

	slot, ok := s.slots[connID]
	if !ok || slot.generation != gen || len(slot.clients) == 0 || slot.data != nil {
		return
	}
	if s.control == nil {
		return
	}

	// 满催促阈值（默认 10s）仍未收到对应 Data WS，向 Control WS 重发全量 sync 催促。
	_ = s.control.EnqueueControl(protocol.MarshalSync(s.activeClientIDsLocked()))
}

func (s *Session) onAttachTimeout(connID string, gen uint64) {
	s.mu.Lock()
	slot, ok := s.slots[connID]
	if !ok || slot.generation != gen || len(slot.clients) == 0 || slot.data != nil {
		s.mu.Unlock()
		return
	}

	stopSlotTimersLocked(slot)
	clients := make([]*peerConn, 0, len(slot.clients))
	for c := range slot.clients {
		clients = append(clients, c)
	}

	deadControl := s.control
	if deadControl != nil {
		// 有在线 Control WS 却满超时未拉起 Data WS，判定 Control 僵死并置空。
		s.control = nil
	}
	s.mu.Unlock()

	if deadControl == nil {
		// 无在线 Control WS 且等待超时：以 1012 Server disconnected 关闭客户端。
		for _, c := range clients {
			c.CloseAsync(protocol.CloseServiceRestart, protocol.ReasonServerDisconnected)
		}
		return
	}

	// 有在线 Control WS 但僵死未响应：客户端关 1013 Delivery unavailable，Control 关 1011 Control unresponsive。
	for _, c := range clients {
		c.CloseAsync(protocol.CloseTryAgainLater, protocol.ReasonDeliveryUnavailable)
	}
	deadControl.CloseAsync(protocol.CloseInternalError, protocol.ReasonControlUnresponsive)
}

// detachV2Client 清理断开的 v2 Client：归还未冲刷的缓冲字节，若为最后一个 Client 则关闭 Data WS 并通知 Control。
func (s *Session) detachV2Client(p *peerConn) {
	connID := p.params.ConnectionID

	var releaseBytes int64
	var dataToClose *peerConn

	s.mu.Lock()
	if slot, ok := s.slots[connID]; ok {
		if cs, exists := slot.clients[p]; exists {
			releaseBytes = cs.pendingBytes
			cs.pending = nil
			cs.pendingBytes = 0
			delete(slot.clients, p)
		}

		if len(slot.clients) == 0 {
			stopSlotTimersLocked(slot)
			if slot.data != nil {
				dataToClose = slot.data
				slot.data = nil
			}
			delete(s.slots, connID)
			if s.control != nil {
				_ = s.control.EnqueueControl(protocol.MarshalDisconnected(connID))
			}
		}
	}
	empty := s.isEmptyLocked()
	s.mu.Unlock()

	if releaseBytes > 0 {
		s.manager.budget.ReleaseBytes(releaseBytes)
	}
	if dataToClose != nil {
		dataToClose.CloseAsync(protocol.CloseGoingAway, protocol.ReasonClientDisconnected)
	}
	if empty {
		s.manager.cleanupSessionIfEmpty(s.serverID, s)
	}
}

// attachV2DaemonData 注册 v2 Daemon Data WS，顶替同 connectionId 旧连接并按序冲刷所有已缓冲的预握手帧。
func (s *Session) attachV2DaemonData(p *peerConn) {
	connID := p.params.ConnectionID

	type flushJob struct {
		client *peerConn
		frames []pendingFrame
		done   chan struct{}
	}

	var oldData *peerConn
	var jobs []flushJob

	s.mu.Lock()
	slot, ok := s.slots[connID]
	if !ok {
		s.nextGen++
		slot = &v2Slot{
			connectionID: connID,
			generation:   s.nextGen,
			clients:      make(map[*peerConn]*v2ClientState),
		}
		s.slots[connID] = slot
	}

	oldData = slot.data
	slot.data = p
	stopSlotTimersLocked(slot)
	if len(slot.clients) == 0 {
		// 客户端在 Daemon Data WS 抵达前已闪断：启动空闲回收定时器防止孤儿槽位泄漏
		s.startOrphanDataTimerLocked(slot)
	}

	for _, cs := range slot.clients {
		if len(cs.pending) > 0 {
			frames := cs.pending
			cs.pending = nil
			cs.pendingBytes = 0
			done := make(chan struct{})
			cs.flushDone = done
			jobs = append(jobs, flushJob{
				client: cs.conn,
				frames: frames,
				done:   done,
			})
		}
	}
	s.mu.Unlock()

	if oldData != nil {
		oldData.CloseAsync(protocol.ClosePolicyViolation, protocol.ReasonReplacedByNewConn)
	}

	for _, job := range jobs {
		j := job
		s.manager.connWG.Add(1)
		go func() {
			defer s.manager.connWG.Done()
			s.flushPendingFrames(p, j.client, j.frames, j.done)
		}()
	}
}

func (s *Session) flushPendingFrames(dataConn, clientConn *peerConn, frames []pendingFrame, done chan struct{}) {
	defer close(done)

	for i, frame := range frames {
		frameLen := int64(len(frame.payload))
		err := dataConn.SendFrame(clientConn.LifeCtx(), frame.msgType, frame.payload)
		s.manager.budget.ReleaseBytes(frameLen)

		if err != nil {
			// 释放剩余未发出帧所占用的全局预算字节，避免账本泄漏。
			for _, rem := range frames[i+1:] {
				s.manager.budget.ReleaseBytes(int64(len(rem.payload)))
			}
			if errors.Is(err, ErrSlowConsumer) {
				clientConn.CloseAsync(protocol.CloseTryAgainLater, protocol.ReasonDeliveryUnavailable)
			}
			return
		}
	}
}

// detachV2DaemonData 注销已断开的 v2 Daemon Data WS；仅当仍为当前活跃 Data WS 时联动关闭对端 Client。
func (s *Session) detachV2DaemonData(p *peerConn) {
	connID := p.params.ConnectionID
	var clientsToClose []*peerConn

	s.mu.Lock()
	if slot, ok := s.slots[connID]; ok {
		if slot.data == p {
			slot.data = nil
			for c := range slot.clients {
				clientsToClose = append(clientsToClose, c)
			}
			if len(slot.clients) == 0 {
				stopSlotTimersLocked(slot)
				delete(s.slots, connID)
			}
		}
	}
	empty := s.isEmptyLocked()
	s.mu.Unlock()

	for _, c := range clientsToClose {
		c.CloseAsync(protocol.CloseServiceRestart, protocol.ReasonServerDisconnected)
	}
	if empty {
		s.manager.cleanupSessionIfEmpty(s.serverID, s)
	}
}

// forwardFromV2Client 处理 v2 Client 发来的单帧：未配对时进入有界预握手缓冲，已配对时保序直转至 Daemon Data WS。
// 调用前调用方已为该帧预留全局 budget 字节，由本方法负责在入缓冲后的生命周期内或直转完成后归还。
func (s *Session) forwardFromV2Client(p *peerConn, cs *v2ClientState, msgType websocket.MessageType, payload []byte) error {
	frameLen := int64(len(payload))
	connID := p.params.ConnectionID

	s.mu.Lock()
	slot, ok := s.slots[connID]
	if !ok {
		s.mu.Unlock()
		s.manager.budget.ReleaseBytes(frameLen)
		return ErrPeerClosed
	}

	if slot.data == nil {
		maxFrames := s.manager.cfg.EffectivePendingMaxFrames()
		maxBytes := s.manager.cfg.EffectivePendingMaxBytes()
		if len(cs.pending)+1 > maxFrames || cs.pendingBytes+frameLen > maxBytes {
			s.mu.Unlock()
			s.manager.budget.ReleaseBytes(frameLen)
			p.CloseSync(protocol.CloseTryAgainLater, protocol.ReasonRelayIngressCapacity)
			return ErrPeerClosed
		}
		cs.pending = append(cs.pending, pendingFrame{
			msgType: msgType,
			payload: payload,
		})
		cs.pendingBytes += frameLen
		s.mu.Unlock()
		return nil
	}

	target := slot.data
	flushDone := cs.flushDone
	s.mu.Unlock()

	if flushDone != nil {
		select {
		case <-flushDone:
		case <-p.Stopping():
			s.manager.budget.ReleaseBytes(frameLen)
			return ErrPeerClosed
		}
		// 冲刷等待期间可能发生 Data WS 替换，重新读取最新目标连接。
		s.mu.Lock()
		if curSlot, exists := s.slots[connID]; exists {
			target = curSlot.data
		} else {
			target = nil
		}
		s.mu.Unlock()
		if target == nil {
			s.manager.budget.ReleaseBytes(frameLen)
			return ErrPeerClosed
		}
	}

	err := target.SendFrame(p.LifeCtx(), msgType, payload)
	s.manager.budget.ReleaseBytes(frameLen)
	if errors.Is(err, ErrSlowConsumer) {
		p.CloseSync(protocol.CloseTryAgainLater, protocol.ReasonDeliveryUnavailable)
		return err
	}
	return err
}

// forwardFromV2DaemonData 处理 v2 Daemon Data WS 发往 Client 的单帧。
func (s *Session) forwardFromV2DaemonData(p *peerConn, msgType websocket.MessageType, payload []byte) error {
	frameLen := int64(len(payload))
	connID := p.params.ConnectionID

	s.mu.Lock()
	var targets []*peerConn
	if slot, ok := s.slots[connID]; ok && slot.data == p {
		targets = make([]*peerConn, 0, len(slot.clients))
		for c := range slot.clients {
			targets = append(targets, c)
		}
	}
	s.mu.Unlock()

	if len(targets) == 0 {
		s.manager.budget.ReleaseBytes(frameLen)
		return nil
	}

	var delivered bool
	var lastErr error
	for _, target := range targets {
		if err := target.SendFrame(p.LifeCtx(), msgType, payload); err == nil {
			delivered = true
		} else {
			lastErr = err
		}
	}
	s.manager.budget.ReleaseBytes(frameLen)

	if !delivered && errors.Is(lastErr, ErrSlowConsumer) {
		p.CloseSync(protocol.CloseTryAgainLater, protocol.ReasonDeliveryUnavailable)
		return lastErr
	}
	return nil
}

// attachV1 注册 v1 协议兼容连接（单 server / 单 client，新连接顶替同角色旧连接）。
func (s *Session) attachV1(p *peerConn) {
	s.mu.Lock()
	var old *peerConn
	if p.params.Role == protocol.RoleServer {
		old = s.v1Server
		s.v1Server = p
	} else {
		old = s.v1Client
		s.v1Client = p
	}
	s.mu.Unlock()

	if old != nil {
		old.CloseAsync(protocol.ClosePolicyViolation, protocol.ReasonReplacedByNewConn)
	}
}

// detachV1 注销断开的 v1 连接。
func (s *Session) detachV1(p *peerConn) {
	s.mu.Lock()
	if p.params.Role == protocol.RoleServer {
		if s.v1Server == p {
			s.v1Server = nil
		}
	} else {
		if s.v1Client == p {
			s.v1Client = nil
		}
	}
	empty := s.isEmptyLocked()
	s.mu.Unlock()

	if empty {
		s.manager.cleanupSessionIfEmpty(s.serverID, s)
	}
}

// forwardV1 将 v1 帧透传至对端（若对端尚未在线则直接释放预算并丢弃，对齐 paseo-relay v1 语义）。
func (s *Session) forwardV1(p *peerConn, msgType websocket.MessageType, payload []byte) error {
	frameLen := int64(len(payload))

	s.mu.Lock()
	var target *peerConn
	if p.params.Role == protocol.RoleServer {
		target = s.v1Client
	} else {
		target = s.v1Server
	}
	s.mu.Unlock()

	if target == nil {
		s.manager.budget.ReleaseBytes(frameLen)
		return nil
	}

	err := target.SendFrame(p.LifeCtx(), msgType, payload)
	s.manager.budget.ReleaseBytes(frameLen)
	if errors.Is(err, ErrSlowConsumer) {
		p.CloseSync(protocol.CloseTryAgainLater, protocol.ReasonDeliveryUnavailable)
		return err
	}
	return nil
}

// closeAll 优雅关闭当前会话下的全部连接（用于进程排空停机）。
func (s *Session) closeAll(code websocket.StatusCode, reason string) {
	s.mu.Lock()
	var conns []*peerConn
	if s.control != nil {
		conns = append(conns, s.control)
	}
	if s.v1Server != nil {
		conns = append(conns, s.v1Server)
	}
	if s.v1Client != nil {
		conns = append(conns, s.v1Client)
	}
	for _, slot := range s.slots {
		stopSlotTimersLocked(slot)
		if slot.data != nil {
			conns = append(conns, slot.data)
		}
		for c := range slot.clients {
			conns = append(conns, c)
		}
	}
	s.mu.Unlock()

	for _, c := range conns {
		c.CloseAsync(code, reason)
	}
}

// forceCloseAll 强制关闭当前会话下所有残留连接。
func (s *Session) forceCloseAll() {
	s.mu.Lock()
	var conns []*peerConn
	if s.control != nil {
		conns = append(conns, s.control)
	}
	if s.v1Server != nil {
		conns = append(conns, s.v1Server)
	}
	if s.v1Client != nil {
		conns = append(conns, s.v1Client)
	}
	for _, slot := range s.slots {
		stopSlotTimersLocked(slot)
		if slot.data != nil {
			conns = append(conns, slot.data)
		}
		for c := range slot.clients {
			conns = append(conns, c)
		}
	}
	s.mu.Unlock()

	for _, c := range conns {
		c.ForceCloseNow()
	}
}
