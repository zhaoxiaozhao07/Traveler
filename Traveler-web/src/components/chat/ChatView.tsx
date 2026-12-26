import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  abortTurn,
  queryKeys,
  regenerateTurn,
  rewindCard,
  submitTurn,
} from '@/api/endpoints';
import type {
  CardRecord,
  RegenerateMode,
  TurnRecord,
  UserContentBlock,
} from '@/api/types';
import { toast } from '@/components/common/Toast';
import { useStateHighlightStore } from '@/stores/useStateHighlightStore';
import { useStreamStore } from '@/stores/useStreamStore';
import { useUIStore } from '@/stores/useUIStore';
import { Composer } from './Composer';
import { MessageList, type OptimisticUserMessage } from './MessageList';
import { StateBar } from './StateBar';

/**
 * 将新完成或重生成的轮次记录平滑合入 TanStack Query 最新页缓存（按 id 或 turn_index 去重替换）。
 */
function upsertTurnInCache(
  existing: TurnRecord[] | undefined,
  incoming: TurnRecord,
): TurnRecord[] {
  const list = existing ? [...existing] : [];
  const idx = list.findIndex(
    (item) => item.id === incoming.id || item.turn_index === incoming.turn_index,
  );
  if (idx >= 0) {
    list[idx] = incoming;
  } else {
    list.push(incoming);
  }
  return list.sort((a, b) => a.turn_index - b.turn_index);
}

export interface ChatViewProps {
  /** 当前选中的角色卡（未选择任何角色卡时为 null） */
  card: CardRecord | null;
}

/**
 * 主对话视图装配入口：
 * - 串联 MessageList 与 Composer，统一编排提交消息、中断、重生成（main_only / full_turn）与 Git 回退流程；
 * - 使用按卡隔离的 Set<string> 与 Map 记录多卡并发提交、重生成、回退与乐观消息态，杜绝切卡并发时锁态互覆与串台。
 */
