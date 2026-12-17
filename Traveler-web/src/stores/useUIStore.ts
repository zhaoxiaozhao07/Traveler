import { create } from 'zustand';
import type { CardRecord } from '@/api/types';

export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';
export type ActiveView = 'chat' | 'media' | 'scheduler' | 'capabilities';
export type GlobalSettingsTab = 'providers' | 'slots' | 'runtime' | 'appearance';

export interface LightboxImage {
  src: string;
  alt?: string;
  caption?: string;
  /** 若为受鉴权媒体资源，提供 mediaId 用于下载原始图片 */
  mediaId?: string;
  filename?: string;
}

const THEME_STORAGE_KEY = 'traveler.ui.theme';
const SIDEBAR_STORAGE_KEY = 'traveler.ui.sidebarOpen';
const ACTIVE_CARD_STORAGE_KEY = 'traveler.ui.activeCardId';

function readStoredTheme(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') {
      return raw;
    }
  } catch {
    // 忽略存储异常
  }
  return 'light';
}

function readStoredSidebarOpen(): boolean {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (raw === 'false') {
      return false;
    }
  } catch {
    // 忽略存储异常
  }
  return true;
}

function readStoredActiveCardId(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_CARD_STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

export function resolveThemeMode(mode: ThemeMode): ResolvedTheme {
  if (mode === 'dark') {
    return 'dark';
  }
  if (mode === 'light') {
    return 'light';
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
  ) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  }
  return 'light';
}

/**
 * 将当前解析后的主题应用至 document.documentElement(.dark) 与移动端 theme-color。
 */
export function applyThemeToDom(mode: ThemeMode): ResolvedTheme {
  const resolved = resolveThemeMode(mode);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    if (resolved === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute(
        'content',
        resolved === 'dark' ? '#131314' : '#FFFFFF',
      );
    }
  }
  return resolved;
}

export interface UIStoreState {
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  sidebarOpen: boolean;
  mobileSidebarOpen: boolean;
  workspaceDrawerOpen: boolean;
  directorDebugMode: boolean;
  activeView: ActiveView;
  activeCardId: string | null;
  globalSettingsOpen: boolean;
  globalSettingsTab: GlobalSettingsTab;
  cardSettingsCardId: string | null;
  lightbox: LightboxImage | null;
  unreadCounts: Record<string, number>;

  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  syncSystemTheme: () => void;

  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setMobileSidebarOpen: (open: boolean) => void;

  setWorkspaceDrawerOpen: (open: boolean) => void;
  toggleWorkspaceDrawer: () => void;

  setDirectorDebugMode: (enabled: boolean) => void;
  toggleDirectorDebugMode: () => void;

  setActiveView: (view: ActiveView) => void;
  setActiveCardId: (cardId: string | null) => void;
  selectCard: (cardId: string) => void;

  openGlobalSettings: (tab?: GlobalSettingsTab) => void;
  closeGlobalSettings: () => void;

  openCardSettings: (cardId: string) => void;
  closeCardSettings: () => void;

  openLightbox: (image: LightboxImage) => void;
  closeLightbox: () => void;

  setUnreadCount: (cardId: string, count: number) => void;
  incrementUnread: (cardId: string, delta?: number) => void;
  clearUnread: (cardId: string) => void;
  syncUnreadFromCards: (cards: CardRecord[]) => void;
}

const initialTheme = readStoredTheme();
const initialResolvedTheme = applyThemeToDom(initialTheme);

