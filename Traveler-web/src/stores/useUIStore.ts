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
  | 'presets'
  | 'prompts'
  | 'runtime'
  | 'usage'
  | 'backup'
  | 'appearance';
export type WorkspaceDrawerTab = 'state' | 'files' | 'git';
export type CardSettingsTab = 'slots' | 'state' | 'trigger' | 'heartbeat' | 'dream';

export interface ArchitectEntryPreset {
  mode?: ArchitectMode;
  cardId?: string;
  /** 从酒馆角色卡画廊一键送入构建师的预选文件 */
  importFile?: File | null;
}

export interface CardDraft {
  text: string;
  forceDirector: boolean;
  directorHint?: string;
}

export type SidebarSortMode = 'smart' | 'default' | 'name';

export interface LightboxImage {
  src: string;
  alt?: string;
  caption?: string;
  /** 若为受鉴权媒体资源，提供 mediaId 用于下载原始图片 */
  mediaId?: string;
  filename?: string;
  /** 关联角色卡 ID（用于在灯箱内直达该角色对话） */
  cardId?: string;
  /** 关联 AI 生图 Prompt（用于灯箱内一键复制） */
  prompt?: string;
}

export interface LightboxState {
  items: LightboxImage[];
  currentIndex: number;
}

export type OpenLightboxInput =
  | LightboxImage
  | {
      items: LightboxImage[];
      initialIndex?: number;
    };

const THEME_STORAGE_KEY = 'traveler.ui.theme';
const SIDEBAR_STORAGE_KEY = 'traveler.ui.sidebarOpen';
const ACTIVE_CARD_STORAGE_KEY = 'traveler.ui.activeCardId';
const WORKSPACE_WIDTH_STORAGE_KEY = 'traveler.ui.workspaceDrawerWidth';
const STATE_BAR_COLLAPSED_STORAGE_KEY = 'traveler.ui.stateBarCollapsed';
const SIDEBAR_SORT_STORAGE_KEY = 'traveler.ui.sidebarSortMode';
const DRAFTS_SESSION_STORAGE_KEY = 'traveler.ui.cardDrafts';

export const WORKSPACE_DRAWER_MIN_WIDTH = 340;
export const WORKSPACE_DRAWER_MAX_WIDTH = 680;
export const WORKSPACE_DRAWER_DEFAULT_WIDTH = 420;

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

function clampWorkspaceWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return WORKSPACE_DRAWER_DEFAULT_WIDTH;
  }
  return Math.round(
    Math.min(
      WORKSPACE_DRAWER_MAX_WIDTH,
      Math.max(WORKSPACE_DRAWER_MIN_WIDTH, width),
    ),
  );
}

function readStoredWorkspaceWidth(): number {
  try {
    const raw = window.localStorage.getItem(WORKSPACE_WIDTH_STORAGE_KEY);
    if (raw) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed)) {
        return clampWorkspaceWidth(parsed);
      }
    }
  } catch {
    // 忽略存储异常
  }
  return WORKSPACE_DRAWER_DEFAULT_WIDTH;
}

function readStoredStateBarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(STATE_BAR_COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function readStoredSidebarSortMode(): SidebarSortMode {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_SORT_STORAGE_KEY);
    if (raw === 'smart' || raw === 'default' || raw === 'name') {
      return raw;
    }
  } catch {
    // 忽略存储异常
  }
  return 'smart';
}

function readStoredDrafts(): Record<string, CardDraft> {
  try {
    const raw = window.sessionStorage.getItem(DRAFTS_SESSION_STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') {
      return {};
    }
    const result: Record<string, CardDraft> = {};
    for (const [cardId, value] of Object.entries(parsed)) {
      if (value && typeof value === 'object') {
        const rec = value as Record<string, unknown>;
        const text = typeof rec.text === 'string' ? rec.text : '';
        const forceDirector = Boolean(rec.forceDirector);
        const directorHint =
          typeof rec.directorHint === 'string' ? rec.directorHint : '';
        if (text.trim() || forceDirector || directorHint.trim()) {
          result[cardId] = {
            text,
            forceDirector,
            ...(directorHint ? { directorHint } : {}),
          };
        }
      }
    }
    return result;
  } catch {
    return {};
  }
}

