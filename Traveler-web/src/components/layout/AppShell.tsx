import { useCallback, useEffect, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import {
  useUIStore,
  WORKSPACE_DRAWER_MAX_WIDTH,
  WORKSPACE_DRAWER_MIN_WIDTH,
} from '@/stores/useUIStore';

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
 * - 桌面端（>= 768px）：左侧 264px 可折叠 + 中央主区 + 右侧可拖拽调宽工作区抽屉（340~680px）；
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
  const workspaceDrawerWidth = useUIStore((s) => s.workspaceDrawerWidth);
  const setWorkspaceDrawerWidth = useUIStore((s) => s.setWorkspaceDrawerWidth);
  const setMobileSidebarOpen = useUIStore((s) => s.setMobileSidebarOpen);

  const [isResizingDrawer, setIsResizingDrawer] = useState(false);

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

  const handleStartResizeDrawer = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = workspaceDrawerWidth;
      setIsResizingDrawer(true);

      const onMouseMove = (moveEvent: MouseEvent) => {
        const delta = startX - moveEvent.clientX;
        const maxAllowed = Math.min(
          WORKSPACE_DRAWER_MAX_WIDTH,
          Math.max(WORKSPACE_DRAWER_MIN_WIDTH, window.innerWidth - 360),
        );
        const nextWidth = Math.max(
          WORKSPACE_DRAWER_MIN_WIDTH,
          Math.min(maxAllowed, startWidth + delta),
        );
        setWorkspaceDrawerWidth(nextWidth);
      };

      const onMouseUp = () => {
        setIsResizingDrawer(false);
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [setWorkspaceDrawerWidth, workspaceDrawerWidth],
  );

  const shouldRenderRightDrawer =
    Boolean(workspaceDrawer) && showWorkspaceDrawer && workspaceDrawerOpen;

  return (
    <div
      className={cn(
        'relative flex h-[100dvh] w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]',
        isResizingDrawer && 'select-none cursor-col-resize',
      )}
    >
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

      {/* 右侧工作区文件抽屉：桌面端可拖拽调宽侧栏 / 移动端全屏覆层 */}
      {shouldRenderRightDrawer && (
        <section
          aria-label="工作区文件抽屉"
          style={{ ['--ws-drawer-w' as string]: `${workspaceDrawerWidth}px` }}
          className="fixed inset-0 z-40 flex h-full w-full flex-col bg-[var(--bg-surface)] md:relative md:inset-auto md:z-auto md:w-[var(--ws-drawer-w)] md:shrink-0 md:border-l md:border-[var(--border-subtle)]"
        >
          {/* 桌面端左边缘拖拽调宽手柄 */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖拽调整工作区抽屉宽度"
            title="左右拖拽调整工作区宽度"
            onMouseDown={handleStartResizeDrawer}
            className={cn(
              'hidden md:block absolute -left-1 top-0 bottom-0 z-20 w-2 cursor-col-resize transition-colors hover:bg-[var(--accent)]/35',
              isResizingDrawer && 'bg-[var(--accent)]/45',
            )}
          />
          {workspaceDrawer}
        </section>
      )}
    </div>
  );
}
