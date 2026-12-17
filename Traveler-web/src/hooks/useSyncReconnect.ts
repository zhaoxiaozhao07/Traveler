import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getSyncEvents, queryKeys } from '@/api/endpoints';
import type { MediaStatus, SyncEventRecord, WsServerFrame } from '@/api/types';
import { wsManager } from '@/api/ws';
import { useAuthStore } from '@/stores/useAuthStore';
import { useStreamStore } from '@/stores/useStreamStore';
import { useUIStore } from '@/stores/useUIStore';

const LAST_SEQ_STORAGE_KEY = 'traveler.sync.lastSeqId';

function readStoredSeqId(): number {
  try {
    const raw = window.localStorage.getItem(LAST_SEQ_STORAGE_KEY);
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function writeStoredSeqId(seqId: number): void {
  try {
    window.localStorage.setItem(LAST_SEQ_STORAGE_KEY, String(seqId));
  } catch {
    // 忽略存储异常
  }
}

/**
 * 全局 WebSocket 事件桥接与离线增量同步 Hook。
 * 职责：
 * 1. 管理 WS 生命周期、实时分发瞬态帧到 useStreamStore；
 * 2. 持久化维护 lastSeqId；
 * 3. 在 WS 重连成功或页面从后台切回前台（visibilitychange）时，
 *    循环分页补拉 GET /api/v1/sync?after_seq= 并精确失效或更新 TanStack Query 缓存。
 */
export function useSyncReconnect(): {
  triggerManualSync: () => Promise<void>;
} {
  const queryClient = useQueryClient();
  const token = useAuthStore((s) => s.token);
  const authRequired = useAuthStore((s) => s.authRequired);
  const activeCardId = useUIStore((s) => s.activeCardId);

  const lastSeqRef = useRef<number>(readStoredSeqId());
  const isSyncingRef = useRef(false);
  const pendingResyncRef = useRef(false);

  const advanceSeqId = useCallback((seqId: number) => {
    if (seqId > lastSeqRef.current) {
      lastSeqRef.current = seqId;
      writeStoredSeqId(seqId);
    }
  }, []);

  const handleSyncEvent = useCallback(
    (event: SyncEventRecord) => {
      const cardId =
        event.card_id ??
        (typeof event.payload.card_id === 'string'
          ? event.payload.card_id
          : null);
      const streamActions = useStreamStore.getState();
      const uiState = useUIStore.getState();

      switch (event.event_type) {
        case 'turn_created':
        case 'turn_updated': {
          if (cardId) {
            void queryClient.invalidateQueries({
              queryKey: queryKeys.turns(cardId),
            });
          }
          break;
        }

        case 'turn_completed': {
          const turnId =
            typeof event.payload.turn_id === 'string'
              ? event.payload.turn_id
              : null;
          if (cardId) {
            streamActions.completeCardStream(cardId, turnId);
            void queryClient.invalidateQueries({
              queryKey: queryKeys.turns(cardId),
            });
            void queryClient.invalidateQueries({
              queryKey: queryKeys.card(cardId),
            });
          }
          void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
          void queryClient.invalidateQueries({ queryKey: ['jobs'] });

          // 主动消息到达时，若用户当前不在查看该角色卡或页面处于后台，增加未读计数
          if (
            cardId &&
            event.payload.origin === 'proactive' &&
            (uiState.activeCardId !== cardId ||
              uiState.activeView !== 'chat' ||
              document.hidden)
          ) {
            uiState.incrementUnread(cardId, 1);
          }
          break;
        }

        case 'rewound': {
          if (cardId) {
            streamActions.resetCardStream(cardId);
            void queryClient.invalidateQueries({
              queryKey: queryKeys.turns(cardId),
            });
            void queryClient.invalidateQueries({
              queryKey: queryKeys.card(cardId),
            });
            void queryClient.invalidateQueries({
              queryKey: ['cards', cardId, 'files'],
            });
            void queryClient.invalidateQueries({
              queryKey: ['cards', cardId, 'fileContent'],
            });
          }
          void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
          void queryClient.invalidateQueries({ queryKey: ['jobs'] });
          break;
        }

        case 'media_pending': {
          const mediaId =
            typeof event.payload.media_id === 'string'
              ? event.payload.media_id
              : '';
          if (mediaId) {
            streamActions.setMediaStatus(mediaId, {
              cardId,
              turnId:
                typeof event.payload.turn_id === 'string'
                  ? event.payload.turn_id
                  : null,
              status: 'pending',
              promptUsed:
                typeof event.payload.prompt_used === 'string'
                  ? event.payload.prompt_used
                  : null,
            });
          }
          void queryClient.invalidateQueries({ queryKey: ['media'] });
          break;
        }

        case 'media_ready': {
          const mediaId =
            typeof event.payload.media_id === 'string'
              ? event.payload.media_id
              : '';
          const rawStatus = event.payload.status;
          const status: MediaStatus =
            rawStatus === 'failed'
              ? 'failed'
              : rawStatus === 'pending'
                ? 'pending'
                : 'ready';
          if (mediaId) {
            streamActions.setMediaStatus(mediaId, {
              cardId,
              turnId:
                typeof event.payload.turn_id === 'string'
                  ? event.payload.turn_id
                  : null,
              status,
              mimeType:
                typeof event.payload.mime_type === 'string'
                  ? event.payload.mime_type
                  : undefined,
              url:
                typeof event.payload.url === 'string'
                  ? event.payload.url
                  : undefined,
              error:
                typeof event.payload.error === 'string'
                  ? event.payload.error
                  : undefined,
            });
          }
          void queryClient.invalidateQueries({ queryKey: ['media'] });
          if (cardId) {
            void queryClient.invalidateQueries({
              queryKey: queryKeys.turns(cardId),
            });
          }
          break;
        }

        case 'card_updated': {
          void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
          if (cardId) {
            void queryClient.invalidateQueries({
              queryKey: queryKeys.card(cardId),
            });
            if (
              event.payload.file_updated ||
              event.payload.reason === 'dreamed'
            ) {
              void queryClient.invalidateQueries({
                queryKey: ['cards', cardId, 'files'],
              });
              void queryClient.invalidateQueries({
                queryKey: ['cards', cardId, 'fileContent'],
              });
            }
          }
          void queryClient.invalidateQueries({ queryKey: ['jobs'] });
          break;
        }

        default:
          break;
      }
    },
    [queryClient],
  );

  /**
   * 按 lastSeqId 循环分页补拉离线期间全部持久化同步事件。
   */
  const pullSyncBacklog = useCallback(
    async (options?: { initializeCursorOnly?: boolean }) => {
      if (useAuthStore.getState().authRequired) {
        return;
      }
      if (isSyncingRef.current) {
        pendingResyncRef.current = true;
        return;
      }

      isSyncingRef.current = true;
      try {
        // 首次冷启动且本地尚无 seq 游标时，仅同步服务端 head_seq 锚点，避免重放全量旧事件
        if (options?.initializeCursorOnly && lastSeqRef.current === 0) {
          const probe = await getSyncEvents({ after_seq: 0, limit: 1 });
          if (probe.head_seq > 0) {
            advanceSeqId(probe.head_seq);
          }
          return;
        }

        let cursor = lastSeqRef.current;
        let safetyPages = 0;

        while (safetyPages < 50) {
          safetyPages += 1;
          const res = await getSyncEvents({ after_seq: cursor, limit: 200 });
          for (const ev of res.events) {
            advanceSeqId(ev.seq_id);
            handleSyncEvent(ev);
          }

          const nextCursor = Math.max(cursor, res.next_seq);
          if (nextCursor > cursor) {
            advanceSeqId(nextCursor);
            cursor = nextCursor;
          }

          if (!res.has_more || res.events.length === 0) {
            if (res.head_seq > cursor) {
              advanceSeqId(res.head_seq);
            }
            break;
          }
        }
      } catch {
        // 补拉失败时保留旧游标，待下次重连或切回前台继续补拉
      } finally {
        isSyncingRef.current = false;
        if (pendingResyncRef.current) {
          pendingResyncRef.current = false;
          void pullSyncBacklog();
        }
      }
    },
    [advanceSeqId, handleSyncEvent],
  );

  // 订阅 WebSocket 状态、实时帧和建连/重连通知
  useEffect(() => {
    const unsubStatus = wsManager.subscribeStatus((status) => {
      useStreamStore.getState().setWsStatus(status);
    });

    const unsubEvent = wsManager.subscribeEvent((frame: WsServerFrame) => {
      if (frame.kind === 'transient') {
        useStreamStore.getState().handleTransientFrame(frame);
        return;
      }
      if (frame.kind === 'sync') {
        // 发现序号跳洞时补拉缺失区间，确保状态最终一致
        const prevSeq = lastSeqRef.current;
        if (prevSeq > 0 && frame.seq_id > prevSeq + 1) {
          void pullSyncBacklog();
          return;
        }
        advanceSeqId(frame.seq_id);
        handleSyncEvent({
          seq_id: frame.seq_id,
          card_id: frame.card_id,
          event_type: frame.event_type,
          payload: frame.payload,
          created_at: frame.created_at,
        });
      }
    });

    const unsubOpen = wsManager.subscribeOpen(({ isReconnect }) => {
      if (isReconnect || lastSeqRef.current > 0) {
        void pullSyncBacklog();
      } else {
        void pullSyncBacklog({ initializeCursorOnly: true });
      }
    });

    return () => {
      unsubStatus();
      unsubEvent();
      unsubOpen();
    };
  }, [advanceSeqId, handleSyncEvent, pullSyncBacklog]);

  // 随鉴权态与 Token 变化自动建连/重连/断开
  useEffect(() => {
    if (authRequired) {
      wsManager.disconnect();
      return;
    }
    wsManager.reconnectNow();
    return () => {
      wsManager.disconnect();
    };
  }, [token, authRequired]);

  // 实时上报当前活跃角色卡 Presence
  useEffect(() => {
    wsManager.sendPresence(activeCardId);
  }, [activeCardId]);

  // 浏览器从后台切回前台（手机锁屏恢复 / 切 Tab 回来）时立刻补拉增量事件并恢复 WS
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        return;
      }
      if (useAuthStore.getState().authRequired) {
        return;
      }
      if (wsManager.getStatus() === 'disconnected') {
        wsManager.reconnectNow();
      }
      void pullSyncBacklog();
    };

    const handleOnline = () => {
      if (useAuthStore.getState().authRequired) {
        return;
      }
      wsManager.reconnectNow();
      void pullSyncBacklog();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
    };
  }, [pullSyncBacklog]);

  return {
    triggerManualSync: () => pullSyncBacklog(),
  };
}