function persistDrafts(drafts: Record<string, CardDraft>): void {
  try {
    window.sessionStorage.setItem(
      DRAFTS_SESSION_STORAGE_KEY,
      JSON.stringify(drafts),
    );
  } catch {
    // 忽略存储异常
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

/**
 * 浅比较两份未读计数映射是否键值完全一致，避免无实质变化时产生新对象触发冗余重渲染。
 */
function areUnreadCountMapsEqual(
  prev: Record<string, number>,
  next: Record<string, number>,
): boolean {
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) {
    return false;
  }
  for (const key of nextKeys) {
    if (!(key in prev) || prev[key] !== next[key]) {
      return false;
    }
  }
  return true;
}

export interface UIStoreState {
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  sidebarOpen: boolean;
  mobileSidebarOpen: boolean;
  sidebarSortMode: SidebarSortMode;
  workspaceDrawerOpen: boolean;
  /** 桌面端右侧工作区抽屉宽度（px，可拖拽调整） */
  workspaceDrawerWidth: number;
  /** 右侧工作区抽屉当前页签（状态只读页签或工作区文件树） */
  workspaceDrawerTab: WorkspaceDrawerTab;
  /** 右侧工作区文件编辑器是否存在未保存修改 */
  workspaceDirty: boolean;
  /** 顶部结构化状态条折叠偏好 */
  stateBarCollapsed: boolean;
  directorDebugMode: boolean;
  activeView: ActiveView;
  activeCardId: string | null;
  /** 进入构建师工作台时携带的一次性预设意图（如单卡设置点击改造直达、画廊原卡一键导入） */
  architectEntryPreset: ArchitectEntryPreset | null;
  globalSettingsOpen: boolean;
  globalSettingsTab: GlobalSettingsTab;
  cardSettingsCardId: string | null;
  cardSettingsTab: CardSettingsTab;
  commandPaletteOpen: boolean;
  /** 多图灯箱状态（向后兼容单图打开） */
  lightbox: LightboxState | null;
  unreadCounts: Record<string, number>;
  /** 按 cardId 持久化隔离的输入草稿与单轮推进剧情开关 */
  draftsByCard: Record<string, CardDraft>;

  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  syncSystemTheme: () => void;

  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setMobileSidebarOpen: (open: boolean) => void;
  setSidebarSortMode: (mode: SidebarSortMode) => void;

  setWorkspaceDrawerOpen: (open: boolean) => void;
  toggleWorkspaceDrawer: () => void;
  setWorkspaceDrawerWidth: (width: number) => void;
  setWorkspaceDrawerTab: (tab: WorkspaceDrawerTab) => void;
  openWorkspaceDrawerTab: (tab: WorkspaceDrawerTab) => void;
  setWorkspaceDirty: (dirty: boolean) => void;

  setStateBarCollapsed: (collapsed: boolean) => void;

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

  setCommandPaletteOpen: (open: boolean) => void;
  toggleCommandPalette: () => void;

  openLightbox: (input: OpenLightboxInput) => void;
  setLightboxIndex: (index: number) => void;
  stepLightbox: (delta: number) => void;
  closeLightbox: () => void;

  setCardDraft: (cardId: string, patch: Partial<CardDraft>) => void;
  clearCardDraft: (cardId: string) => void;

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
  sidebarSortMode: readStoredSidebarSortMode(),
  workspaceDrawerOpen: false,
  workspaceDrawerWidth: readStoredWorkspaceWidth(),
  workspaceDrawerTab: 'files',
  workspaceDirty: false,
  stateBarCollapsed: readStoredStateBarCollapsed(),
  directorDebugMode: false,
  activeView: 'chat',
  activeCardId: readStoredActiveCardId(),
  architectEntryPreset: null,
  globalSettingsOpen: false,
  globalSettingsTab: 'providers',
  cardSettingsCardId: null,
  cardSettingsTab: 'slots',
  commandPaletteOpen: false,
  lightbox: null,
  unreadCounts: {},
  draftsByCard: readStoredDrafts(),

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

  setSidebarSortMode: (sidebarSortMode) => {
    try {
      window.localStorage.setItem(SIDEBAR_SORT_STORAGE_KEY, sidebarSortMode);
    } catch {
      // 忽略存储异常
    }
    set({ sidebarSortMode });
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

  setWorkspaceDrawerWidth: (width) => {
    const clamped = clampWorkspaceWidth(width);
    try {
      window.localStorage.setItem(WORKSPACE_WIDTH_STORAGE_KEY, String(clamped));
    } catch {
      // 忽略存储异常
    }
    set((state) =>
      state.workspaceDrawerWidth === clamped
        ? state
        : { workspaceDrawerWidth: clamped },
    );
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

  setStateBarCollapsed: (stateBarCollapsed) => {
    try {
      window.localStorage.setItem(
        STATE_BAR_COLLAPSED_STORAGE_KEY,
        String(stateBarCollapsed),
      );
    } catch {
      // 忽略存储异常
    }
    set({ stateBarCollapsed });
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

  setCommandPaletteOpen: (commandPaletteOpen) => {
    set({ commandPaletteOpen });
  },

  toggleCommandPalette: () => {
    set((state) => ({ commandPaletteOpen: !state.commandPaletteOpen }));
  },

  openLightbox: (input) => {
    if ('items' in input) {
      if (input.items.length === 0) {
        return;
      }
      const rawIdx = input.initialIndex ?? 0;
      const clampedIdx = Math.max(0, Math.min(input.items.length - 1, rawIdx));
      set({
        lightbox: {
          items: input.items,
          currentIndex: clampedIdx,
        },
      });
      return;
    }
    set({
      lightbox: {
        items: [input],
        currentIndex: 0,
      },
    });
  },

  setLightboxIndex: (index) => {
    set((state) => {
      if (!state.lightbox || state.lightbox.items.length === 0) {
        return state;
      }
      const nextIndex = Math.max(
        0,
        Math.min(state.lightbox.items.length - 1, index),
      );
      if (nextIndex === state.lightbox.currentIndex) {
        return state;
      }
      return {
        lightbox: {
          ...state.lightbox,
          currentIndex: nextIndex,
        },
      };
    });
  },

  stepLightbox: (delta) => {
    set((state) => {
      if (!state.lightbox || state.lightbox.items.length <= 1) {
        return state;
      }
      const len = state.lightbox.items.length;
      const nextIndex = (state.lightbox.currentIndex + delta + len) % len;
      return {
        lightbox: {
          ...state.lightbox,
          currentIndex: nextIndex,
        },
      };
    });
  },

  closeLightbox: () => {
    set({ lightbox: null });
  },

  setCardDraft: (cardId, patch) => {
    if (!cardId) {
      return;
    }
    set((state) => {
      const prev = state.draftsByCard[cardId] ?? {
        text: '',
        forceDirector: false,
        directorHint: '',
      };
      const nextHint =
        patch.directorHint !== undefined
          ? patch.directorHint
          : (prev.directorHint ?? '');
      const nextDraft: CardDraft = {
        text: patch.text !== undefined ? patch.text : prev.text,
        forceDirector:
          patch.forceDirector !== undefined
            ? patch.forceDirector
            : prev.forceDirector,
        ...(nextHint ? { directorHint: nextHint } : {}),
      };
      const isEmpty =
        !nextDraft.text.trim() &&
        !nextDraft.forceDirector &&
        !nextHint.trim();
      const nextMap = { ...state.draftsByCard };
      if (isEmpty) {
        if (!(cardId in nextMap)) {
          return state;
        }
        delete nextMap[cardId];
      } else {
        if (
          prev.text === nextDraft.text &&
          prev.forceDirector === nextDraft.forceDirector &&
          (prev.directorHint ?? '') === (nextDraft.directorHint ?? '') &&
          cardId in nextMap
        ) {
          return state;
        }
        nextMap[cardId] = nextDraft;
      }
      persistDrafts(nextMap);
      return { draftsByCard: nextMap };
    });
  },

  clearCardDraft: (cardId) => {
    if (!cardId) {
      return;
    }
    set((state) => {
      if (!(cardId in state.draftsByCard)) {
        return state;
      }
      const nextMap = { ...state.draftsByCard };
      delete nextMap[cardId];
      persistDrafts(nextMap);
      return { draftsByCard: nextMap };
    });
  },

  setUnreadCount: (cardId, count) => {
    const normalized = Math.max(0, Math.floor(count));
    set((state) => {
      if (cardId in state.unreadCounts && state.unreadCounts[cardId] === normalized) {
        return state;
      }
      return {
        unreadCounts: {
          ...state.unreadCounts,
          [cardId]: normalized,
        },
      };
    });
  },

  incrementUnread: (cardId, delta = 1) => {
    set((state) => {
      const nextCount = Math.max(0, (state.unreadCounts[cardId] ?? 0) + delta);
      if (cardId in state.unreadCounts && state.unreadCounts[cardId] === nextCount) {
        return state;
      }
      return {
        unreadCounts: {
          ...state.unreadCounts,
          [cardId]: nextCount,
        },
      };
    });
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
      if (areUnreadCountMapsEqual(state.unreadCounts, next)) {
        return state;
      }
      return { unreadCounts: next };
    });
  },
}));
