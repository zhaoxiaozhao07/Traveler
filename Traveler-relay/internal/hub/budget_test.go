package hub

import (
	"errors"
	"runtime"
	"sync"
	"testing"

	"traveler-relay/internal/config"
)

func TestBudgetConnectionAndMemoryLimits(t *testing.T) {
	b := NewBudget(2, 100, false)

	if !b.IsReady() {
		t.Fatalf("初始状态应就绪")
	}

	if err := b.TryAcquireConnection(); err != nil {
		t.Fatalf("第 1 个连接应准入: %v", err)
	}
	if err := b.TryAcquireConnection(); err != nil {
		t.Fatalf("第 2 个连接应准入: %v", err)
	}
	if b.IsReady() {
		t.Fatalf("达到最大连接数后应变为未就绪")
	}
	if err := b.TryAcquireConnection(); !errors.Is(err, ErrConnectionCapacity) {
		t.Fatalf("超出最大连接数应返回 ErrConnectionCapacity，实际: %v", err)
	}

	b.ReleaseConnection()
	if !b.IsReady() {
		t.Fatalf("释放一个连接后应恢复就绪")
	}

	// 测试字节预算
	if !b.ReserveBytes(60) {
		t.Fatalf("申请 60 字节应成功")
	}
	if b.ReserveBytes(41) {
		t.Fatalf("申请 41 字节超出 100 预算应失败")
	}
	if !b.ReserveBytes(40) {
		t.Fatalf("申请 40 字节正好达到预算上限应成功")
	}
	if b.IsReady() {
		t.Fatalf("内存预算耗尽时应变为未就绪")
	}
	if err := b.TryAcquireConnection(); !errors.Is(err, ErrMemoryPressure) {
		t.Fatalf("内存预算耗尽时准入连接应返回 ErrMemoryPressure，实际: %v", err)
	}

	b.ReleaseBytes(100)
	b.ReleaseBytes(50) // 重复释放不低于 0
	if b.ReservedBytes() != 0 {
		t.Fatalf("释放后保留字节数应为 0，实际为 %d", b.ReservedBytes())
	}

	// 测试排空态
	b.SetDraining(true)
	if b.IsReady() {
		t.Fatalf("排空态下 IsReady 应为 false")
	}
	b.SetDraining(false)
	if !b.IsReady() {
		t.Fatalf("取消排空态后应恢复就绪")
	}
}

func TestSessionAcquireReleaseRaceNoSplit(t *testing.T) {
	mgr := NewManager(config.Defaults(), nil, nil)
	const serverID = "srv_race_check"
	const workers = 32
	const rounds = 200

	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func() {
			defer wg.Done()
			for i := 0; i < rounds; i++ {
				s := mgr.acquireSession(serverID)
				// 模拟 HandleConn 获取 session 与进入 attach 之间的并发调度窗口
				runtime.Gosched()

				mgr.mu.RLock()
				cur := mgr.sessions[serverID]
				mgr.mu.RUnlock()
				if cur != s {
					t.Errorf("检测到会话分裂竞态：当前持有 %p，注册表内为 %p", s, cur)
				}

				mgr.cleanupSessionIfEmpty(serverID, s)
				mgr.releaseSession(serverID, s)
			}
		}()
	}
	wg.Wait()

	if got := mgr.ActiveSessions(); got != 0 {
		t.Fatalf("全部连接退出后 ActiveSessions 应归零，实际为 %d", got)
	}
}
