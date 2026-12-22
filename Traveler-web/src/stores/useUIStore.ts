import { create } from 'zustand';
import type { ArchitectMode, CardRecord } from '@/api/types';

export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';
export type ActiveView =
  | 'chat'
  | 'cardGallery'
  | 'media'
  | 'scheduler'
  | 'capabilities'
  | 'architect';
export type GlobalSettingsTab =
  | 'providers'
  | 'slots'
  | 'prompts'
  | 'runtime'
  | 'appearance';
export type WorkspaceDrawerTab = 'state' | 'files';
export type CardSettingsTab = 'slots' | 'state' | 'trigger' | 'heartbeat' | 'dream';

export interface ArchitectEntryPreset {
  mode?: ArchitectMode;
  cardId?: string;
}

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

/**
 * 提取角色卡面向前端界面的未读红点计数（优先取 ui_unread_proactive_count，向后兼容旧字段）。
 */
export function getCardUiUnreadCount(card: CardRecord): number {
  const count = card.ui_unread_proactive_count ?? card.unread_proactive_count ?? 0;
  return Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
}

export interface UIStoreState {
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  sidebarOpen: boolean;
  mobileSidebarOpen: boolean;
  workspaceDrawerOpen: boolean;
  /** 右侧工作区抽屉当前页签（状态只读页签或工作区文件树） */
  workspaceDrawerTab: WorkspaceDrawerTab;
  /** 右侧工作区文件编辑器是否存在未保存修改 */
  workspaceDirty: boolean;
  directorDebugMode: boolean;
  activeView: ActiveView;
  activeCardId: string | null;
  /** 进入构建师工作台时携带的一次性预设意图（如单卡设置点击改造直达） */
  architectEntryPreset: ArchitectEntryPreset | null;
  globalSettingsOpen: boolean;
  globalSettingsTab: GlobalSettingsTab;
  cardSettingsCardId: string | null;
  cardSettingsTab: CardSettingsTab;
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
  setWorkspaceDrawerTab: (tab: WorkspaceDrawerTab) => void;
  openWorkspaceDrawerTab: (tab: WorkspaceDrawerTab) => void;
  setWorkspaceDirty: (dirty: boolean) => void;

  setDirectorDebugMode: (enabled: boolean) => void;
  toggleDirectorDebugMode: () => void;

  setActiveView: (view: ActiveView) => void;
  setActiveCardId: (cardId: string | null) => void;
  selectCard: (cardId: string) => void;
  openArchitect: (preset?: ArchitectEntryPreset | null) => void;
  clearArchitectEntryPreset: () => void;

  openGlobalSettings: (tab?: GlobalSettingsTab) => void;
  closeGlobalSettings: () => void;

  openCardSettings: (cardId: string, tab?: CardSettingsTab) => void;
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
  workspaceDrawerTab: 'files',
  workspaceDirty: false,
  directorDebugMode: false,
  activeView: 'chat',
  activeCardId: readStoredActiveCardId(),
  architectEntryPreset: null,
  globalSettingsOpen: false,
  globalSettingsTab: 'providers',
  cardSettingsCardId: null,
  cardSettingsTab: 'slots',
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
    set((state) => ({
      workspaceDrawerOpen,
      workspaceDirty: workspaceDrawerOpen ? state.workspaceDirty : false,
    }));
  },

  toggleWorkspaceDrawer: () => {
    set((state) => {
      const nextOpen = !state.workspaceDrawerOpen;
      return {
        workspaceDrawerOpen: nextOpen,
        workspaceDirty: nextOpen ? state.workspaceDirty : false,
      };
    });
  },

  setWorkspaceDrawerTab: (workspaceDrawerTab) => {
    set({ workspaceDrawerTab });
  },

  openWorkspaceDrawerTab: (workspaceDrawerTab) => {
    set({
      workspaceDrawerOpen: true,
      workspaceDrawerTab,
    });
  },

  setWorkspaceDirty: (workspaceDirty) => {
    set((state) => (state.workspaceDirty === workspaceDirty ? state : { workspaceDirty }));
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
    set((state) => ({
      activeView: 'chat',
      activeCardId: cardId,
      mobileSidebarOpen: false,
      unreadCounts: {
        ...state.unreadCounts,
        [cardId]: 0,
      },
    }));
  },

  openArchitect: (preset = null) => {
    set({
      activeView: 'architect',
      mobileSidebarOpen: false,
      architectEntryPreset: preset ?? null,
    });
  },

  clearArchitectEntryPreset: () => {
    set((state) =>
      state.architectEntryPreset === null
        ? state
        : { architectEntryPreset: null },
    );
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

  openCardSettings: (cardId, tab) => {
    set({
      cardSettingsCardId: cardId,
      cardSettingsTab: tab ?? 'slots',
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
      const pageVisible =
        typeof document === 'undefined' || document.visibilityState === 'visible';
      for (const card of cards) {
        const serverUnread = getCardUiUnreadCount(card);
        const hasLocalRecord = card.id in state.unreadCounts;
        const localCount = state.unreadCounts[card.id] ?? 0;
        const isCurrentlyViewing =
          state.activeView === 'chat' && state.activeCardId === card.id;

        if (card.ui_unread_proactive_count !== undefined) {
          // 后端已提供独立 UI 未读计数时，优先以服务端权威值为准；
          // 若当前卡片正在前台查看且已被乐观清零，保持 0 防止在途请求返回前红点闪烁
          next[card.id] =
            isCurrentlyViewing && pageVisible && hasLocalRecord && localCount === 0
              ? 0
              : serverUnread;
        } else {
          // 兼容旧版后端回退逻辑
          next[card.id] = isCurrentlyViewing
            ? hasLocalRecord && localCount === 0
              ? 0
              : serverUnread
            : Math.max(serverUnread, localCount);
        }
      }
      return { unreadCounts: next };
    });
  },
}));
