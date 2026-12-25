import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { listCards, markCardRead, queryKeys } from '@/api/endpoints';
import type { CardRecord } from '@/api/types';
import { ChatView } from '@/components/chat';
import { ArchitectWorkbench } from '@/components/architect/ArchitectWorkbench';
import { AuthGate } from '@/components/common/AuthGate';
import { CommandPalette } from '@/components/common/CommandPalette';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { ImageLightbox } from '@/components/common/ImageLightbox';
import { ToastViewport } from '@/components/common/Toast';
import { WorkspaceDrawer } from '@/components/drawer/WorkspaceDrawer';
import { AppShell } from '@/components/layout/AppShell';
import { Sidebar } from '@/components/layout/Sidebar';
import { TopBar } from '@/components/layout/TopBar';
import { CardSettingsDrawer } from '@/components/settings/CardSettingsDrawer';
import { GlobalSettingsModal } from '@/components/settings/GlobalSettingsModal';
import { CapabilitiesView } from '@/components/views/CapabilitiesView';
import { CardGalleryView } from '@/components/views/CardGalleryView';
import { MediaGalleryView } from '@/components/views/MediaGalleryView';
import { SchedulerView } from '@/components/views/SchedulerView';
import { useHashNavigation } from '@/hooks/useHashNavigation';
import { useSyncReconnect } from '@/hooks/useSyncReconnect';
import { useAuthStore } from '@/stores/useAuthStore';
import {
  getCardUiUnreadCount,
  useUIStore,
  type ActiveView,
} from '@/stores/useUIStore';

const DESKTOP_BREAKPOINT_QUERY = '(min-width: 768px)';
const EMPTY_CARDS: CardRecord[] = [];

/**
 * 订阅视口是否处于桌面端断点（与 Tailwind md: 768px 严格对齐），
 * 用于按视口仅挂载单份 Sidebar，避免移动端同时挂载隐藏的桌面侧边栏双实例。
 */
function useIsDesktopViewport(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return true;
    }
    return window.matchMedia(DESKTOP_BREAKPOINT_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia(DESKTOP_BREAKPOINT_QUERY);
    setIsDesktop(mql.matches);
    const onChange = (event: MediaQueryListEvent) => {
      setIsDesktop(event.matches);
    };
    mql.addEventListener('change', onChange);
    return () => {
      mql.removeEventListener('change', onChange);
    };
  }, []);

  return isDesktop;
}

/**
 * Traveler Web 根应用组件
 * 串联鉴权拦截、WebSocket 增量同步、响应式三栏骨架、流式对话、
 * 工作区文件抽屉、全局/单卡配置继承体系以及三大辅助功能视图。
 */