export function ChatView({ card }: ChatViewProps) {
  const queryClient = useQueryClient();
  const cardId = card?.id ?? null;

  const stream = useStreamStore((s) =>
    cardId ? s.streamsByCard[cardId] : undefined,
  );

  // 按 cardId 严格隔离的多卡并发交互状态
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
  const [rewindVersionByCard, setRewindVersionByCard] = useState<
    Record<string, number>
  >({});
  const [scrollTrigger, setScrollTrigger] = useState(0);
  const [composerFocusTrigger, setComposerFocusTrigger] = useState(0);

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

  // 切换角色卡时复位滚动触发计数
  useEffect(() => {
    setScrollTrigger(0);
  }, [cardId]);

  const optimisticMessage = cardId ? optimisticByCard[cardId] ?? null : null;
  const isSubmitting = Boolean(cardId && submittingCardIds.has(cardId));
  const isRegenerating = Boolean(cardId && cardId in regeneratingByCard);
  const isRegeneratingState = Boolean(cardId && cardId in stateSettlingByCard);
  const regeneratingTurnId =
    cardId && cardId in regeneratingByCard ? regeneratingByCard[cardId] : null;
  const isRewinding = Boolean(cardId && rewindingCardIds.has(cardId));
  const rewindVersion = cardId ? rewindVersionByCard[cardId] ?? 0 : 0;
  const isStreaming = Boolean(stream?.isStreaming);
  const isBusy = isSubmitting || isRegenerating || isRegeneratingState || isRewinding;

  // 1. 提交用户消息（支持多卡各自独立并行发送）
  const handleSubmit = useCallback(
    async ({
      content,
      forceDirector,
    }: {
      content: UserContentBlock[];
      forceDirector: boolean;
    }): Promise<boolean> => {
      if (!card) {
        return false;
      }
      const targetCardId = card.id;
      if (
        submittingRef.current.has(targetCardId) ||
        targetCardId in regeneratingRef.current ||
        targetCardId in stateSettlingRef.current ||
        rewindingRef.current.has(targetCardId)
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
        content,
        createdAt: Math.floor(Date.now() / 1000),
        prevMaxTurnIndex,
      };

      setSubmittingCardIds((prev) => {
        const next = new Set(prev);
        next.add(targetCardId);
        return next;
      });
      setOptimisticByCard((prev) => ({
        ...prev,
        [targetCardId]: optMsg,
      }));
      if (activeCardIdRef.current === targetCardId) {
        setScrollTrigger((n) => n + 1);
      }

      try {
        const finalTurn = await submitTurn(targetCardId, {
          content,
          force_director: forceDirector,
        });

        const activeDebugMode = useUIStore.getState().directorDebugMode;
        queryClient.setQueryData<TurnRecord[]>(
          queryKeys.turns(targetCardId, activeDebugMode),
          (prev) => upsertTurnInCache(prev, finalTurn),
        );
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

        void queryClient.invalidateQueries({
          queryKey: queryKeys.turns(targetCardId),
        });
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
        // 即使请求报错，后端也可能已落库一条 status='error' 的轮次，刷新列表保持一致
        void queryClient.invalidateQueries({
          queryKey: queryKeys.turns(targetCardId),
        });

        const msg = err instanceof Error ? err.message : '发送消息失败';
        toast.error(msg, '消息发送失败');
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
    [card, queryClient],
  );

  // 2. 中断当前流式生成
  const handleAbort = useCallback(async () => {
    if (!card) {
      return;
    }
    const targetCardId = card.id;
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
      const msg = err instanceof Error ? err.message : '中断请求失败';
      toast.error(msg, '停止生成失败');
    }
  }, [card, queryClient]);

  // 3. 重生成最新一轮（支持 main_only、full_turn 与 state_only 仅重跑状态师）
  const handleRegenerate = useCallback(
    async (mode: RegenerateMode, hint?: string | null) => {
      if (!card) {
        return;
      }
      const targetCardId = card.id;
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

      // state_only 模式保留当前角色回复正文不动，绝不触发流式空占位闪烁或强制滚屏
      if (mode === 'state_only') {
        setStateSettlingByCard((prev) => ({
          ...prev,
          [targetCardId]: latestTurnId,
        }));
        try {
          const regenerated = await regenerateTurn(targetCardId, {
            mode,
            hint: hint ?? null,
          });
          const activeDebugMode = useUIStore.getState().directorDebugMode;
          queryClient.setQueryData<TurnRecord[]>(
            queryKeys.turns(targetCardId, activeDebugMode),
            (prev) => upsertTurnInCache(prev, regenerated),
          );
          void queryClient.invalidateQueries({
            queryKey: queryKeys.turns(targetCardId),
          });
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
          const msg = err instanceof Error ? err.message : '重跑状态师失败';
          toast.error(msg, '重跑状态师失败');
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
        const regenerated = await regenerateTurn(targetCardId, {
          mode,
          hint: hint ?? null,
        });

        const activeDebugMode = useUIStore.getState().directorDebugMode;
        queryClient.setQueryData<TurnRecord[]>(
          queryKeys.turns(targetCardId, activeDebugMode),
          (prev) => upsertTurnInCache(prev, regenerated),
        );
        useStreamStore
          .getState()
          .completeCardStream(targetCardId, regenerated.id);

        void queryClient.invalidateQueries({
          queryKey: queryKeys.turns(targetCardId),
        });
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
        const msg = err instanceof Error ? err.message : '重生成失败';
        toast.error(msg, '重生成失败');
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
    [card, queryClient],
  );

  // 4. 时空回退（Git 回档工作区 + 清理后续轮次与失效压缩）
  const handleRewind = useCallback(
    async (targetTurnIndex: number) => {
      if (!card) {
        return;
      }
      const targetCardId = card.id;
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
        setRewindVersionByCard((prev) => ({
          ...prev,
          [targetCardId]: (prev[targetCardId] ?? 0) + 1,
        }));

        // 立刻裁剪本地普通与调试两个分支的最新页缓存，避免界面等待 refetch 期间残留未来轮次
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
        toast.success(
          shortSha
            ? `已回退至第 ${targetTurnIndex} 轮，工作区已同步回档至 ${shortSha}`
            : `已回退至第 ${targetTurnIndex} 轮，工作区记忆与世界书已同步回档`,
          '时空回退完成',
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : '回退失败';
        toast.error(msg, '时空回退失败');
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
    [card, queryClient],
  );

  // 5. 回退到指定轮次并把原用户输入回填到输入框继续编辑
  const handleRewindAndEdit = useCallback(
    async (targetTurnIndex: number, originalText: string) => {
      if (!card) {
        return;
      }
      const targetCardId = card.id;
      await handleRewind(targetTurnIndex);
      useUIStore.getState().setCardDraft(targetCardId, { text: originalText });
      if (activeCardIdRef.current === targetCardId) {
        setComposerFocusTrigger((n) => n + 1);
      }
    },
    [card, handleRewind],
  );

  if (!card) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center">
        <img
          src="/icon.png"
          alt="Traveler"
          className="mb-4 h-14 w-14 rounded-2xl object-cover shadow-sm ring-1 ring-[var(--border-subtle)]"
        />
        <h2 className="text-lg font-semibold text-[var(--text-primary)]">
          欢迎使用 Traveler
        </h2>
        <p className="mt-2 max-w-sm text-sm leading-relaxed text-[var(--text-secondary)]">
          请在左侧选择一张角色卡开始对话，或点击「扫描新卡」从后端工作区同步角色。
        </p>
      </div>
    );
  }

  return (
    <section
      aria-label={`${card.name} 对话视图`}
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]"
    >
      <StateBar card={card} />

      <MessageList
        card={card}
        optimisticMessage={optimisticMessage}
        isSubmitting={isSubmitting}
        isRegenerating={isRegenerating}
        isRegeneratingState={isRegeneratingState}
        regeneratingTurnId={regeneratingTurnId}
        isBusy={isBusy}
        rewindVersion={rewindVersion}
        scrollTrigger={scrollTrigger}
        onRegenerate={handleRegenerate}
        onRewind={handleRewind}
        onRewindAndEdit={handleRewindAndEdit}
      />

      <Composer
        cardId={card.id}
        cardName={card.role_contract.cast.find((m) => m.id === card.role_contract.narrative.viewpoint_character_id)?.name ?? card.name}
        isStreaming={isStreaming || isSubmitting || isRegenerating}
        isBusy={isRewinding || isRegeneratingState}
        playerAssistEnabled={Boolean(card.player_assist_config?.enabled)}
        playerAssistConfig={card.player_assist_config}
        imageGenConfig={card.image_gen_config}
        focusTrigger={composerFocusTrigger}
        onSubmit={handleSubmit}
        onAbort={handleAbort}
      />
    </section>
  );
}
