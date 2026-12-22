/**
 * 移动端全局界面偏好与导航态 Store（useUIStore）。
 * 使用 kvStorage（MMKV）实现首帧同步读写，并与 ThemeProvider 的主题键保持同步。
 */

import { create } from 'zustand';
import type { ArchitectMode, CardRecord } from '@/api/types';
import { kvStorage } from '@/lib/storage';
import type { ThemeMode } from '@/theme';
import { transportManager } from '@/transport/TransportManager';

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
  | 'runtime'
  | 'appearance';
export type WorkspaceTab = 'state' | 'files';
export type CardSettingsTab = 'slots' | 'state' | 'trigger' | 'heartbeat' | 'dream';

export interface ArchitectEntryPreset {
  mode?: ArchitectMode;
  cardId?: string;
}

export interface LightboxImage {
  uri: string;
  title?: string;
  caption?: string;
  mediaId?: string;
}

const THEME_STORAGE_KEY = 'traveler:theme_mode';
const ACTIVE_CARD_STORAGE_KEY = 'traveler:ui:active_card_id';
const KEEPALIVE_STORAGE_KEY = 'traveler:ui:bg_keepalive';
const ONBOARDING_STORAGE_KEY = 'traveler:ui:onboarding_done';

function readStoredTheme(): ThemeMode {
  const saved = kvStorage.getString(THEME_STORAGE_KEY);
  if (saved === 'light' || saved === 'dark' || saved === 'system') {
    return saved;
  }
  return 'light';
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
  directorDebugMode: boolean;
  unreadCounts: Record<string, number>;
  backgroundKeepAliveEnabled: boolean;
  isDrawerOpen: boolean;
  hasCompletedOnboarding: boolean;
  pendingDeepLinkCardId: string | null;
  architectEntryPreset: ArchitectEntryPreset | null;
  lightbox: LightboxImage | null;

  /** 异步降级存储水合完成后从 kvStorage 重载全部 UI 持久化偏好 */
  hydrate: () => void;
  setTheme: (theme: ThemeMode) => void;
  setActiveCardId: (cardId: string | null) => void;
  selectCard: (cardId: string) => void;
  setActiveView: (view: ActiveView) => void;
  setDirectorDebugMode: (enabled: boolean) => void;
  toggleDirectorDebugMode: () => void;
  setBackgroundKeepAliveEnabled: (enabled: boolean) => void;
  setDrawerOpen: (open: boolean) => void;
  setHasCompletedOnboarding: (completed: boolean) => void;
  setPendingDeepLinkCardId: (cardId: string | null) => void;
  consumePendingDeepLinkCardId: () => string | null;
  setArchitectEntryPreset: (preset: ArchitectEntryPreset | null) => void;
  openLightbox: (image: LightboxImage) => void;
  closeLightbox: () => void;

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
  directorDebugMode: false,
  unreadCounts: {},
  backgroundKeepAliveEnabled: initialKeepAlive,
  isDrawerOpen: false,
  hasCompletedOnboarding: kvStorage.getBoolean(ONBOARDING_STORAGE_KEY) ?? false,
  pendingDeepLinkCardId: null,
  architectEntryPreset: null,
  lightbox: null,

  hydrate: () => {
    const theme = readStoredTheme();
    const activeCardId = kvStorage.getString(ACTIVE_CARD_STORAGE_KEY) ?? null;
    const backgroundKeepAliveEnabled =
      kvStorage.getBoolean(KEEPALIVE_STORAGE_KEY) ?? false;
    const hasCompletedOnboarding =
      kvStorage.getBoolean(ONBOARDING_STORAGE_KEY) ?? false;
    transportManager.setBackgroundKeepAliveEnabled(backgroundKeepAliveEnabled);
    set({
      theme,
      activeCardId,
      backgroundKeepAliveEnabled,
      hasCompletedOnboarding,
    });
  },

  setTheme: (theme) => {
    kvStorage.setString(THEME_STORAGE_KEY, theme);
    set({ theme });
  },

  setActiveCardId: (activeCardId) => {
    if (activeCardId) {
      kvStorage.setString(ACTIVE_CARD_STORAGE_KEY, activeCardId);
    } else {
      kvStorage.delete(ACTIVE_CARD_STORAGE_KEY);
    }
    set({ activeCardId });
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

  clearAllUnread: () => {
    set({ unreadCounts: {} });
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
      return { unreadCounts: next };
    });
  },
}));
