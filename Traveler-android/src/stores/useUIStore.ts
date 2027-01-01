/**
 * 移动端全局界面偏好与导航态 Store（useUIStore）。
 * 使用 kvStorage（MMKV）实现首帧同步读写，并与 ThemeProvider 的主题键保持同步。
 */

import { create } from 'zustand';
import type { ArchitectMode, CardRecord } from '@/api/types';
import { kvStorage } from '@/lib/storage';
import type { ThemeMode } from '@/theme';
import { transportManager } from '@/transport/TransportManager';

export interface ArchitectPresetImportFile {
  fileUri: string;
  fileName: string;
  mimeType: string;
  sizeBytes?: number;
}

export type ActiveView =
  | 'chat'
  | 'cardGallery'
  | 'media'
  | 'scheduler'
  | 'capabilities'
  | 'architect'
  | 'settings';

export type GlobalSettingsTab =
  | 'providers'
  | 'slots'
  | 'prompts'
  | 'presets'
  | 'runtime'
  | 'usage'
  | 'backup'
  | 'appearance';
export type WorkspaceTab = 'state' | 'files' | 'git';
export type CardSettingsTab = 'slots' | 'state' | 'trigger' | 'heartbeat' | 'dream';
export type SidebarSortMode = 'smart' | 'default' | 'name';

export interface CardDraft {
  text: string;
  forceDirector: boolean;
  directorHint?: string;
}

export interface ArchitectEntryPreset {
  mode?: ArchitectMode;
  cardId?: string;
  /** 从酒馆角色卡画廊一键送入构建师的本地原卡文件 */
  importFile?: ArchitectPresetImportFile | null;
}

export interface LightboxImage {
  uri: string;
  title?: string;
  caption?: string;
  mediaId?: string;
  /** 关联角色卡 ID（用于灯箱内直达该角色对话） */
  cardId?: string;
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

const THEME_STORAGE_KEY = 'traveler:theme_mode';
const ACTIVE_CARD_STORAGE_KEY = 'traveler:ui:active_card_id';
const KEEPALIVE_STORAGE_KEY = 'traveler:ui:bg_keepalive';
const ONBOARDING_STORAGE_KEY = 'traveler:ui:onboarding_done';
const SIDEBAR_SORT_STORAGE_KEY = 'traveler:ui:sidebar_sort_mode';
const DRAFTS_STORAGE_KEY = 'traveler:ui:card_drafts';

function readStoredTheme(): ThemeMode {
  const saved = kvStorage.getString(THEME_STORAGE_KEY);
  if (saved === 'light' || saved === 'dark' || saved === 'system') {
    return saved;
  }
  return 'light';
}

function readStoredSidebarSortMode(): SidebarSortMode {
  const saved = kvStorage.getString(SIDEBAR_SORT_STORAGE_KEY);
  if (saved === 'smart' || saved === 'default' || saved === 'name') {
    return saved;
  }
  return 'smart';
}

function readStoredDrafts(): Record<string, CardDraft> {
  const raw = kvStorage.getString(DRAFTS_STORAGE_KEY);
  if (!raw) {
    return {};
  }
  try {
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
    kvStorage.setString(DRAFTS_STORAGE_KEY, JSON.stringify(drafts));
  } catch {
    // 忽略存储异常
  }
}

/** 比较两份未读计数映射是否完全等价，避免无变化时产出新对象引用引发订阅者重复渲染 */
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
    if (prev[key] !== next[key]) {
      return false;
    }
  }
  return true;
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
  activeCardId: string | null;
  activeView: ActiveView;
  sidebarSortMode: SidebarSortMode;
  directorDebugMode: boolean;
  unreadCounts: Record<string, number>;
  draftsByCard: Record<string, CardDraft>;
  backgroundKeepAliveEnabled: boolean;
  isDrawerOpen: boolean;
  hasCompletedOnboarding: boolean;
  pendingDeepLinkCardId: string | null;
  architectEntryPreset: ArchitectEntryPreset | null;
  lightbox: LightboxState | null;

  /** 异步降级存储水合完成后从 kvStorage 重载全部 UI 持久化偏好 */
  hydrate: () => void;
  setTheme: (theme: ThemeMode) => void;
  setActiveCardId: (cardId: string | null) => void;
  selectCard: (cardId: string) => void;
  setActiveView: (view: ActiveView) => void;
  setSidebarSortMode: (mode: SidebarSortMode) => void;
  setDirectorDebugMode: (enabled: boolean) => void;
  toggleDirectorDebugMode: () => void;
  setBackgroundKeepAliveEnabled: (enabled: boolean) => void;
  setDrawerOpen: (open: boolean) => void;
  setHasCompletedOnboarding: (completed: boolean) => void;
  setPendingDeepLinkCardId: (cardId: string | null) => void;
  consumePendingDeepLinkCardId: () => string | null;
  setArchitectEntryPreset: (preset: ArchitectEntryPreset | null) => void;
  openLightbox: (input: OpenLightboxInput) => void;
  stepLightbox: (delta: number) => void;
  closeLightbox: () => void;

  setCardDraft: (cardId: string, patch: Partial<CardDraft>) => void;
  clearCardDraft: (cardId: string) => void;

  setUnreadCount: (cardId: string, count: number) => void;
  incrementUnread: (cardId: string, delta?: number) => void;
  clearUnread: (cardId: string) => void;
  clearAllUnread: () => void;
  syncUnreadFromCards: (cards: CardRecord[], options?: { isAppForeground?: boolean }) => void;
}

