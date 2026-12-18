import { useEffect, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

export interface AppShellProps {
  /** 桌面端左侧栏内容 */
  desktopSidebar: ReactNode;
  /** 移动端滑出抽屉侧栏内容 */
  mobileSidebar: ReactNode;
  /** 主区顶部状态栏 */
  topBar: ReactNode;
  /** 中央主视图内容 */
  children: ReactNode;
  /** 右侧工作区文件抽屉内容 */
  workspaceDrawer?: ReactNode;
  /** 是否允许展示右侧工作区抽屉（仅对话视图且存在活跃角色卡时为 true） */
  showWorkspaceDrawer?: boolean;
}

/**
 * 响应式三栏骨架：
 * - 根容器强制 h-[100dvh] overflow-hidden，杜绝手机浏览器地址栏/软键盘导致的高度错位；
 * - 桌面端（>= 768px）：左侧 264px 可折叠 + 中央主区 + 右侧 400px 工作区抽屉；
 * - 移动端（< 768px）：左侧滑出抽屉带遮罩，右侧工作区抽屉自动切换为全屏覆层。
 */
export function AppShell({
  desktopSidebar,
  mobileSidebar,
  topBar,
  children,
  workspaceDrawer,
  showWorkspaceDrawer = false,
}: AppShellProps) {
  const sidebarOpen = useUIStore((s) => s.sidebarOpen);
  const mobileSidebarOpen = useUIStore((s) => s.mobileSidebarOpen);
  const workspaceDrawerOpen = useUIStore((s) => s.workspaceDrawerOpen);
  const setMobileSidebarOpen = useUIStore((s) => s.setMobileSidebarOpen);

  // 支持 ESC 关闭移动端侧滑抽屉
  useEffect(() => {
    if (!mobileSidebarOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileSidebarOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [mobileSidebarOpen, setMobileSidebarOpen]);

  const shouldRenderRightDrawer =
    Boolean(workspaceDrawer) && showWorkspaceDrawer && workspaceDrawerOpen;

  return (
    <div className="relative flex h-[100dvh] w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* 桌面端可折叠左侧栏（264px） */}
      <div
        className={cn(
          'hidden h-full shrink-0 overflow-hidden border-r border-[var(--border-subtle)]/70 transition-[width] duration-200 ease-out md:flex',
          sidebarOpen ? 'w-[264px]' : 'w-0 border-r-0',
        )}
      >
        <div className="h-full w-[264px] shrink-0">{desktopSidebar}</div>
      </div>

      {/* 移动端左侧滑出抽屉（带平滑遮罩淡入淡出与面板滑入过渡） */}
      <div
        aria-hidden={!mobileSidebarOpen}
        className={cn(
          'fixed inset-0 z-50 flex transition-[opacity,visibility] duration-200 ease-out md:hidden',
          mobileSidebarOpen
            ? 'pointer-events-auto visible opacity-100'
            : 'pointer-events-none invisible opacity-0',
        )}
      >
        <div
          aria-hidden="true"
          onClick={() => setMobileSidebarOpen(false)}
          className={cn(
            'fixed inset-0 bg-black/45 backdrop-blur-[1px] transition-opacity duration-200 ease-out',
            mobileSidebarOpen ? 'opacity-100' : 'opacity-0',
          )}
        />
        <div
          className={cn(
            'relative z-10 h-full w-[280px] max-w-[85vw] shadow-[var(--shadow-floating)] transition-transform duration-200 ease-out will-change-transform',
            mobileSidebarOpen ? 'translate-x-0' : '-translate-x-full',
          )}
        >
          {mobileSidebar}
        </div>
      </div>

      {/* 中央主区域 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
        {topBar}
        <main className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          {children}
        </main>
      </div>

      {/* 右侧工作区文件抽屉：桌面端 400px 侧栏 / 移动端全屏覆层 */}
      {shouldRenderRightDrawer && (
        <section
          aria-label="工作区文件抽屉"
          className="fixed inset-0 z-40 flex h-full w-full flex-col bg-[var(--bg-surface)] md:static md:z-auto md:w-[400px] md:shrink-0 md:border-l md:border-[var(--border-subtle)]"
        >
          {workspaceDrawer}
        </section>
      )}
    </div>
  );
}
