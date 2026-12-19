/**
 * 状态变动胶囊高亮与变动角标计时队列 Store（useStateHighlightStore）。
 * 对齐 Traveler-web 与移动端开发手册 4.3 节（默认 1.4s 定时衰减）。
 */

import { create } from 'zustand';
import type { StatePatchRecord } from '@/api/types';

/** 移动端状态胶囊微光高亮与变动角标持续时长（1.4 秒） */
export const STATE_HIGHLIGHT_DURATION_MS = 1400;

export interface StateFieldHighlightItem {
  patch: StatePatchRecord;
  updatedAt: number;
  expiresAt: number;
}

export interface CardStateHighlightRecord {
  cardId: string;
  turnId: string | null;
  turnIndex: number | null;
  patches: StatePatchRecord[];
  byKey: Record<string, StateFieldHighlightItem>;
  hasHiddenChanges: boolean;
  updatedAt: number;
  expiresAt: number;
}

export interface StateHighlightStoreState {
  byCard: Record<string, CardStateHighlightRecord>;

  /** 记录某张角色卡收到的 state_updated 变动并启动 1.4s 自动衰减计时器 */
  recordStateUpdate: (
    cardId: string,
    payload: {
      turnId?: string | null;
      turnIndex?: number | null;
      patches: StatePatchRecord[];
      hasHiddenChanges?: boolean;
      durationMs?: number;
    },
  ) => void;

  /** 立即清理某张角色卡的高亮状态 */
  clearCardHighlights: (cardId: string) => void;

  /** 清空全部卡片的高亮队列（用于切换主机） */
  clearAllHighlights: () => void;
}

const clearTimersByCard = new Map<string, ReturnType<typeof setTimeout>>();

function cancelCardClearTimer(cardId: string): void {
  const existing = clearTimersByCard.get(cardId);
  if (existing !== undefined) {
    clearTimeout(existing);
    clearTimersByCard.delete(cardId);
  }
}

export const useStateHighlightStore = create<StateHighlightStoreState>(
  (set, get) => ({
    byCard: {},

    recordStateUpdate: (cardId, payload) => {
      if (!cardId) {
        return;
      }
      const patches = Array.isArray(payload.patches) ? payload.patches : [];
      const hasHiddenChanges = Boolean(payload.hasHiddenChanges);
      if (patches.length === 0 && !hasHiddenChanges) {
        return;
      }

      const durationMs =
        typeof payload.durationMs === 'number' && payload.durationMs > 0
          ? payload.durationMs
          : STATE_HIGHLIGHT_DURATION_MS;
      const now = Date.now();
      const expiresAt = now + durationMs;
      const byKey: Record<string, StateFieldHighlightItem> = {};

      for (const patch of patches) {
        if (patch && typeof patch.key === 'string' && patch.key) {
          byKey[patch.key] = {
            patch,
            updatedAt: now,
            expiresAt,
          };
        }
      }

      cancelCardClearTimer(cardId);

      set((state) => ({
        byCard: {
          ...state.byCard,
          [cardId]: {
            cardId,
            turnId: payload.turnId ?? null,
            turnIndex: payload.turnIndex ?? null,
            patches,
            byKey,
            hasHiddenChanges,
            updatedAt: now,
            expiresAt,
          },
        },
      }));

      const timer = setTimeout(() => {
        clearTimersByCard.delete(cardId);
        const current = get().byCard[cardId];
        if (!current || current.expiresAt > Date.now() + 20) {
          return;
        }
        set((state) => {
          if (!(cardId in state.byCard)) {
            return state;
          }
          const next = { ...state.byCard };
          delete next[cardId];
          return { byCard: next };
        });
      }, durationMs);

      clearTimersByCard.set(cardId, timer);
    },

    clearCardHighlights: (cardId) => {
      if (!cardId) {
        return;
      }
      cancelCardClearTimer(cardId);
      set((state) => {
        if (!(cardId in state.byCard)) {
          return state;
        }
        const next = { ...state.byCard };
        delete next[cardId];
        return { byCard: next };
      });
    },

    clearAllHighlights: () => {
      for (const timer of clearTimersByCard.values()) {
        clearTimeout(timer);
      }
      clearTimersByCard.clear();
      set({ byCard: {} });
    },
  }),
);
