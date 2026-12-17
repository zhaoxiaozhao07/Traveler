import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Compass } from 'lucide-react';
import {
  abortTurn,
  queryKeys,
  regenerateTurn,
  rewindCard,
  submitTurn,
} from '@/api/endpoints';
import type {
  CardRecord,
  TurnRecord,
  UserContentBlock,
} from '@/api/types';
import { toast } from '@/components/common/Toast';
import { useStreamStore } from '@/stores/useStreamStore';
import { Composer } from './Composer';
import { MessageList, type OptimisticUserMessage } from './MessageList';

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
 * - 单卡切换时干净隔离并重置局部乐观态与交互锁态，杜绝跨卡状态串台。
 */
export function ChatView({ card }: ChatViewProps) {
  const queryClient = useQueryClient();
  const cardId = card?.id ?? null;

  const stream = useStreamStore((s) =>
    cardId ? s.streamsByCard[cardId] : undefined,
  );

  // 按当前卡片维护的局部交互态
  const [optimisticMessage, setOptimisticMessage] =
    useState<OptimisticUserMessage | null>(null);
  const [submittingCardId, setSubmittingCardId] = useState<string | null>(null);
  const [regeneratingState, setRegeneratingState] = useState<{
    cardId: string;
    turnId: string | null;
  } | null>(null);
  const [rewindingCardId, setRewindingCardId] = useState<string | null>(null);
  const [rewindVersion, setRewindVersion] = useState(0);
  const [scrollTrigger, setScrollTrigger] = useState(0);

  const activeCardIdRef = useRef<string | null>(cardId);
  activeCardIdRef.current = cardId;

  // 切换角色卡时清理与旧卡绑定的局部乐观消息状态
  useEffect(() => {
    setOptimisticMessage(null);
    setScrollTrigger(0);
  }, [cardId]);

  const isSubmitting = Boolean(cardId && submittingCardId === cardId);
  const isRegenerating = Boolean(cardId && regeneratingState?.cardId === cardId);
  const isRewinding = Boolean(cardId && rewindingCardId === cardId);
  const isStreaming = Boolean(stream?.isStreaming);
  const isBusy = isSubmitting || isRegenerating || isRewinding;

  // 1. 提交用户消息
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
        submittingCardId === targetCardId ||
        regeneratingState?.cardId === targetCardId ||
        rewindingCardId === targetCardId
      ) {
        return false;
      }

      const cachedTurns = queryClient.getQueryData<TurnRecord[]>(
        queryKeys.turns(targetCardId),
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

      setSubmittingCardId(targetCardId);
      setOptimisticMessage(optMsg);
      setScrollTrigger((n) => n + 1);

      try {
        const finalTurn = await submitTurn(targetCardId, {
          content,
          force_director: forceDirector,
        });

        queryClient.setQueryData<TurnRecord[]>(
          queryKeys.turns(targetCardId),
          (prev) => upsertTurnInCache(prev, finalTurn),
        );
        useStreamStore
          .getState()
          .completeCardStream(targetCardId, finalTurn.id);

        if (activeCardIdRef.current === targetCardId) {
          setOptimisticMessage((prev) =>
            prev?.id === optMsg.id ? null : prev,
          );
        }

        void queryClient.invalidateQueries({
          queryKey: queryKeys.turns(targetCardId),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.card(targetCardId),
        });
        void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
        void queryClient.invalidateQueries({
          queryKey: ['cards', targetCardId, 'files'],
        });

        return true;
      } catch (err) {
        useStreamStore.getState().resetCardStream(targetCardId);
        if (activeCardIdRef.current === targetCardId) {
          setOptimisticMessage((prev) =>
            prev?.id === optMsg.id ? null : prev,
          );
        }
        // 即使请求报错，后端也可能已落库一条 status='error' 的轮次，刷新列表保持一致
        void queryClient.invalidateQueries({
          queryKey: queryKeys.turns(targetCardId),
        });

        const msg = err instanceof Error ? err.message : '发送消息失败';
        toast.error(msg, '消息发送失败');
        return false;
      } finally {
        setSubmittingCardId((prev) => (prev === targetCardId ? null : prev));
      }
    },
    [
      card,
      queryClient,
      regeneratingState?.cardId,
      rewindingCardId,
      submittingCardId,
    ],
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

  // 3. 重生成最新一轮（支持 main_only 与 full_turn + 可选临时引导）
  const handleRegenerate = useCallback(
    async (mode: 'main_only' | 'full_turn', hint?: string | null) => {
      if (!card) {
        return;
      }
      const targetCardId = card.id;
      if (
        submittingCardId === targetCardId ||
        regeneratingState?.cardId === targetCardId ||
        rewindingCardId === targetCardId
      ) {
        return;
      }

      const cachedTurns = queryClient.getQueryData<TurnRecord[]>(
        queryKeys.turns(targetCardId),
      );
      const latestTurnId =
        cachedTurns && cachedTurns.length > 0
          ? cachedTurns[cachedTurns.length - 1].id
          : null;

      useStreamStore.getState().resetCardStream(targetCardId);
      setRegeneratingState({ cardId: targetCardId, turnId: latestTurnId });
      setScrollTrigger((n) => n + 1);

      try {
        const regenerated = await regenerateTurn(targetCardId, {
          mode,
          hint: hint ?? null,
        });

        queryClient.setQueryData<TurnRecord[]>(
          queryKeys.turns(targetCardId),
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
        setRegeneratingState((prev) =>
          prev?.cardId === targetCardId ? null : prev,
        );
      }
    },
    [
      card,
      queryClient,
      regeneratingState?.cardId,
      rewindingCardId,
      submittingCardId,
    ],
  );

  // 4. 时空回退（Git 回档工作区 + 清理后续轮次与失效压缩）
  const handleRewind = useCallback(
    async (targetTurnIndex: number) => {
      if (!card) {
        return;
      }
      const targetCardId = card.id;
      setRewindingCardId(targetCardId);
      try {
        const result = await rewindCard(targetCardId, targetTurnIndex);
        useStreamStore.getState().resetCardStream(targetCardId);

        if (activeCardIdRef.current === targetCardId) {
          setOptimisticMessage(null);
          setRewindVersion((v) => v + 1);
        }

        // 立刻裁剪本地最新页缓存，避免界面等待 refetch 期间残留未来轮次
        queryClient.setQueryData<TurnRecord[]>(
          queryKeys.turns(targetCardId),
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
        setRewindingCardId((prev) => (prev === targetCardId ? null : prev));
      }
    },
    [card, queryClient],
  );

  if (!card) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center">
        <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)]">
          <Compass className="h-6 w-6" />
        </div>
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
      <MessageList
        card={card}
        optimisticMessage={optimisticMessage}
        isSubmitting={isSubmitting}
        isRegenerating={isRegenerating}
        regeneratingTurnId={
          isRegenerating ? regeneratingState?.turnId ?? null : null
        }
        isBusy={isBusy}
        rewindVersion={rewindVersion}
        scrollTrigger={scrollTrigger}
        onRegenerate={handleRegenerate}
        onRewind={handleRewind}
      />

      <Composer
        cardId={card.id}
        cardName={card.name}
        isStreaming={isStreaming || isSubmitting || isRegenerating}
        isBusy={isRewinding}
        onSubmit={handleSubmit}
        onAbort={handleAbort}
      />
    </section>
  );
}