export default function App() {
  const queryClient = useQueryClient();
  const isDesktopViewport = useIsDesktopViewport();
  const authRequired = useAuthStore((s) => s.authRequired);

  const activeView = useUIStore((s) => s.activeView);
  const activeCardId = useUIStore((s) => s.activeCardId);
  const setActiveCardId = useUIStore((s) => s.setActiveCardId);
  const selectCard = useUIStore((s) => s.selectCard);
  const setActiveView = useUIStore((s) => s.setActiveView);
  const openArchitect = useUIStore((s) => s.openArchitect);
  const setWorkspaceDirty = useUIStore((s) => s.setWorkspaceDirty);
  const setWorkspaceDrawerOpen = useUIStore((s) => s.setWorkspaceDrawerOpen);
  const syncUnreadFromCards = useUIStore((s) => s.syncUnreadFromCards);
  const syncSystemTheme = useUIStore((s) => s.syncSystemTheme);

  const [pendingGlobalNav, setPendingGlobalNav] = useState<{
    description: string;
    run: () => void;
  } | null>(null);

  // 双向同步 URL Hash 路由（支持刷新保活与浏览器前进/后退）
  useHashNavigation();

  // 监听操作系统深浅色偏好变化（用于 theme === 'system'）
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return;
    }
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => syncSystemTheme();
    mediaQuery.addEventListener('change', handler);
    return () => {
      mediaQuery.removeEventListener('change', handler);
    };
  }, [syncSystemTheme]);

  // 全局快捷键：Ctrl/Cmd + K（命令面板）、Ctrl/Cmd + B（侧边栏）、Ctrl/Cmd + \（工作区）
  useEffect(() => {
    if (authRequired) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === 'k') {
        e.preventDefault();
        useUIStore.getState().toggleCommandPalette();
        return;
      }
      // 在输入框/文本域内仅响应 Cmd/Ctrl + K，不抢占编辑器常用快捷键
      const target = e.target as HTMLElement | null;
      const isEditable = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.isContentEditable),
      );
      if (isEditable) {
        return;
      }
      if (key === 'b') {
        e.preventDefault();
        useUIStore.getState().toggleSidebar();
      } else if (e.key === '\\') {
        const state = useUIStore.getState();
        if (state.activeView === 'chat' && state.activeCardId) {
          e.preventDefault();
          if (state.workspaceDrawerOpen && state.workspaceDirty) {
            setPendingGlobalNav({
              description:
                '右侧工作区编辑器中存在未保存的修改。关闭抽屉后未保存内容将丢失，确认关闭吗？',
              run: () => {
                setWorkspaceDirty(false);
                useUIStore.getState().setWorkspaceDrawerOpen(false);
              },
            });
          } else {
            state.toggleWorkspaceDrawer();
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [authRequired, setWorkspaceDirty]);

  // 启动 WebSocket 实时事件桥接与离线 sync 补拉引擎
  const { triggerManualSync } = useSyncReconnect();

  // 拉取角色卡列表（首次 401 自动切入 AuthGate）
  const {
    data: cardsData,
    isLoading: isLoadingCards,
    isSuccess: isCardsSuccess,
  } = useQuery({
    queryKey: queryKeys.cards,
    queryFn: listCards,
    enabled: !authRequired,
    staleTime: 15_000,
  });

  const cards = cardsData ?? EMPTY_CARDS;

  // 仅在角色卡列表成功拉取后同步未读主动消息数，并在尚未选中、旧卡失效或全部清空时对齐选中态
  useEffect(() => {
    if (!isCardsSuccess || !cardsData) {
      return;
    }
    syncUnreadFromCards(cardsData);
    if (cardsData.length === 0) {
      if (activeCardId !== null) {
        setWorkspaceDirty(false);
        setWorkspaceDrawerOpen(false);
        setActiveCardId(null);
      }
      return;
    }
    const exists = activeCardId
      ? cardsData.some((card) => card.id === activeCardId)
      : false;
    if (!exists) {
      setActiveCardId(cardsData[0].id);
    }
  }, [
    cardsData,
    isCardsSuccess,
    activeCardId,
    setActiveCardId,
    setWorkspaceDirty,
    setWorkspaceDrawerOpen,
    syncUnreadFromCards,
  ]);

  const activeCard = useMemo(
    () => cards.find((c) => c.id === activeCardId) ?? null,
    [cards, activeCardId],
  );

  // 供命令面板复用的带工作区脏检查导航封装
  const handlePaletteSelectCard = useCallback(
    (card: CardRecord) => {
      const ui = useUIStore.getState();
      const execute = () => {
        const serverUnread = getCardUiUnreadCount(card);
        const localUnread = ui.unreadCounts[card.id] ?? 0;
        selectCard(card.id);
        if (serverUnread > 0 || localUnread > 0) {
          queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
            prev?.map((item) =>
              item.id === card.id ? { ...item, ui_unread_proactive_count: 0 } : item,
            ),
          );
          void markCardRead(card.id).catch(() => {});
        }
      };
      if (ui.workspaceDirty && ui.activeView === 'chat' && ui.activeCardId !== card.id) {
        setPendingGlobalNav({
          description: `右侧工作区编辑器中存在未保存的修改。切换至角色「${card.name}」后未保存内容将丢失，确认继续吗？`,
          run: () => {
            setWorkspaceDirty(false);
            execute();
          },
        });
        return;
      }
      execute();
    },
    [queryClient, selectCard, setWorkspaceDirty],
  );

  const handlePaletteSwitchView = useCallback(
    (view: ActiveView) => {
      const ui = useUIStore.getState();
      if (ui.activeView === view) {
        return;
      }
      if (ui.workspaceDirty && ui.activeView === 'chat' && view !== 'chat') {
        setPendingGlobalNav({
          description:
            '右侧工作区编辑器中存在未保存的修改。离开当前对话视图后未保存内容将丢失，确认继续切换吗？',
          run: () => {
            setWorkspaceDirty(false);
            setActiveView(view);
          },
        });
        return;
      }
      setActiveView(view);
    },
    [setActiveView, setWorkspaceDirty],
  );

  const handlePaletteOpenArchitect = useCallback(() => {
    const ui = useUIStore.getState();
    if (ui.activeView === 'architect') {
      return;
    }
    if (ui.workspaceDirty && ui.activeView === 'chat') {
      setPendingGlobalNav({
        description:
          '右侧工作区编辑器中存在未保存的修改。进入角色卡构建师后未保存内容将丢失，确认继续切换吗？',
        run: () => {
          setWorkspaceDirty(false);
          openArchitect(null);
        },
      });
      return;
    }
    openArchitect(null);
  }, [openArchitect, setWorkspaceDirty]);

  if (authRequired) {
    return (
      <>
        <AuthGate />
        <ToastViewport />
      </>
    );
  }

  return (
    <>
      <AppShell
        desktopSidebar={
          isDesktopViewport ? (
            <Sidebar
              cards={cards}
              isLoadingCards={isLoadingCards}
              onManualSync={() => void triggerManualSync()}
            />
          ) : null
        }
        mobileSidebar={
          !isDesktopViewport ? (
            <Sidebar
              cards={cards}
              isLoadingCards={isLoadingCards}
              isMobile
              onManualSync={() => void triggerManualSync()}
            />
          ) : null
        }
        topBar={<TopBar activeCard={activeCard} />}
        showWorkspaceDrawer={activeView === 'chat' && Boolean(activeCard)}
        workspaceDrawer={
          activeCard ? <WorkspaceDrawer card={activeCard} /> : null
        }
      >
        {activeView === 'chat' && <ChatView card={activeCard} />}
        {activeView === 'architect' && <ArchitectWorkbench cards={cards} />}
        {activeView === 'cardGallery' && <CardGalleryView cards={cards} />}
        {activeView === 'media' && <MediaGalleryView cards={cards} />}
        {activeView === 'scheduler' && <SchedulerView cards={cards} />}
        {activeView === 'capabilities' && <CapabilitiesView cards={cards} />}
      </AppShell>

      <CommandPalette
        cards={cards}
        activeCard={activeCard}
        onSelectCard={handlePaletteSelectCard}
        onSwitchView={handlePaletteSwitchView}
        onOpenArchitect={handlePaletteOpenArchitect}
      />
      <GlobalSettingsModal />
      <CardSettingsDrawer cards={cards} />
      <ImageLightbox />
      <ToastViewport />
      <ConfirmDialog
        open={Boolean(pendingGlobalNav)}
        onOpenChange={(open) => {
          if (!open) {
            setPendingGlobalNav(null);
          }
        }}
        variant="danger"
        title="工作区存在未保存的修改"
        description={pendingGlobalNav?.description}
        confirmText="放弃修改并继续"
        cancelText="留在当前"
        onConfirm={() => {
          const action = pendingGlobalNav;
          setPendingGlobalNav(null);
          action?.run();
        }}
      />
    </>
  );
}
