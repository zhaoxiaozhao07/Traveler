import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useNavigation, useRouter } from 'expo-router';
import { DrawerActions } from '@react-navigation/native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  abortTurn,
  listCards,
  queryKeys,
  regenerateTurn,
  rewindCard,
  selectTurnVariant,
  submitTurn,
} from '@/api/endpoints';
import type {
  CardRecord,
  RegenerateMode,
  TurnRecord,
  UserContentBlock,
} from '@/api/types';
import {
  Composer,
  MessageList,
  ModelQuickPickerSheet,
  StateBar,
  TopBar,
  type OptimisticUserMessage,
} from '@/components/chat';
import { ConfirmDialog, LoadingSpinner, toast } from '@/components/common';
import { EmptyState } from '@/components/ui';
import {
  useHostStore,
  useStateHighlightStore,
  useStreamStore,
  useUIStore,
} from '@/stores';
import { markTurnSettledLocally } from '@/stores/useStreamStore';
import { useTheme } from '@/theme';

const APP_ICON = require('../../../assets/icon.png');
const EMPTY_CARDS: CardRecord[] = [];

export interface QueuedTurnSubmission {
  content: UserContentBlock[];
  forceDirector: boolean;
  hint?: string | null;
  continueScene?: boolean;
}

function upsertTurnInCache(
  existing: TurnRecord[] | undefined,
  incoming: TurnRecord,
): TurnRecord[] {
  const list = existing ? [...existing] : [];
  const idx = list.findIndex(
    (item) =>
      item.id === incoming.id || item.turn_index === incoming.turn_index,
  );
  if (idx >= 0) {
    list[idx] = incoming;
  } else {
    list.push(incoming);
  }
  return list.sort((a, b) => a.turn_index - b.turn_index);
}

/**
 * 主对话视图页（/(drawer)/index.tsx）：
 * - 串联 TopBar、StateBar、MessageList 与 Composer；
 * - 按 cardId 严格隔离多卡并发发送、重生成与时空回退运行态，防止切卡锁态串台；
 * - 支持快捷模型选择面板、工作区跳转以及「回退至第 0 轮重新开局」。
 */