const initialKeepAlive = kvStorage.getBoolean(KEEPALIVE_STORAGE_KEY) ?? false;
transportManager.setBackgroundKeepAliveEnabled(initialKeepAlive);

export const useUIStore = create<UIStoreState>((set, get) => ({
  theme: readStoredTheme(),
  activeCardId: kvStorage.getString(ACTIVE_CARD_STORAGE_KEY) ?? null,
  activeView: 'chat',
  sidebarSortMode: readStoredSidebarSortMode(),
  directorDebugMode: false,
  unreadCounts: {},
  draftsByCard: readStoredDrafts(),
  backgroundKeepAliveEnabled: initialKeepAlive,
  isDrawerOpen: false,
  hasCompletedOnboarding: kvStorage.getBoolean(ONBOARDING_STORAGE_KEY) ?? false,
  pendingDeepLinkCardId: null,
  architectEntryPreset: null,
  lightbox: null,

  hydrate: () => {
    const theme = readStoredTheme();
    const activeCardId = kvStorage.getString(ACTIVE_CARD_STORAGE_KEY) ?? null;
    const sidebarSortMode = readStoredSidebarSortMode();
    const draftsByCard = readStoredDrafts();
    const backgroundKeepAliveEnabled =
      kvStorage.getBoolean(KEEPALIVE_STORAGE_KEY) ?? false;
    const hasCompletedOnboarding =
      kvStorage.getBoolean(ONBOARDING_STORAGE_KEY) ?? false;
    transportManager.setBackgroundKeepAliveEnabled(backgroundKeepAliveEnabled);
    set({
      theme,
      activeCardId,
      sidebarSortMode,
      draftsByCard,
      backgroundKeepAliveEnabled,
      hasCompletedOnboarding,
    });
  },

  setTheme: (theme) => {
    kvStorage.setString(THEME_STORAGE_KEY, theme);
    set((state) => (state.theme === theme ? state : { theme }));
  },

  setActiveCardId: (activeCardId) => {
    if (activeCardId) {
      kvStorage.setString(ACTIVE_CARD_STORAGE_KEY, activeCardId);
    } else {
      kvStorage.delete(ACTIVE_CARD_STORAGE_KEY);
    }
    set((state) =>
      state.activeCardId === activeCardId ? state : { activeCardId },
    );
  },

  selectCard: (cardId) => {
    kvStorage.setString(ACTIVE_CARD_STORAGE_KEY, cardId);
    set((state) => ({
      activeView: 'chat',
      activeCardId: cardId,
      isDrawerOpen: false,
      unreadCounts: {
        ...state.unreadCounts,
        [cardId]: 0,
      },
    }));
  },

  setActiveView: (activeView) => {
    set({ activeView, isDrawerOpen: false });
  },

  setSidebarSortMode: (sidebarSortMode) => {
    kvStorage.setString(SIDEBAR_SORT_STORAGE_KEY, sidebarSortMode);
    set({ sidebarSortMode });
  },

  setDirectorDebugMode: (directorDebugMode) => {
    set({ directorDebugMode });
  },

  toggleDirectorDebugMode: () => {
    set((state) => ({ directorDebugMode: !state.directorDebugMode }));
  },

  setBackgroundKeepAliveEnabled: (enabled) => {
    const normalized = Boolean(enabled);
    kvStorage.setBoolean(KEEPALIVE_STORAGE_KEY, normalized);
    transportManager.setBackgroundKeepAliveEnabled(normalized);
    set({ backgroundKeepAliveEnabled: normalized });
  },

  setDrawerOpen: (isDrawerOpen) => {
    set({ isDrawerOpen });
  },

  setHasCompletedOnboarding: (completed) => {
    kvStorage.setBoolean(ONBOARDING_STORAGE_KEY, Boolean(completed));
    set({ hasCompletedOnboarding: Boolean(completed) });
  },

  setPendingDeepLinkCardId: (cardId) => {
    set({ pendingDeepLinkCardId: cardId });
  },

  consumePendingDeepLinkCardId: () => {
    const current = get().pendingDeepLinkCardId;
    if (current !== null) {
      set({ pendingDeepLinkCardId: null });
    }
    return current;
  },

  setArchitectEntryPreset: (architectEntryPreset) => {
    set({ architectEntryPreset });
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
      if (state.unreadCounts[cardId] === normalized) {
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
      if (state.unreadCounts[cardId] === nextCount) {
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

  clearAllUnread: () => {
    set((state) =>
      Object.keys(state.unreadCounts).length === 0
        ? state
        : { unreadCounts: {} },
    );
  },

  syncUnreadFromCards: (cards, options) => {
    const isForeground = options?.isAppForeground ?? !transportManager.isBackground();
    set((state) => {
      const next: Record<string, number> = {};
      for (const card of cards) {
        const serverUnread = getCardUiUnreadCount(card);
        const hasLocalRecord = card.id in state.unreadCounts;
        const localCount = state.unreadCounts[card.id] ?? 0;
        const isCurrentlyViewing =
          state.activeView === 'chat' && state.activeCardId === card.id;

        if (card.ui_unread_proactive_count !== undefined) {
          next[card.id] =
            isCurrentlyViewing && isForeground && hasLocalRecord && localCount === 0
              ? 0
              : serverUnread;
        } else {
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
