/**
 * 移动端全局传输同步、离线增量补拉（Subscribe-Before-Read）与主动消息通知联动 Hook。
 * 职责：
 * 1. 按 server_identity_key 隔离持久化 lastSeqId 与 syncEpoch 至 MMKV（createScopedStorage）；
 * 2. 通道打开瞬间缓冲在线 sync 帧，分页补拉 GET /api/v1/sync 并严格按 seq_id 去重重放，纪元突变时重置游标并全量刷新；
 * 3. 全量分发 transient 帧（主对话流 + 构建师流）与 sync 帧（turn / state / rewind / media / card）；
 * 4. 联动 ForegroundKeepAlive、ProactiveNotifier（后台主动消息弹出带头像高优通知 + 点击深链跳转与已读清零）及系统网络/前后台切换。
 */

import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  getCard,
  getSyncEvents,
  listTurns,
  markCardRead,
  queryKeys,
} from '@/api/endpoints';
import { mediaCache } from '@/api/mediaCache';
import type {
  CardRecord,
  MediaStatus,
  StatePatchRecord,
  SyncEventRecord,
  TurnRecord,
  WsServerFrame,
} from '@/api/types';
import {
  showProactiveMessageNotification,
  subscribeProactiveNotificationClicks,
} from '@/background/ProactiveNotifier';
import { cleanupDeletedCardState } from '@/lib/cardCleanup';
import { narratorLabel } from '@/lib/narrative';
import { createScopedStorage, type KvStorage } from '@/lib/storage';
import { useArchitectStreamStore } from '@/stores/useArchitectStreamStore';
import { useHostStore } from '@/stores/useHostStore';
import { useStateHighlightStore } from '@/stores/useStateHighlightStore';
import {
  isTurnSettledLocally,
  useStreamStore,
} from '@/stores/useStreamStore';
import { getCardUiUnreadCount, useUIStore } from '@/stores/useUIStore';
import { transportManager } from '@/transport/TransportManager';
import { getServerIdentityKey } from '@/transport/types';

const LAST_SEQ_KEY = 'lastSeqId';
const SYNC_EPOCH_KEY = 'syncEpoch';
const MAX_BUFFERED_SYNC_EVENTS = 1000;
/**
 * Relay 单通道下 turn_completed 同步帧略早于 POST /turns 权威响应到达，
 * 延迟极短合并窗口检查缓存，避免每轮发言后白白重拉一次 50 轮大包 turns。
 */
const TURN_COMPLETED_REFETCH_COALESCE_MS = 180;

interface BufferedSyncEvent extends SyncEventRecord {
  epoch?: string;
}

export interface UseSyncReconnectOptions {
  /** 当用户点击系统主动消息通知时的路由跳转回调（如 router.navigate('/(drawer)')） */
  onNavigateToCard?: (cardId: string, deepLink: string) => void;
}

function getScopedSyncStorage(serverIdentityKey: string): KvStorage {
  return createScopedStorage(`sync:${serverIdentityKey || 'default'}`);
}

function readScopedSeqId(storage: KvStorage): number {
  const val = storage.getNumber(LAST_SEQ_KEY);
  return typeof val === 'number' && Number.isFinite(val) && val > 0
    ? Math.floor(val)
    : 0;
}

function readScopedEpoch(storage: KvStorage): string | null {
  const raw = storage.getString(SYNC_EPOCH_KEY);
  return raw && raw.trim() ? raw.trim() : null;
}

function extractAssistantTextFromTurn(turn: TurnRecord | undefined): string {
  if (!turn || !Array.isArray(turn.assistant_content)) {
    return '';
  }
  return turn.assistant_content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => (block.type === 'text' ? block.text.trim() : ''))
    .filter(Boolean)
    .join('\n');
}

