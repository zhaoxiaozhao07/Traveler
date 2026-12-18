import { create } from 'zustand';
import type { StatePatchRecord } from '@/api/types';

/** 状态变动高亮微动效与变动角标持续时长（毫秒） */
export const STATE_HIGHLIGHT_DURATION_MS = 3500;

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

  /** 记录某张角色卡刚刚收到的 state_updated 变动并启动 3.5s 自动清除计时器 */
  recordStateUpdate: (
    cardId: string,
    payload: {
      turnId?: string | null;
      turnIndex?: number | null;
      patches: StatePatchRecord[];
      hasHiddenChanges?: boolean;
    },
  ) => void;

  /** 立即清理某张角色卡的高亮状态（用于回退或手动清除） */
  clearCardHighlights: (cardId: string) => void;
}

// 按 cardId 独立管理自动清除定时器，防止频繁更新导致旧定时器误清新高亮
const clearTimersByCard = new Map<string, ReturnType<typeof setTimeout>>();

function cancelCardClearTimer(cardId: string): void {
  const existing = clearTimersByCard.get(cardId);
  if (existing !== undefined) {
    clearTimeout(existing);
    clearTimersByCard.delete(cardId);
  }
}

/**
 * 轻量级状态变动高亮 Store：
 * - 接收 WebSocket state_updated 事件中的可见 patches；
 * - 供顶部 StateBar 触发 3.5 秒微动效与变动角标展示，超时后自动清除。
 */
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

      const now = Date.now();
      const expiresAt = now + STATE_HIGHLIGHT_DURATION_MS;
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
      }, STATE_HIGHLIGHT_DURATION_MS);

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
  }),
);