export const useUIStore = create<UIStoreState>((set, get) => ({
  theme: initialTheme,
  resolvedTheme: initialResolvedTheme,
  sidebarOpen: readStoredSidebarOpen(),
  mobileSidebarOpen: false,
  workspaceDrawerOpen: false,
  directorDebugMode: false,
  activeView: 'chat',
  activeCardId: readStoredActiveCardId(),
  globalSettingsOpen: false,
  globalSettingsTab: 'providers',
  cardSettingsCardId: null,
  lightbox: null,
  unreadCounts: {},

  setTheme: (theme) => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // 忽略存储异常
    }
    const resolvedTheme = applyThemeToDom(theme);
    set({ theme, resolvedTheme });
  },

  toggleTheme: () => {
    const next: ThemeMode = get().resolvedTheme === 'dark' ? 'light' : 'dark';
    get().setTheme(next);
  },

  syncSystemTheme: () => {
    const current = get().theme;
    if (current === 'system') {
      const resolvedTheme = applyThemeToDom('system');
      set({ resolvedTheme });
    }
  },

  setSidebarOpen: (sidebarOpen) => {
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(sidebarOpen));
    } catch {
      // 忽略存储异常
    }
    set({ sidebarOpen });
  },

  toggleSidebar: () => {
    get().setSidebarOpen(!get().sidebarOpen);
  },

  setMobileSidebarOpen: (mobileSidebarOpen) => {
    set({ mobileSidebarOpen });
  },

  setWorkspaceDrawerOpen: (workspaceDrawerOpen) => {
    set({ workspaceDrawerOpen });
  },

  toggleWorkspaceDrawer: () => {
    set((state) => ({ workspaceDrawerOpen: !state.workspaceDrawerOpen }));
  },

  setDirectorDebugMode: (directorDebugMode) => {
    set({ directorDebugMode });
  },

  toggleDirectorDebugMode: () => {
    set((state) => ({ directorDebugMode: !state.directorDebugMode }));
  },

  setActiveView: (activeView) => {
    set({
      activeView,
      mobileSidebarOpen: false,
    });
  },

  setActiveCardId: (activeCardId) => {
    try {
      if (activeCardId) {
        window.localStorage.setItem(ACTIVE_CARD_STORAGE_KEY, activeCardId);
      } else {
        window.localStorage.removeItem(ACTIVE_CARD_STORAGE_KEY);
      }
    } catch {
      // 忽略存储异常
    }
    set({ activeCardId });
  },

  selectCard: (cardId) => {
    try {
      window.localStorage.setItem(ACTIVE_CARD_STORAGE_KEY, cardId);
    } catch {
      // 忽略存储异常
    }
    set((state) => {
      const nextUnread = { ...state.unreadCounts };
      if (cardId in nextUnread) {
        nextUnread[cardId] = 0;
      }
      return {
        activeView: 'chat',
        activeCardId: cardId,
        mobileSidebarOpen: false,
        unreadCounts: nextUnread,
      };
    });
  },

  openGlobalSettings: (tab) => {
    set((state) => ({
      globalSettingsOpen: true,
      globalSettingsTab: tab ?? state.globalSettingsTab,
      mobileSidebarOpen: false,
    }));
  },

  closeGlobalSettings: () => {
    set({ globalSettingsOpen: false });
  },

  openCardSettings: (cardId) => {
    set({
      cardSettingsCardId: cardId,
      mobileSidebarOpen: false,
    });
  },

  closeCardSettings: () => {
    set({ cardSettingsCardId: null });
  },

  openLightbox: (lightbox) => {
    set({ lightbox });
  },

  closeLightbox: () => {
    set({ lightbox: null });
  },

  setUnreadCount: (cardId, count) => {
    const normalized = Math.max(0, Math.floor(count));
    set((state) => ({
      unreadCounts: {
        ...state.unreadCounts,
        [cardId]: normalized,
      },
    }));
  },

  incrementUnread: (cardId, delta = 1) => {
    set((state) => ({
      unreadCounts: {
        ...state.unreadCounts,
        [cardId]: Math.max(0, (state.unreadCounts[cardId] ?? 0) + delta),
      },
    }));
  },

  clearUnread: (cardId) => {
    set((state) => {
      if (!state.unreadCounts[cardId]) {
        return state;
      }
      return {
        unreadCounts: {
          ...state.unreadCounts,
          [cardId]: 0,
        },
      };
    });
  },

  syncUnreadFromCards: (cards) => {
    set((state) => {
      const next: Record<string, number> = {};
      for (const card of cards) {
        const localCount = state.unreadCounts[card.id] ?? 0;
        const isCurrentlyViewing =
          state.activeView === 'chat' && state.activeCardId === card.id;
        // 当前正在查看且服务端清零时以服务端为准，其余取二者较大值防丢红点
        next[card.id] = isCurrentlyViewing
          ? card.unread_proactive_count
          : Math.max(card.unread_proactive_count, localCount);
      }
      return { unreadCounts: next };
    });
  },
}));
