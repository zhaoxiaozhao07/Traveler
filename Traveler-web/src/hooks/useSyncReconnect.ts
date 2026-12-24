import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getSyncEvents, markCardRead, queryKeys } from '@/api/endpoints';
import type {
  CardRecord,
  MediaStatus,
  StatePatchRecord,
  SyncEventRecord,
  WsServerFrame,
} from '@/api/types';
import { wsManager } from '@/api/ws';
import { cleanupDeletedCardState } from '@/lib/cardCleanup';
import { useAuthStore } from '@/stores/useAuthStore';
import { useArchitectStreamStore } from '@/stores/useArchitectStreamStore';
import { useStateHighlightStore } from '@/stores/useStateHighlightStore';
import { useStreamStore } from '@/stores/useStreamStore';
import { getCardUiUnreadCount, useUIStore } from '@/stores/useUIStore';

const LAST_SEQ_STORAGE_KEY = 'traveler.sync.lastSeqId';
const SYNC_EPOCH_STORAGE_KEY = 'traveler.sync.epoch';
const MAX_BUFFERED_SYNC_EVENTS = 1000;

interface BufferedSyncEvent extends SyncEventRecord {
  epoch?: string;
}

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

function readStoredEpoch(): string | null {
  try {
    const raw = window.localStorage.getItem(SYNC_EPOCH_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function writeStoredEpoch(epoch: string): void {
  try {
    window.localStorage.setItem(SYNC_EPOCH_STORAGE_KEY, epoch);
  } catch {
    // 忽略存储异常
  }
}

/**
 * 全局 WebSocket 事件桥接与离线增量同步 Hook。
 * 职责：
 * 1. 管理 WS 生命周期、实时分发瞬态帧到 useStreamStore；
 * 2. 持久化维护 lastSeqId 与 sync epoch，严格按 seq_id 去重并防范冷启动全量重放；
 * 3. 在 HTTP 补拉期间通过缓冲区暂存在线 sync 帧，补拉完成后按 seq_id 去重重放（Subscribe-Before-Read）；
 * 4. 协同处理当前活跃角色卡前台可见时的 UI 已读清零闭环。
 */
export function useSyncReconnect(): {
  triggerManualSync: () => Promise<void>;
} {
  const queryClient = useQueryClient();
  const token = useAuthStore((s) => s.token);
  const authRequired = useAuthStore((s) => s.authRequired);
  const activeCardId = useUIStore((s) => s.activeCardId);
  const activeView = useUIStore((s) => s.activeView);

  const initialSeq = readStoredSeqId();
  const lastSeqRef = useRef<number>(initialSeq);
  const epochRef = useRef<string | null>(readStoredEpoch());
  // 防止冷启动尚未拿到服务端 head_seq 锚点前，visibilitychange 误用 after_seq=0 触发全量重放
  const cursorInitializedRef = useRef<boolean>(initialSeq > 0);
  const isSyncingRef = useRef(false);
  const pendingResyncRef = useRef(false);
  const syncBufferRef = useRef<BufferedSyncEvent[]>([]);
  const inFlightReadCardsRef = useRef<Set<string>>(new Set());

  /**
   * 仅当 seqId 严格大于当前本地游标时推进并持久化，返回是否为需要处理的新事件。
   */
  const advanceSeqId = useCallback((seqId: number): boolean => {
    if (seqId > lastSeqRef.current) {
      lastSeqRef.current = seqId;
      writeStoredSeqId(seqId);
      return true;
    }
    return false;
  }, []);

  /**
   * 检测服务端同步纪元（epoch）是否发生变更（如重建数据库或回滚快照）。
   * 变更时立即重置本地游标并全量失效 TanStack Query 缓存。
   */
  const handleEpochChangeIfNeeded = useCallback(
    (incomingEpoch?: string): boolean => {
      if (!incomingEpoch || !incomingEpoch.trim()) {
        return false;
      }
      const normalized = incomingEpoch.trim();
      if (epochRef.current === null) {
        epochRef.current = normalized;
        writeStoredEpoch(normalized);
        return false;
      }
      if (epochRef.current !== normalized) {
        epochRef.current = normalized;
        writeStoredEpoch(normalized);
        lastSeqRef.current = 0;
        writeStoredSeqId(0);
        syncBufferRef.current = [];
        void queryClient.invalidateQueries();
        return true;
      }
      return false;
    },
    [queryClient],
  );

  /**
   * 将指定角色卡标记为 UI 已读（清零本地与服务端 ui_unread_proactive_count，不动后台熔断计数）。
   */
  const markCardAsUiRead = useCallback(
    async (cardId: string, options?: { force?: boolean }) => {
      if (!cardId || useAuthStore.getState().authRequired) {
        return;
      }
      if (inFlightReadCardsRef.current.has(cardId)) {
        return;
      }

      const uiState = useUIStore.getState();
      const cachedCards = queryClient.getQueryData<CardRecord[]>(queryKeys.cards);
      const cachedCard = cachedCards?.find((c) => c.id === cardId);
      const localUnread = uiState.unreadCounts[cardId] ?? 0;
      const serverUnread = cachedCard ? getCardUiUnreadCount(cachedCard) : 0;

      if (!options?.force && localUnread <= 0 && serverUnread <= 0) {
        return;
      }

      uiState.clearUnread(cardId);
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((card) =>
          card.id === cardId ? { ...card, ui_unread_proactive_count: 0 } : card,
        ),
      );

      inFlightReadCardsRef.current.add(cardId);
      try {
        await markCardRead(cardId);
      } catch {
        // 标记已读失败时静默容错，下次进入或同步会再次对齐
      } finally {
        inFlightReadCardsRef.current.delete(cardId);
      }
    },
    [queryClient],
  );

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
            void queryClient.invalidateQueries({
              queryKey: queryKeys.cardStatePrefix(cardId),
            });
          }
          void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
          void queryClient.invalidateQueries({ queryKey: ['jobs'] });

          if (cardId && event.payload.origin === 'proactive') {
            const isActivelyViewingInForeground =
              uiState.activeCardId === cardId &&
              uiState.activeView === 'chat' &&
              !document.hidden;

            if (isActivelyViewingInForeground) {
              // 用户当前正在前台注视该角色卡，自动清零服务端 UI 红点
              void markCardAsUiRead(cardId, { force: true });
            } else {
              uiState.incrementUnread(cardId, 1);
            }
          }
          break;
        }

        case 'state_updated': {
          if (cardId) {
            const visiblePatches = Array.isArray(event.payload.visible_patches)
              ? (event.payload.visible_patches as StatePatchRecord[])
              : [];
            const hasHiddenChanges = Boolean(event.payload.has_hidden_changes);
            const turnId =
              typeof event.payload.turn_id === 'string'
                ? event.payload.turn_id
                : null;
            const turnIndex =
              typeof event.payload.turn_index === 'number'
                ? event.payload.turn_index
                : null;

            useStateHighlightStore.getState().recordStateUpdate(cardId, {
              turnId,
              turnIndex,
              patches: visiblePatches,
              hasHiddenChanges,
            });

            void queryClient.invalidateQueries({
              queryKey: queryKeys.cardStatePrefix(cardId),
            });

            // 导演调试视角下（尤其包含隐藏字段变动时），立刻重拉 ?debug=1 的最新完整状态与轮次
            if (uiState.directorDebugMode) {
              void queryClient.refetchQueries({
                queryKey: queryKeys.cardState(cardId, true),
                type: 'active',
              });
              if (hasHiddenChanges) {
                void queryClient.invalidateQueries({
                  queryKey: queryKeys.turns(cardId),
                });
              }
            }
          }
          break;
        }

        case 'rewound': {
          if (cardId) {
            streamActions.resetCardStream(cardId);
            useStateHighlightStore.getState().clearCardHighlights(cardId);
            void queryClient.invalidateQueries({
              queryKey: queryKeys.turns(cardId),
            });
            void queryClient.invalidateQueries({
              queryKey: queryKeys.card(cardId),
            });
            void queryClient.invalidateQueries({
              queryKey: queryKeys.cardStatePrefix(cardId),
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
            const existing = useStreamStore.getState().mediaStatusMap[mediaId];
            // 严禁旧或乱序的 media_pending 覆写已处于 ready / failed 终态的媒体记录
            if (!existing || existing.status === 'pending') {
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
          if (cardId && event.payload.reason === 'deleted') {
            cleanupDeletedCardState(queryClient, cardId);
            break;
          }
          if (cardId && event.payload.reason === 'read') {
            uiState.clearUnread(cardId);
            queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
              prev?.map((card) =>
                card.id === cardId
                  ? { ...card, ui_unread_proactive_count: 0 }
                  : card,
              ),
            );
          }
          void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
          if (cardId) {
            void queryClient.invalidateQueries({
              queryKey: queryKeys.card(cardId),
            });
            void queryClient.invalidateQueries({
              queryKey: queryKeys.cardStatePrefix(cardId),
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
    [markCardAsUiRead, queryClient],
  );

  /**
   * 将 HTTP 补拉期间暂存在缓冲区的在线 sync 帧按 seq_id 升序去重重放。
   */
  const drainBufferedSyncEvents = useCallback(() => {
    if (syncBufferRef.current.length === 0) {
      return;
    }
    const buffered = syncBufferRef.current.splice(0);
    buffered.sort((a, b) => a.seq_id - b.seq_id);

    for (let i = 0; i < buffered.length; i += 1) {
      const ev = buffered[i];
      if (handleEpochChangeIfNeeded(ev.epoch)) {
        // 纪元变更已触发全量刷新，直接推进至缓冲区最大 seq 并终止旧事件重放
        const maxSeq = buffered[buffered.length - 1]?.seq_id ?? ev.seq_id;
        advanceSeqId(maxSeq);
        cursorInitializedRef.current = true;
        return;
      }
      if (ev.seq_id <= lastSeqRef.current) {
        continue;
      }
      // 若缓冲帧仍存在跳洞，将后续帧留待下一轮补拉，避免漏失中间事件
      if (lastSeqRef.current > 0 && ev.seq_id > lastSeqRef.current + 1) {
        syncBufferRef.current.push(...buffered.slice(i));
        pendingResyncRef.current = true;
        return;
      }
      if (advanceSeqId(ev.seq_id)) {
        handleSyncEvent(ev);
      }
    }
  }, [advanceSeqId, handleEpochChangeIfNeeded, handleSyncEvent]);

  /**
   * 按 lastSeqId 循环分页补拉离线期间全部持久化同步事件。
   * 遵循 Subscribe-Before-Read：补拉期间到达的在线 WS sync 帧暂存缓冲，补拉结束后按序去重重放。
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
        // 首次冷启动且游标尚未初始化时，仅锚定服务端 head_seq，严禁重放全量旧历史事件
        if (
          !cursorInitializedRef.current ||
          (options?.initializeCursorOnly && lastSeqRef.current === 0)
        ) {
          const probe = await getSyncEvents({ after_seq: 0, limit: 1 });
          handleEpochChangeIfNeeded(probe.epoch);
          if (probe.head_seq > 0) {
            advanceSeqId(probe.head_seq);
          }
          cursorInitializedRef.current = true;
          return;
        }

        let cursor = lastSeqRef.current;
        let safetyPages = 0;

        while (safetyPages < 50) {
          safetyPages += 1;
          const res = await getSyncEvents({ after_seq: cursor, limit: 200 });

          // 检测到服务端 sync epoch 变更：重置游标并刷新全量 Query 缓存，直接锚定新 head_seq
          if (handleEpochChangeIfNeeded(res.epoch)) {
            if (res.head_seq > 0) {
              advanceSeqId(res.head_seq);
            }
            cursorInitializedRef.current = true;
            break;
          }

          for (const ev of res.events) {
            if (advanceSeqId(ev.seq_id)) {
              handleSyncEvent(ev);
            }
          }

          const nextCursor = Math.max(cursor, res.next_seq, lastSeqRef.current);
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
        if (cursorInitializedRef.current) {
          drainBufferedSyncEvents();
        } else {
          syncBufferRef.current = [];
        }
        isSyncingRef.current = false;
        if (pendingResyncRef.current) {
          pendingResyncRef.current = false;
          void pullSyncBacklog();
        }
      }
    },
    [
      advanceSeqId,
      drainBufferedSyncEvents,
      handleEpochChangeIfNeeded,
      handleSyncEvent,
    ],
  );

  // 订阅 WebSocket 状态、实时帧和建连/重连通知
  useEffect(() => {
    const unsubStatus = wsManager.subscribeStatus((status) => {
      useStreamStore.getState().setWsStatus(status);
    });

    const unsubEvent = wsManager.subscribeEvent((frame: WsServerFrame) => {
      if (frame.kind === 'transient') {
        if (frame.event_type === 'architect_delta') {
          useArchitectStreamStore.getState().handleDelta(frame.payload);
          return;
        }
        if (frame.event_type === 'architect_tool') {
          useArchitectStreamStore.getState().handleTool(frame.payload);
          return;
        }
        if (frame.event_type === 'architect_draft_updated') {
          useArchitectStreamStore.getState().handleDraftUpdated(frame.payload);
          void queryClient.invalidateQueries({
            queryKey: queryKeys.architectSession,
          });
          const affectedPaths = [
            ...(Array.isArray(frame.payload.changed_paths)
              ? frame.payload.changed_paths
              : []),
            ...(Array.isArray(frame.payload.deleted_paths)
              ? frame.payload.deleted_paths
              : []),
          ];
          if (affectedPaths.length > 0) {
            for (const relPath of affectedPaths) {
              void queryClient.invalidateQueries({
                queryKey: queryKeys.architectFile(relPath),
              });
            }
          } else {
            void queryClient.invalidateQueries({
              queryKey: queryKeys.architectFilesPrefix,
            });
          }
          return;
        }
        if (frame.event_type === 'architect_done') {
          useArchitectStreamStore.getState().handleDone(frame.payload);
          void queryClient.invalidateQueries({
            queryKey: queryKeys.architectSession,
          });
          void queryClient.invalidateQueries({
            queryKey: queryKeys.architectFilesPrefix,
          });
          return;
        }
        useStreamStore.getState().handleTransientFrame(frame);
        return;
      }
      if (frame.kind === 'sync') {
        const record: BufferedSyncEvent = {
          seq_id: frame.seq_id,
          card_id: frame.card_id,
          event_type: frame.event_type,
          payload: frame.payload,
          created_at: frame.created_at,
          epoch: frame.epoch,
        };

        // HTTP 补拉执行期间，将在线到达的 sync 帧暂存缓冲区，待补拉完成后统一去重重放
        if (isSyncingRef.current) {
          if (syncBufferRef.current.length < MAX_BUFFERED_SYNC_EVENTS) {
            syncBufferRef.current.push(record);
          } else {
            pendingResyncRef.current = true;
          }
          return;
        }

        // 若实时帧携带了全新 epoch，立即重置本地游标并全量刷新 Query 缓存
        if (handleEpochChangeIfNeeded(frame.epoch)) {
          advanceSeqId(frame.seq_id);
          cursorInitializedRef.current = true;
          return;
        }

        // 冷启动初始化尚未落定时收到在线事件，推进游标并标记初始化完成
        if (!cursorInitializedRef.current) {
          cursorInitializedRef.current = true;
          if (advanceSeqId(frame.seq_id)) {
            handleSyncEvent(record);
          }
          return;
        }

        // 严格跳过 seq_id <= lastSeqRef.current 的重复/过期帧
        if (frame.seq_id <= lastSeqRef.current) {
          return;
        }

        // 发现序号跳洞时，先暂存当前帧再触发 HTTP 补拉缺失区间，确保零事件丢失
        if (lastSeqRef.current > 0 && frame.seq_id > lastSeqRef.current + 1) {
          if (syncBufferRef.current.length < MAX_BUFFERED_SYNC_EVENTS) {
            syncBufferRef.current.push(record);
          }
          void pullSyncBacklog();
          return;
        }

        if (advanceSeqId(frame.seq_id)) {
          handleSyncEvent(record);
        }
      }
    });

    const unsubOpen = wsManager.subscribeOpen(({ isReconnect }) => {
      if (isReconnect || cursorInitializedRef.current) {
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
  }, [advanceSeqId, handleEpochChangeIfNeeded, handleSyncEvent, pullSyncBacklog]);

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

  // 当前处于前台对话视图时，若活跃角色卡存在 UI 未读数，自动标记为已读
  useEffect(() => {
    if (
      authRequired ||
      activeView !== 'chat' ||
      !activeCardId ||
      document.visibilityState !== 'visible'
    ) {
      return;
    }
    void markCardAsUiRead(activeCardId);
  }, [activeCardId, activeView, authRequired, markCardAsUiRead]);

  // 浏览器从后台切回前台（手机锁屏恢复 / 切 Tab 回来）时立刻恢复 WS、补拉增量并清理当前卡红点
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        return;
      }
      if (useAuthStore.getState().authRequired) {
        return;
      }
      const status = wsManager.getStatus();
      if (status === 'disconnected' || status === 'reconnecting') {
        wsManager.reconnectNow();
      }
      if (cursorInitializedRef.current) {
        void pullSyncBacklog();
      } else {
        void pullSyncBacklog({ initializeCursorOnly: true });
      }

      const uiState = useUIStore.getState();
      if (uiState.activeView === 'chat' && uiState.activeCardId) {
        void markCardAsUiRead(uiState.activeCardId);
      }
    };

    const handleOnline = () => {
      if (useAuthStore.getState().authRequired) {
        return;
      }
      wsManager.reconnectNow();
      if (cursorInitializedRef.current) {
        void pullSyncBacklog();
      } else {
        void pullSyncBacklog({ initializeCursorOnly: true });
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
    };
  }, [markCardAsUiRead, pullSyncBacklog]);

  return {
    triggerManualSync: () =>
      pullSyncBacklog(
        cursorInitializedRef.current ? undefined : { initializeCursorOnly: true },
      ),
  };
}