export default function ChatScreen() {
  const router = useRouter();
  const navigation = useNavigation();
  const queryClient = useQueryClient();
  const { colors } = useTheme();

  const activeProfileId = useHostStore((s) => s.activeProfileId);
  const activeCardId = useUIStore((s) => s.activeCardId);
  const pendingDeepLinkCardId = useUIStore((s) => s.pendingDeepLinkCardId);
  const setActiveView = useUIStore((s) => s.setActiveView);
  const setActiveCardId = useUIStore((s) => s.setActiveCardId);
  const consumePendingDeepLinkCardId = useUIStore(
    (s) => s.consumePendingDeepLinkCardId,
  );

  const {
    data: cardsData,
    isLoading: isLoadingCards,
    isSuccess: isCardsSuccess,
  } = useQuery({
    queryKey: queryKeys.cards,
    queryFn: listCards,
    enabled: Boolean(activeProfileId),
    staleTime: 10_000,
  });
  const cards = cardsData ?? EMPTY_CARDS;

  // 确保进入主对话页时标记当前活跃视图为 chat
  useEffect(() => {
    const unsubscribe = navigation.addListener('focus', () => {
      setActiveView('chat');
    });
    return unsubscribe;
  }, [navigation, setActiveView]);

  // 消费来自主动消息通知点击或深链的 pendingDeepLinkCardId，确保准确切换至目标角色卡
  useEffect(() => {
    if (!pendingDeepLinkCardId) {
      return;
    }
    const targetCardId = consumePendingDeepLinkCardId();
    if (targetCardId && cards.some((c) => c.id === targetCardId)) {
      setActiveCardId(targetCardId);
    }
  }, [pendingDeepLinkCardId, cards, consumePendingDeepLinkCardId, setActiveCardId]);

  // 仅在真正拉取到服务端角色卡列表后自动回退选中首卡或清空选中态，避免断网/未就绪时误重置 activeCardId
  useEffect(() => {
    if (!isCardsSuccess || !cardsData || pendingDeepLinkCardId) {
      return;
    }
    if (cardsData.length === 0) {
      if (activeCardId !== null) {
        setActiveCardId(null);
      }
      return;
    }
    if (!activeCardId || !cardsData.some((c) => c.id === activeCardId)) {
      setActiveCardId(cardsData[0].id);
    }
  }, [activeCardId, cardsData, isCardsSuccess, pendingDeepLinkCardId, setActiveCardId]);

  const activeCard = useMemo<CardRecord | null>(
    () => (activeCardId ? cards.find((c) => c.id === activeCardId) ?? null : null),
    [activeCardId, cards],
  );

  const cardId = activeCard?.id ?? null;
  const stream = useStreamStore((s) =>
    cardId ? s.streamsByCard[cardId] : undefined,
  );

  // 按 cardId 严格隔离的并发交互状态
  const [optimisticByCard, setOptimisticByCard] = useState<
    Record<string, OptimisticUserMessage>
  >({});
  const [submittingCardIds, setSubmittingCardIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [regeneratingByCard, setRegeneratingByCard] = useState<
    Record<string, string | null>
  >({});
  const [stateSettlingByCard, setStateSettlingByCard] = useState<
    Record<string, string | null>
  >({});
  const [rewindingCardIds, setRewindingCardIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [selectingVariantByCard, setSelectingVariantByCard] = useState<
    Record<string, string | null>
  >({});
  const [queuedSubmissionByCard, setQueuedSubmissionByCard] = useState<
    Record<string, QueuedTurnSubmission>
  >({});
  const [rewindVersionByCard, setRewindVersionByCard] = useState<
    Record<string, number>
  >({});
  const [scrollTrigger, setScrollTrigger] = useState(0);
  const [composerFocusTrigger, setComposerFocusTrigger] = useState(0);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [rewindZeroConfirmOpen, setRewindZeroConfirmOpen] = useState(false);

  const activeCardIdRef = useRef<string | null>(cardId);
  activeCardIdRef.current = cardId;
  const submittingRef = useRef(submittingCardIds);
  submittingRef.current = submittingCardIds;
  const regeneratingRef = useRef(regeneratingByCard);
  regeneratingRef.current = regeneratingByCard;
  const stateSettlingRef = useRef(stateSettlingByCard);
  stateSettlingRef.current = stateSettlingByCard;
  const rewindingRef = useRef(rewindingCardIds);
  rewindingRef.current = rewindingCardIds;
  const selectingVariantRef = useRef(selectingVariantByCard);
  selectingVariantRef.current = selectingVariantByCard;
  const queuedSubmissionRef = useRef(queuedSubmissionByCard);
  queuedSubmissionRef.current = queuedSubmissionByCard;

  useEffect(() => {
    setScrollTrigger(0);
  }, [cardId]);

  const optimisticMessage = cardId ? optimisticByCard[cardId] ?? null : null;
  const isSubmitting = Boolean(cardId && submittingCardIds.has(cardId));
  const isRegenerating = Boolean(cardId && cardId in regeneratingByCard);
  const isRegeneratingState = Boolean(cardId && cardId in stateSettlingByCard);
  const isSelectingVariant = Boolean(cardId && cardId in selectingVariantByCard);
  const regeneratingTurnId =
    cardId && cardId in regeneratingByCard ? regeneratingByCard[cardId] : null;
  const isRewinding = Boolean(cardId && rewindingCardIds.has(cardId));
  const rewindVersion = cardId ? rewindVersionByCard[cardId] ?? 0 : 0;
  const isStreaming = Boolean(stream?.isStreaming);
  const isSettlingOnly = Boolean(
    isStreaming && stream?.phase === 'state_settling',
  );
  const queuedSubmission = cardId ? queuedSubmissionByCard[cardId] ?? null : null;
  const isBusy =
    isSubmitting ||
    isRegenerating ||
    isRegeneratingState ||
    isRewinding ||
    isSelectingVariant;

  const handleOpenDrawer = useCallback(() => {
    navigation.dispatch(DrawerActions.openDrawer());
  }, [navigation]);

  const handleOpenWorkspace = useCallback(
    (tab?: 'state' | 'files') => {
      if (!activeCard) {
        return;
      }
      router.push({
        pathname: '/(drawer)/workspace/[cardId]' as never,
        params: (tab ? { cardId: activeCard.id, tab } : { cardId: activeCard.id }) as never,
      });
    },
    [activeCard, router],
  );

  const handleOpenCardSettings = useCallback(() => {
    if (!activeCard) {
      return;
    }
    router.push({
      pathname: '/(drawer)/card-settings/[cardId]' as never,
      params: { cardId: activeCard.id } as never,
    });
  }, [activeCard, router]);

  // 按指定 cardId 独立执行用户回合提交（亦供状态结算完毕后自动派发排队消息复用）
  const executeSubmitForCard = useCallback(
    async (
      targetCardId: string,
      payload: QueuedTurnSubmission,
    ): Promise<boolean> => {
      if (
        submittingRef.current.has(targetCardId) ||
        targetCardId in regeneratingRef.current ||
        targetCardId in stateSettlingRef.current ||
        rewindingRef.current.has(targetCardId) ||
        targetCardId in selectingVariantRef.current
      ) {
        return false;
      }

      const debugMode = useUIStore.getState().directorDebugMode;
      const cachedTurns = queryClient.getQueryData<TurnRecord[]>(
        queryKeys.turns(targetCardId, debugMode),
      );
      const prevMaxTurnIndex =
        cachedTurns && cachedTurns.length > 0
          ? cachedTurns[cachedTurns.length - 1].turn_index
          : 0;

      const optMsg: OptimisticUserMessage = {
        id: `optimistic-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        content: payload.content,
        createdAt: Math.floor(Date.now() / 1000),
        prevMaxTurnIndex,
      };

      setSubmittingCardIds((prev) => {
        const next = new Set(prev);
        next.add(targetCardId);
        return next;
      });
      setOptimisticByCard((prev) => ({ ...prev, [targetCardId]: optMsg }));
      if (activeCardIdRef.current === targetCardId) {
        setScrollTrigger((n) => n + 1);
      }

      try {
        const finalTurn = await submitTurn(
          targetCardId,
          {
            content: payload.content,
            force_director: payload.forceDirector,
            hint: payload.hint ?? null,
            continue_scene: Boolean(payload.continueScene),
          },
          undefined,
          { debug: debugMode },
        );

        const activeDebugMode = useUIStore.getState().directorDebugMode;
        queryClient.setQueryData<TurnRecord[]>(
          queryKeys.turns(targetCardId, debugMode),
          (prev) => upsertTurnInCache(prev, finalTurn),
        );
        if (activeDebugMode === debugMode) {
          markTurnSettledLocally(targetCardId, finalTurn.id);
        }
        useStreamStore
          .getState()
          .completeCardStream(targetCardId, finalTurn.id);

        setOptimisticByCard((prev) => {
          if (prev[targetCardId]?.id !== optMsg.id) {
            return prev;
          }
          const next = { ...prev };
          delete next[targetCardId];
          return next;
        });

        if (activeDebugMode !== debugMode) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.turns(targetCardId, activeDebugMode),
          });
        } else {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.turns(targetCardId, !debugMode),
            refetchType: 'none',
          });
        }
        void queryClient.invalidateQueries({
          queryKey: queryKeys.card(targetCardId),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.cardStatePrefix(targetCardId),
        });
        void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
        void queryClient.invalidateQueries({
          queryKey: ['cards', targetCardId, 'files'],
        });
        return true;
      } catch (err) {
        useStreamStore.getState().resetCardStream(targetCardId);
        setOptimisticByCard((prev) => {
          if (prev[targetCardId]?.id !== optMsg.id) {
            return prev;
          }
          const next = { ...prev };
          delete next[targetCardId];
          return next;
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.turns(targetCardId),
        });
        toast.error(err instanceof Error ? err.message : '发送消息失败');
        return false;
      } finally {
        setSubmittingCardIds((prev) => {
          if (!prev.has(targetCardId)) {
            return prev;
          }
          const next = new Set(prev);
          next.delete(targetCardId);
          return next;
        });
      }
    },
    [queryClient],
  );

  // 1. 提交用户消息（支持状态结算期单槽预发排队）
  const handleSubmit = useCallback(
    async (payload: QueuedTurnSubmission): Promise<boolean> => {
      if (!activeCard) {
        return false;
      }
      const targetCardId = activeCard.id;
      const cardStream = useStreamStore.getState().streamsByCard[targetCardId];
      const canQueueDuringSettling =
        cardStream?.isStreaming &&
        cardStream.phase === 'state_settling' &&
        !(targetCardId in regeneratingRef.current) &&
        !(targetCardId in stateSettlingRef.current) &&
        !rewindingRef.current.has(targetCardId) &&
        !(targetCardId in selectingVariantRef.current);

      if (
        (submittingRef.current.has(targetCardId) || cardStream?.isStreaming) &&
        canQueueDuringSettling
      ) {
        if (targetCardId in queuedSubmissionRef.current) {
          toast.info('已有 1 条待发消息正在排队，请等待本轮状态结算完成');
          return false;
        }
        setQueuedSubmissionByCard((prev) => ({
          ...prev,
          [targetCardId]: payload,
        }));
        return true;
      }

      return executeSubmitForCard(targetCardId, payload);
    },
    [activeCard, executeSubmitForCard],
  );

  // 撤回排队待发消息并无损回填至草稿框
  const handleCancelQueuedSubmission = useCallback(() => {
    if (!activeCard) {
      return;
    }
    const targetCardId = activeCard.id;
    const queued = queuedSubmissionRef.current[targetCardId];
    if (!queued) {
      return;
    }
    setQueuedSubmissionByCard((prev) => {
      const next = { ...prev };
      delete next[targetCardId];
      return next;
    });
    const textParts = queued.content
      .filter((b): b is Extract<UserContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text);
    const restoredText = textParts.join('\n').trim();
    const currentDraft = useUIStore.getState().draftsByCard[targetCardId];
    if (
      (restoredText || queued.forceDirector || queued.hint) &&
      !currentDraft?.text?.trim()
    ) {
      useUIStore.getState().setCardDraft(targetCardId, {
        text: restoredText,
        forceDirector: queued.forceDirector,
        directorHint: queued.hint ?? '',
      });
      if (activeCardIdRef.current === targetCardId) {
        setComposerFocusTrigger((n) => n + 1);
      }
    }
  }, [activeCard]);

  // 上一轮状态结算收尾后自动派发单槽排队中的下一轮消息
  useEffect(() => {
    const queuedEntries = Object.entries(queuedSubmissionByCard);
    if (queuedEntries.length === 0) {
      return;
    }
    const streamsMap = useStreamStore.getState().streamsByCard;
    for (const [qCardId, payload] of queuedEntries) {
      const stillBusy =
        submittingCardIds.has(qCardId) ||
        qCardId in regeneratingByCard ||
        qCardId in stateSettlingByCard ||
        rewindingCardIds.has(qCardId) ||
        qCardId in selectingVariantByCard ||
        Boolean(streamsMap[qCardId]?.isStreaming);
      if (!stillBusy) {
        setQueuedSubmissionByCard((prev) => {
          if (!(qCardId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[qCardId];
          return next;
        });
        void executeSubmitForCard(qCardId, payload);
      }
    }
  }, [
    executeSubmitForCard,
    queuedSubmissionByCard,
    regeneratingByCard,
    rewindingCardIds,
    selectingVariantByCard,
    stateSettlingByCard,
    submittingCardIds,
    stream?.isStreaming,
  ]);

  // 2. 中断流式生成
  const handleAbort = useCallback(async () => {
    if (!activeCard) {
      return;
    }
    const targetCardId = activeCard.id;
    try {
      const res = await abortTurn(targetCardId);
      if (res.aborted) {
        toast.info('已发送停止指令，正在收尾当前回复');
      } else {
        useStreamStore.getState().resetCardStream(targetCardId);
        void queryClient.invalidateQueries({
          queryKey: queryKeys.turns(targetCardId),
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '停止生成失败');
    }
  }, [activeCard, queryClient]);

  // 3. 重生成最新一轮（支持 main_only / full_turn / state_only）
  const handleRegenerate = useCallback(
    async (mode: RegenerateMode, hint?: string | null) => {
      if (!activeCard) {
        return;
      }
      const targetCardId = activeCard.id;
      if (
        submittingRef.current.has(targetCardId) ||
        targetCardId in regeneratingRef.current ||
        targetCardId in stateSettlingRef.current ||
        rewindingRef.current.has(targetCardId)
      ) {
        return;
      }

      const debugMode = useUIStore.getState().directorDebugMode;
      const cachedTurns = queryClient.getQueryData<TurnRecord[]>(
        queryKeys.turns(targetCardId, debugMode),
      );
      const latestTurnId =
        cachedTurns && cachedTurns.length > 0
          ? cachedTurns[cachedTurns.length - 1].id
          : null;

      // state_only 模式保留当前角色回复正文不变，不重置流式缓存与滚动位置
      if (mode === 'state_only') {
        setStateSettlingByCard((prev) => ({
          ...prev,
          [targetCardId]: latestTurnId,
        }));
        try {
          const regenerated = await regenerateTurn(
            targetCardId,
            {
              mode,
              hint: hint ?? null,
            },
            undefined,
            { debug: debugMode },
          );
          const activeDebugMode = useUIStore.getState().directorDebugMode;
          queryClient.setQueryData<TurnRecord[]>(
            queryKeys.turns(targetCardId, debugMode),
            (prev) => upsertTurnInCache(prev, regenerated),
          );
          if (activeDebugMode === debugMode) {
            markTurnSettledLocally(targetCardId, regenerated.id);
          }
          if (activeDebugMode !== debugMode) {
            void queryClient.invalidateQueries({
              queryKey: queryKeys.turns(targetCardId, activeDebugMode),
            });
          } else {
            void queryClient.invalidateQueries({
              queryKey: queryKeys.turns(targetCardId, !debugMode),
              refetchType: 'none',
            });
          }
          void queryClient.invalidateQueries({
            queryKey: queryKeys.cardStatePrefix(targetCardId),
          });
          const hasStateError = (regenerated.tool_trace ?? []).some(
            (entry) =>
              typeof entry === 'object' &&
              entry !== null &&
              'type' in entry &&
              entry.type === 'state_error',
          );
          if (hasStateError) {
            toast.error('状态师重新结算失败，请检查状态槽位模型或稍后重试');
          } else {
            const count = regenerated.state_patches?.length ?? 0;
            toast.success(
              count > 0
                ? `状态师已重新结算（更新 ${count} 项状态）`
                : '状态师已完成复核（本轮无状态变动）',
            );
          }
        } catch (err) {
          toast.error(err instanceof Error ? err.message : '重跑状态师失败');
        } finally {
          setStateSettlingByCard((prev) => {
            if (!(targetCardId in prev)) {
              return prev;
            }
            const next = { ...prev };
            delete next[targetCardId];
            return next;
          });
        }
        return;
      }

      useStreamStore.getState().resetCardStream(targetCardId);
      setRegeneratingByCard((prev) => ({
        ...prev,
        [targetCardId]: latestTurnId,
      }));
      if (activeCardIdRef.current === targetCardId) {
        setScrollTrigger((n) => n + 1);
      }

      try {
        const regenerated = await regenerateTurn(
          targetCardId,
          {
            mode,
            hint: hint ?? null,
          },
          undefined,
          { debug: debugMode },
        );

        const activeDebugMode = useUIStore.getState().directorDebugMode;
        queryClient.setQueryData<TurnRecord[]>(
          queryKeys.turns(targetCardId, debugMode),
          (prev) => upsertTurnInCache(prev, regenerated),
        );
        if (activeDebugMode === debugMode) {
          markTurnSettledLocally(targetCardId, regenerated.id);
        }
        useStreamStore
          .getState()
          .completeCardStream(targetCardId, regenerated.id);

        if (activeDebugMode !== debugMode) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.turns(targetCardId, activeDebugMode),
          });
        } else {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.turns(targetCardId, !debugMode),
            refetchType: 'none',
          });
        }
        void queryClient.invalidateQueries({
          queryKey: queryKeys.card(targetCardId),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.cardStatePrefix(targetCardId),
        });
        void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
        void queryClient.invalidateQueries({
          queryKey: ['cards', targetCardId, 'files'],
        });
        void queryClient.invalidateQueries({
          queryKey: ['cards', targetCardId, 'fileContent'],
        });
      } catch (err) {
        useStreamStore.getState().resetCardStream(targetCardId);
        void queryClient.invalidateQueries({
          queryKey: queryKeys.turns(targetCardId),
        });
        toast.error(err instanceof Error ? err.message : '重生成失败');
      } finally {
        setRegeneratingByCard((prev) => {
          if (!(targetCardId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[targetCardId];
          return next;
        });
      }
    },
    [activeCard, queryClient],
  );

  // 4. 时空回退（含回退至第 0 轮重新开局）
  const handleRewind = useCallback(
    async (targetTurnIndex: number) => {
      if (!activeCard) {
        return;
      }
      const targetCardId = activeCard.id;
      setRewindingCardIds((prev) => {
        const next = new Set(prev);
        next.add(targetCardId);
        return next;
      });

      try {
        const result = await rewindCard(targetCardId, targetTurnIndex);
        useStreamStore.getState().resetCardStream(targetCardId);
        useStateHighlightStore.getState().clearCardHighlights(targetCardId);

        setOptimisticByCard((prev) => {
          if (!(targetCardId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[targetCardId];
          return next;
        });
        setQueuedSubmissionByCard((prev) => {
          if (!(targetCardId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[targetCardId];
          return next;
        });
        setRewindVersionByCard((prev) => ({
          ...prev,
          [targetCardId]: (prev[targetCardId] ?? 0) + 1,
        }));

        queryClient.setQueriesData<TurnRecord[]>(
          { queryKey: queryKeys.turns(targetCardId) },
          (prev) =>
            prev
              ? prev.filter((item) => item.turn_index <= targetTurnIndex)
              : prev,
        );

        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.turns(targetCardId),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.card(targetCardId),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.cardStatePrefix(targetCardId),
          }),
          queryClient.invalidateQueries({ queryKey: queryKeys.cards }),
          queryClient.invalidateQueries({
            queryKey: ['cards', targetCardId, 'files'],
          }),
          queryClient.invalidateQueries({
            queryKey: ['cards', targetCardId, 'fileContent'],
          }),
          queryClient.invalidateQueries({ queryKey: ['jobs'] }),
        ]);

        const shortSha = result.commit_sha
          ? result.commit_sha.slice(0, 7)
          : '';
        if (targetTurnIndex === 0) {
          toast.success('已回退至第 0 轮重新开局，初始开场白已自动保留');
        } else {
          toast.success(
            shortSha
              ? `已回退至第 ${targetTurnIndex} 轮（快照 ${shortSha}）`
              : `已回退至第 ${targetTurnIndex} 轮，工作区已同步回档`,
          );
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : '时空回退失败');
        throw err;
      } finally {
        setRewindingCardIds((prev) => {
          if (!prev.has(targetCardId)) {
            return prev;
          }
          const next = new Set(prev);
          next.delete(targetCardId);
          return next;
        });
      }
    },
    [activeCard, queryClient],
  );

  // 切换最新轮重生成候选版本（同步还原对应 Git 状态与世界书快照）
  const handleSelectVariant = useCallback(
    async (turnId: string, variantIndex: number) => {
      if (!activeCard) {
        return;
      }
      const targetCardId = activeCard.id;
      if (
        submittingRef.current.has(targetCardId) ||
        targetCardId in regeneratingRef.current ||
        targetCardId in stateSettlingRef.current ||
        rewindingRef.current.has(targetCardId) ||
        targetCardId in selectingVariantRef.current
      ) {
        return;
      }

      const debugMode = useUIStore.getState().directorDebugMode;
      setSelectingVariantByCard((prev) => ({
        ...prev,
        [targetCardId]: turnId,
      }));
      try {
        const switched = await selectTurnVariant(
          targetCardId,
          turnId,
          variantIndex,
          debugMode,
        );
        const activeDebugMode = useUIStore.getState().directorDebugMode;
        queryClient.setQueryData<TurnRecord[]>(
          queryKeys.turns(targetCardId, debugMode),
          (prev) => upsertTurnInCache(prev, switched),
        );
        if (activeDebugMode === debugMode) {
          markTurnSettledLocally(targetCardId, switched.id);
        }
        useStateHighlightStore.getState().clearCardHighlights(targetCardId);
        if (activeDebugMode !== debugMode) {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.turns(targetCardId, activeDebugMode),
          });
        } else {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.turns(targetCardId, !debugMode),
            refetchType: 'none',
          });
        }
        void queryClient.invalidateQueries({
          queryKey: queryKeys.card(targetCardId),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.cardStatePrefix(targetCardId),
        });
        void queryClient.invalidateQueries({
          queryKey: ['cards', targetCardId, 'files'],
        });
        void queryClient.invalidateQueries({
          queryKey: ['cards', targetCardId, 'fileContent'],
        });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : '切换回复版本失败');
      } finally {
        setSelectingVariantByCard((prev) => {
          if (!(targetCardId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[targetCardId];
          return next;
        });
      }
    },
    [activeCard, queryClient],
  );

  // 回退至目标轮次并将本轮用户输入回填至输入框
  const handleRewindAndEdit = useCallback(
    async (targetTurnIndex: number, originalText: string) => {
      if (!activeCard) {
        return;
      }
      const targetCardId = activeCard.id;
      await handleRewind(targetTurnIndex);
      useUIStore.getState().setCardDraft(targetCardId, { text: originalText });
      if (activeCardIdRef.current === targetCardId) {
        setComposerFocusTrigger((n) => n + 1);
      }
    },
    [activeCard, handleRewind],
  );

  return (
    <View
      testID="chat-screen"
      style={[styles.screen, { backgroundColor: colors.background }]}
    >
      <TopBar
        activeCard={activeCard}
        isBusy={isBusy || isStreaming}
        onOpenDrawer={handleOpenDrawer}
        onOpenWorkspace={() => handleOpenWorkspace()}
        onOpenModelPicker={() => setModelPickerOpen(true)}
        onOpenCardSettings={handleOpenCardSettings}
        onRequestRewindToZero={() => setRewindZeroConfirmOpen(true)}
      />

      {isLoadingCards && !activeCard ? (
        <LoadingSpinner fullScreen label="正在连接后端并载入角色卡..." />
      ) : !activeCard ? (
        <View style={styles.emptyWrap}>
          <EmptyState
            icon={
              <Image
                source={APP_ICON}
                style={styles.emptyBrandIcon}
                resizeMode="cover"
              />
            }
            title="欢迎使用 Traveler"
            description="请打开左侧抽屉选择角色卡开始对话，或使用构建师导入/创建你的第一张角色卡。"
            actionLabel="打开角色列表"
            onAction={handleOpenDrawer}
          />
        </View>
      ) : (
        <>
          <StateBar
            card={activeCard}
            onOpenStateWorkspace={() => handleOpenWorkspace('state')}
          />

          <KeyboardAvoidingView
            behavior="padding"
            style={styles.chatBody}
          >
            <MessageList
              card={activeCard}
              optimisticMessage={optimisticMessage}
              isSubmitting={isSubmitting}
              isRegenerating={isRegenerating}
              isRegeneratingState={isRegeneratingState}
              isSelectingVariant={isSelectingVariant}
              regeneratingTurnId={regeneratingTurnId}
              isBusy={isBusy}
              rewindVersion={rewindVersion}
              scrollTrigger={scrollTrigger}
              onRegenerate={handleRegenerate}
              onSelectVariant={handleSelectVariant}
              onRewind={handleRewind}
              onRewindAndEdit={handleRewindAndEdit}
            />

            <Composer
              cardId={activeCard.id}
              cardName={
                activeCard.role_contract?.cast?.find(
                  (m) => m.id === activeCard.role_contract?.narrative?.viewpoint_character_id,
                )?.name ?? activeCard.name
              }
              isStreaming={
                isSettlingOnly && !isRegenerating && !queuedSubmission
                  ? false
                  : isStreaming || isSubmitting || isRegenerating
              }
              isBusy={
                isRewinding ||
                isRegeneratingState ||
                isSelectingVariant ||
                Boolean(queuedSubmission)
              }
              isStateSettling={isSettlingOnly}
              queuedSubmission={queuedSubmission}
              onCancelQueued={handleCancelQueuedSubmission}
              playerAssistEnabled={Boolean(
                activeCard.player_assist_config?.enabled,
              )}
              playerAssistConfig={activeCard.player_assist_config}
              imageGenConfig={activeCard.image_gen_config}
              focusTrigger={composerFocusTrigger}
              onSubmit={handleSubmit}
              onAbort={handleAbort}
              onOpenModelPicker={() => setModelPickerOpen(true)}
            />
          </KeyboardAvoidingView>

          {/* 快捷主模型切换抽屉 */}
          <ModelQuickPickerSheet
            visible={modelPickerOpen}
            onClose={() => setModelPickerOpen(false)}
            cardId={activeCard.id}
            cardName={activeCard.name}
            onOpenGlobalSettings={() => router.navigate('/(drawer)/settings' as never)}
          />

          {/* 回退至第 0 轮重新开局二次确认 */}
          <ConfirmDialog
            testID="chat-rewind-zero-dialog"
            visible={rewindZeroConfirmOpen}
            title="确认回退至第 0 轮重新开局？"
            description="将清除当前角色卡的全部历史对话、记忆更新与状态变动，通过 Git 同步回档至初始状态，并自动保留默认开场白（initial_greeting）。此操作不可撤销。"
            confirmLabel="确认重新开局"
            destructive
            loading={isRewinding}
            onCancel={() => setRewindZeroConfirmOpen(false)}
            onConfirm={() => {
              void handleRewind(0)
                .then(() => setRewindZeroConfirmOpen(false))
                .catch(() => {});
            }}
          />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  chatBody: {
    flex: 1,
  },
  emptyWrap: {
    flex: 1,
    justifyContent: 'center',
  },
  emptyBrandIcon: {
    width: 48,
    height: 48,
    borderRadius: 12,
  },
});
