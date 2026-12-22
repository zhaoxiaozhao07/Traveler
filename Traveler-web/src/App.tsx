import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { listCards, queryKeys } from '@/api/endpoints';
import { ChatView } from '@/components/chat';
import { ArchitectWorkbench } from '@/components/architect/ArchitectWorkbench';
import { AuthGate } from '@/components/common/AuthGate';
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
import { useSyncReconnect } from '@/hooks/useSyncReconnect';
import { useAuthStore } from '@/stores/useAuthStore';
import { useUIStore } from '@/stores/useUIStore';

const DESKTOP_BREAKPOINT_QUERY = '(min-width: 768px)';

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
  const isDesktopViewport = useIsDesktopViewport();
  const authRequired = useAuthStore((s) => s.authRequired);

  const activeView = useUIStore((s) => s.activeView);
  const activeCardId = useUIStore((s) => s.activeCardId);
  const setActiveCardId = useUIStore((s) => s.setActiveCardId);
  const syncUnreadFromCards = useUIStore((s) => s.syncUnreadFromCards);
  const syncSystemTheme = useUIStore((s) => s.syncSystemTheme);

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

  // 启动 WebSocket 实时事件桥接与离线 sync 补拉引擎
  const { triggerManualSync } = useSyncReconnect();

  // 拉取角色卡列表（首次 401 自动切入 AuthGate）
  const { data: cards = [], isLoading: isLoadingCards } = useQuery({
    queryKey: queryKeys.cards,
    queryFn: listCards,
    enabled: !authRequired,
    staleTime: 15_000,
  });

  // 同步角色卡未读主动消息数，并在尚未选中或旧卡失效时默认选中首张卡片
  useEffect(() => {
    if (cards.length === 0) {
      return;
    }
    syncUnreadFromCards(cards);
    const exists = activeCardId
      ? cards.some((card) => card.id === activeCardId)
      : false;
    if (!exists) {
      setActiveCardId(cards[0].id);
    }
  }, [cards, activeCardId, setActiveCardId, syncUnreadFromCards]);

  const activeCard = useMemo(
    () => cards.find((c) => c.id === activeCardId) ?? null,
    [cards, activeCardId],
  );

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

      <GlobalSettingsModal />
      <CardSettingsDrawer cards={cards} />
      <ImageLightbox />
      <ToastViewport />
    </>
  );
}