export function useSyncReconnect(
  options?: UseSyncReconnectOptions,
): {
  triggerManualSync: () => Promise<void>;
  markCardAsUiRead: (
    cardId: string,
    opts?: { force?: boolean },
  ) => Promise<void>;
} {
  const queryClient = useQueryClient();
  const activeProfileId = useHostStore((s) => s.activeProfileId);
  const activeProfile = useHostStore((s) =>
    s.activeProfileId
      ? s.profiles.find((p) => p.id === s.activeProfileId) ?? null
      : null,
  );
  const authError = useHostStore((s) => s.authError);
  const activeCardId = useUIStore((s) => s.activeCardId);
  const activeView = useUIStore((s) => s.activeView);

  const serverIdentityKey = getServerIdentityKey(activeProfile);
  const onNavigateToCardRef = useRef(options?.onNavigateToCard);
  onNavigateToCardRef.current = options?.onNavigateToCard;

  const storageRef = useRef<KvStorage>(getScopedSyncStorage(serverIdentityKey));
  const prevServerKeyRef = useRef<string>(serverIdentityKey);
  const lastSeqRef = useRef<number>(readScopedSeqId(storageRef.current));
  const epochRef = useRef<string | null>(readScopedEpoch(storageRef.current));
  const cursorInitializedRef = useRef<boolean>(lastSeqRef.current > 0);
  const isSyncingRef = useRef(false);
  const pendingResyncRef = useRef(false);
  const syncBufferRef = useRef<BufferedSyncEvent[]>([]);
  const inFlightReadCardsRef = useRef<Set<string>>(new Set());
  const turnCompletedTimersRef = useRef<
    Map<string, ReturnType<typeof setTimeout>>
  >(new Map());

  useEffect(() => {
    const timers = turnCompletedTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const advanceSeqId = useCallback((seqId: number): boolean => {
    if (seqId > lastSeqRef.current) {
      lastSeqRef.current = seqId;
      storageRef.current.setNumber(LAST_SEQ_KEY, seqId);
      return true;
    }
    return false;
  }, []);

  const handleEpochChangeIfNeeded = useCallback(
    (incomingEpoch?: string): boolean => {
      if (!incomingEpoch || !incomingEpoch.trim()) {
        return false;
      }
      const normalized = incomingEpoch.trim();
      transportManager.registerServerSyncEpoch(
        prevServerKeyRef.current,
        normalized,
      );
      if (epochRef.current === null) {
        epochRef.current = normalized;
        storageRef.current.setString(SYNC_EPOCH_KEY, normalized);
        return false;
      }
      if (epochRef.current !== normalized) {
        epochRef.current = normalized;
        storageRef.current.setString(SYNC_EPOCH_KEY, normalized);
        lastSeqRef.current = 0;
        storageRef.current.setNumber(LAST_SEQ_KEY, 0);
        syncBufferRef.current = [];
        void queryClient.invalidateQueries();
        return true;
      }
      return false;
    },
    [queryClient],
  );

  const markCardAsUiRead = useCallback(
    async (cardId: string, opts?: { force?: boolean }) => {
      if (!cardId || useHostStore.getState().authError || !transportManager.getActiveProfile()) {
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

      if (!opts?.force && localUnread <= 0 && serverUnread <= 0) {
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
        // 静默容错，下次进入或增量同步会自动对齐
      } finally {
        inFlightReadCardsRef.current.delete(cardId);
      }
    },
    [queryClient],
  );

  /**
   * 后台收到主动消息轮次完成时，提取角色名、本地头像与 80 字摘要弹出高优系统通知。
   */
  const dispatchBackgroundProactiveNotification = useCallback(
    async (cardId: string, eventPayload: Record<string, unknown>) => {
      const turnId =
        typeof eventPayload.turn_id === 'string' ? eventPayload.turn_id : null;
      const cachedCards = queryClient.getQueryData<CardRecord[]>(queryKeys.cards);
      let card = cachedCards?.find((c) => c.id === cardId) ?? null;
      if (!card) {
        try {
          card = await getCard(cardId);
        } catch {
          card = null;
        }
      }
      const cardName =
        (card && narratorLabel(card)) ||
        (typeof eventPayload.card_name === 'string' && eventPayload.card_name.trim()
          ? eventPayload.card_name.trim()
          : cardId);

      let previewText =
        (typeof eventPayload.preview === 'string' && eventPayload.preview.trim()) ||
        (typeof eventPayload.text === 'string' && eventPayload.text.trim()) ||
        '';

      if (!previewText) {
        try {
          const recentTurns = await listTurns(cardId, { limit: 3 });
          const targetTurn =
            (turnId ? recentTurns.find((t) => t.id === turnId) : undefined) ??
            recentTurns[recentTurns.length - 1];
          previewText = extractAssistantTextFromTurn(targetTurn);
        } catch {
          // 忽略拉取异常，使用默认提示文案
        }
      }

      let avatarLocalUri: string | null = null;
      if (card?.avatar_media_id) {
        avatarLocalUri =
          (await mediaCache.peekCachedMediaUri(card.avatar_media_id)) ??
          (await mediaCache.prefetchMedia(card.avatar_media_id));
      }

      await showProactiveMessageNotification({
        cardId,
        cardName,
        bodyText: previewText || '发来了一条主动消息',
        avatarLocalUri,
        turnId,
      });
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
            const activeDebugMode = uiState.directorDebugMode;
            const isLocallyApplied = (): boolean => {
              if (!turnId || !isTurnSettledLocally(cardId, turnId)) {
                return false;
              }
              const cached = queryClient.getQueryData<TurnRecord[]>(
                queryKeys.turns(cardId, activeDebugMode),
              );
              if (!Array.isArray(cached)) {
                return false;
              }
              const hit = cached.find((item) => item.id === turnId);
              return Boolean(hit && hit.status !== 'running');
            };

            const refetchTurnsAndComplete = () => {
              // 先等待持久化轮次查询刷新完毕再清除流式态，彻底消除流式收尾瞬间的空白闪烁与高度塌陷
              void queryClient
                .invalidateQueries({
                  queryKey: queryKeys.turns(cardId),
                  refetchType: 'active',
                })
                .finally(() => {
                  streamActions.completeCardStream(cardId, turnId);
                });
            };

            if (isLocallyApplied()) {
              // 本机 POST /turns 或重生成已落权威缓存，直接收敛流式态并仅标记非当前视角失效
              streamActions.completeCardStream(cardId, turnId);
              void queryClient.invalidateQueries({
                queryKey: queryKeys.turns(cardId, !activeDebugMode),
                refetchType: 'none',
              });
            } else if (event.payload.origin === 'proactive' || !turnId) {
              refetchTurnsAndComplete();
            } else {
              // 用户轮次等待极短合并窗口，若本机 POST 响应紧随到达则直接免去 50 轮全量重拉；
              // 跨端发言/跨端重生成或重连补拉场景超时后自动兜底刷新
              const prevTimer = turnCompletedTimersRef.current.get(cardId);
              if (prevTimer) {
                clearTimeout(prevTimer);
              }
              const timer = setTimeout(() => {
                turnCompletedTimersRef.current.delete(cardId);
                if (isLocallyApplied()) {
                  useStreamStore
                    .getState()
                    .completeCardStream(cardId, turnId);
                  void queryClient.invalidateQueries({
                    queryKey: queryKeys.turns(cardId, !activeDebugMode),
                    refetchType: 'none',
                  });
                } else {
                  refetchTurnsAndComplete();
                }
              }, TURN_COMPLETED_REFETCH_COALESCE_MS);
              turnCompletedTimersRef.current.set(cardId, timer);
            }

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
            const isBackground = transportManager.isBackground();
            const isActivelyViewingInForeground =
              !isBackground &&
              uiState.activeCardId === cardId &&
              uiState.activeView === 'chat';

            if (isActivelyViewingInForeground) {
              void markCardAsUiRead(cardId, { force: true });
            } else {
              uiState.incrementUnread(cardId, 1);
              if (isBackground) {
                void dispatchBackgroundProactiveNotification(cardId, event.payload);
              }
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
            uiState.clearUnread(cardId);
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
            if (status === 'ready') {
              void mediaCache.prefetchMedia(mediaId);
            }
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
    [dispatchBackgroundProactiveNotification, markCardAsUiRead, queryClient],
  );

  const drainBufferedSyncEvents = useCallback(() => {
    if (syncBufferRef.current.length === 0) {
      return;
    }
    const buffered = syncBufferRef.current.splice(0);
    buffered.sort((a, b) => a.seq_id - b.seq_id);

    for (let i = 0; i < buffered.length; i += 1) {
      const ev = buffered[i];
      if (handleEpochChangeIfNeeded(ev.epoch)) {
        const maxSeq = buffered[buffered.length - 1]?.seq_id ?? ev.seq_id;
        advanceSeqId(maxSeq);
        cursorInitializedRef.current = true;
        return;
      }
      if (ev.seq_id <= lastSeqRef.current) {
        continue;
      }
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

  const pullSyncBacklog = useCallback(
    async (opts?: { initializeCursorOnly?: boolean }) => {
      if (
        !transportManager.getActiveProfile() ||
        useHostStore.getState().authError
      ) {
        return;
      }
      if (isSyncingRef.current) {
        pendingResyncRef.current = true;
        return;
      }

      isSyncingRef.current = true;
      try {
        if (
          !cursorInitializedRef.current ||
          (opts?.initializeCursorOnly && lastSeqRef.current === 0)
        ) {
          const probe = await getSyncEvents({ after_seq: 0, limit: 1 });
          handleEpochChangeIfNeeded(probe.epoch);
          // 首次建连窗口期可能有新在线帧落入 syncBufferRef：
          // 推进游标到 probe.head_seq 前，先补执行窗口期内到达的缓冲帧，避免漏应用。
          const bufferedDuringProbe = syncBufferRef.current.filter(
            (ev) => ev.seq_id <= probe.head_seq,
          );
          if (probe.head_seq > 0) {
            advanceSeqId(probe.head_seq);
          }
          cursorInitializedRef.current = true;
          for (const ev of bufferedDuringProbe) {
            handleSyncEvent(ev);
          }
          syncBufferRef.current = syncBufferRef.current.filter(
            (ev) => ev.seq_id > lastSeqRef.current,
          );
          return;
        }

        let cursor = lastSeqRef.current;
        let safetyPages = 0;
        let truncatedBySafetyLimit = false;
        let lastKnownHeadSeq = cursor;

        while (safetyPages < 50) {
          safetyPages += 1;
          const res = await getSyncEvents({ after_seq: cursor, limit: 200 });
          lastKnownHeadSeq = Math.max(lastKnownHeadSeq, res.head_seq);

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

          if (safetyPages >= 50 && res.has_more) {
            truncatedBySafetyLimit = true;
          }
        }

        // 若单次离线堆积超过 10,000 条（50 页上限），推进至最新 head_seq 并全量刷新视图兜底
        if (truncatedBySafetyLimit) {
          if (lastKnownHeadSeq > lastSeqRef.current) {
            advanceSeqId(lastKnownHeadSeq);
          }
          void queryClient.invalidateQueries();
        }
      } catch {
        // 补拉失败保留旧游标，待下次重连或切回前台继续补拉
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

  // 切换后端主机时，切换隔离的 scopedStorage；
  // 若目标档案与前一个档案已验证属于同一台后端（sync_epoch 一致，如同一主机的局域网直连 <-> Relay 中转切换），
  // 则无缝复用当前内存对话缓存与媒体缓存，仅在切换至不同后端时彻底清空防止串台。
  useEffect(() => {
    const prevKey = prevServerKeyRef.current;
    if (prevKey !== serverIdentityKey) {
      const prevEpoch =
        epochRef.current ?? transportManager.getKnownSyncEpoch(prevKey);
      const nextStorage = getScopedSyncStorage(serverIdentityKey);
      const nextEpoch =
        readScopedEpoch(nextStorage) ??
        transportManager.getKnownSyncEpoch(serverIdentityKey);
      const isSameBackendByEpoch = Boolean(
        prevEpoch && nextEpoch && prevEpoch === nextEpoch,
      );
      const prevLastSeq = lastSeqRef.current;

      prevServerKeyRef.current = serverIdentityKey;
      storageRef.current = nextStorage;
      const storedNextSeq = readScopedSeqId(nextStorage);
      lastSeqRef.current = isSameBackendByEpoch
        ? Math.max(storedNextSeq, prevLastSeq)
        : storedNextSeq;
      if (isSameBackendByEpoch && lastSeqRef.current > storedNextSeq) {
        nextStorage.setNumber(LAST_SEQ_KEY, lastSeqRef.current);
      }
      epochRef.current = nextEpoch;
      cursorInitializedRef.current = lastSeqRef.current > 0;
      syncBufferRef.current = [];
      isSyncingRef.current = false;
      pendingResyncRef.current = false;

      if (prevKey && prevKey !== 'unconfigured' && !isSameBackendByEpoch) {
        queryClient.clear();
        useStreamStore.getState().resetAllStreams();
        useArchitectStreamStore.getState().resetStream();
        useStateHighlightStore.getState().clearAllHighlights();
        useUIStore.getState().clearAllUnread();
      }
    }
  }, [queryClient, serverIdentityKey]);

  // 挂载系统 NetInfo / AppState 监听与通知点击深链响应
  useEffect(() => {
    const detachSystem = transportManager.attachSystemListeners();

    const unsubKeepAliveStopped =
      transportManager.subscribeKeepAliveStoppedByUser(() => {
        useUIStore.getState().setBackgroundKeepAliveEnabled(false);
      });

    const unsubNotifClicks = subscribeProactiveNotificationClicks(
      (cardId, deepLink) => {
        const ui = useUIStore.getState();
        ui.selectCard(cardId);
        ui.setPendingDeepLinkCardId(cardId);
        void markCardAsUiRead(cardId, { force: true });
        onNavigateToCardRef.current?.(cardId, deepLink);
      },
    );

    return () => {
      detachSystem();
      unsubKeepAliveStopped();
      unsubNotifClicks();
    };
  }, [markCardAsUiRead]);

  // 订阅 TransportManager 状态、认证错误、实时事件帧、建连/重连与前台恢复
  useEffect(() => {
    const unsubStatus = transportManager.subscribeStatus((status) => {
      useHostStore.getState().setConnectionStatus(status);
      useStreamStore.getState().setWsStatus(status);
    });

    const unsubAuthError = transportManager.subscribeAuthError((msg) => {
      useHostStore.getState().setAuthError(msg);
    });

    const unsubFrame = transportManager.subscribeFrame((frame: WsServerFrame) => {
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

        // Subscribe-Before-Read：补拉期间到达的在线 sync 帧暂存缓冲区
        if (isSyncingRef.current) {
          if (syncBufferRef.current.length < MAX_BUFFERED_SYNC_EVENTS) {
            syncBufferRef.current.push(record);
          } else {
            pendingResyncRef.current = true;
          }
          return;
        }

        if (handleEpochChangeIfNeeded(frame.epoch)) {
          advanceSeqId(frame.seq_id);
          cursorInitializedRef.current = true;
          return;
        }

        if (!cursorInitializedRef.current) {
          cursorInitializedRef.current = true;
          if (advanceSeqId(frame.seq_id)) {
            handleSyncEvent(record);
          }
          return;
        }

        if (frame.seq_id <= lastSeqRef.current) {
          return;
        }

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

    const unsubOpen = transportManager.subscribeAuthenticatedOpen(
      ({ isReconnect }) => {
        const currentProfile = useHostStore.getState().getActiveProfile();
        if (currentProfile) {
          useHostStore.getState().markProfileConnected(currentProfile.id);
        }
        if (isReconnect || cursorInitializedRef.current) {
          void pullSyncBacklog();
        } else {
          void pullSyncBacklog({ initializeCursorOnly: true });
        }
      },
    );

    const unsubResume = transportManager.subscribeForegroundResume(() => {
      if (cursorInitializedRef.current) {
        void pullSyncBacklog();
      } else {
        void pullSyncBacklog({ initializeCursorOnly: true });
      }
      const uiState = useUIStore.getState();
      if (uiState.activeView === 'chat' && uiState.activeCardId) {
        void markCardAsUiRead(uiState.activeCardId);
      }
    });

    return () => {
      unsubStatus();
      unsubAuthError();
      unsubFrame();
      unsubOpen();
      unsubResume();
    };
  }, [
    advanceSeqId,
    handleEpochChangeIfNeeded,
    handleSyncEvent,
    markCardAsUiRead,
    pullSyncBacklog,
    queryClient,
  ]);

  // 活跃主机档案变更时自动激活底层连接
  useEffect(() => {
    if (!activeProfileId || !activeProfile) {
      transportManager.deactivate();
      return;
    }
    if (transportManager.getActiveProfile()?.id === activeProfile.id) {
      return;
    }
    void useHostStore
      .getState()
      .connectActiveProfile()
      .catch(() => {
        // 连接失败状态与中文诊断已写入 useHostStore.lastError
      });
  }, [activeProfile, activeProfileId]);

  // 上报当前活跃角色卡 Presence
  useEffect(() => {
    transportManager.sendPresence(activeView === 'chat' ? activeCardId : null);
  }, [activeCardId, activeView]);

  // 前台进入聊天页时自动清理当前角色卡 UI 未读数
  useEffect(() => {
    if (
      authError ||
      activeView !== 'chat' ||
      !activeCardId ||
      transportManager.isBackground()
    ) {
      return;
    }
    void markCardAsUiRead(activeCardId);
  }, [activeCardId, activeView, authError, markCardAsUiRead]);

  return {
    triggerManualSync: () =>
      pullSyncBacklog(
        cursorInitializedRef.current ? undefined : { initializeCursorOnly: true },
      ),
    markCardAsUiRead,
  };
}
