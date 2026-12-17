import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowDown,
  Loader2,
  MessageSquare,
  RefreshCw,
} from 'lucide-react';
import { listTurns, queryKeys } from '@/api/endpoints';
import type {
  CardRecord,
  TurnRecord,
  UserContentBlock,
} from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { useAutoScroll } from '@/hooks/useAutoScroll';
import { cn, getInitials } from '@/lib/utils';
import {
  useStreamStore,
  type CardStreamState,
} from '@/stores/useStreamStore';
import { AssistantTurn } from './AssistantTurn';
import { UserBubble } from './UserBubble';

const PAGE_SIZE = 50;

export interface OptimisticUserMessage {
  id: string;
  content: UserContentBlock[];
  createdAt: number;
  /** 发送前列表已知的最大 turn_index，用于在 WS 抢先刷新持久化记录时无缝去重 */
  prevMaxTurnIndex: number;
}

export interface MessageListProps {
  /** 当前活跃角色卡 */
  card: CardRecord;
  /** 用户刚提交但尚未落库的乐观消息气泡 */
  optimisticMessage: OptimisticUserMessage | null;
  /** 是否正处于发送新消息等待响应中 */
  isSubmitting: boolean;
  /** 是否正处于重生成执行中 */
  isRegenerating: boolean;
  /** 正在原地重生成的目标轮次 ID */
  regeneratingTurnId?: string | null;
  /** 当前卡是否忙碌（发送/重生成/回退中） */
  isBusy: boolean;
  /** 回退版本号（递增时主动清空已加载的更早历史分页） */
  rewindVersion: number;
  /** 强制平滑滚动到底部的触发计数（例如刚发送新消息） */
  scrollTrigger: number;
  /** 重生成回调 */
  onRegenerate: (
    mode: 'main_only' | 'full_turn',
    hint?: string | null,
  ) => Promise<void>;
  /** 回退回调 */
  onRewind: (turnIndex: number) => Promise<void>;
  className?: string;
}

interface PendingScrollAnchor {
  prevScrollHeight: number;
  prevScrollTop: number;
}

function createPendingStreamPlaceholder(cardId: string): CardStreamState {
  return {
    cardId,
    phase: null,
    turnId: null,
    thinkingText: '',
    responseText: '',
    thinkingStartedAt: null,
    thinkingDurationMs: null,
    tools: [],
    isStreaming: true,
    updatedAt: Date.now(),
  };
}

/**
 * 对话列表、分页加载与智能滚动容器：
 * - 居中 max-w-[820px] 高留白文档流；
 * - 初始拉取最新 50 条，上滑触顶自动加载更早历史并补偿 scrollHeight 保持锚点不跳动；
 * - 复用 useAutoScroll 智能贴底与底部「回到底部」悬浮按钮；
 * - 无缝衔接乐观用户气泡、实时流式状态与持久化记录，杜绝重复渲染。
 */
export function MessageList({
  card,
  optimisticMessage,
  isSubmitting,
  isRegenerating,
  regeneratingTurnId = null,
  isBusy,
  rewindVersion,
  scrollTrigger,
  onRegenerate,
  onRewind,
  className,
}: MessageListProps) {
  const stream = useStreamStore((s) => s.streamsByCard[card.id]);

  // 拉取最新一页（50 条）持久化对话轮次
  const {
    data: latestTurns = [],
    isLoading: isLoadingLatest,
    isError: isLatestError,
    error: latestError,
    refetch: refetchLatest,
  } = useQuery({
    queryKey: queryKeys.turns(card.id),
    queryFn: () => listTurns(card.id, { limit: PAGE_SIZE }),
    staleTime: 10_000,
  });

  // 更早历史分页状态（按 card.id 与 rewindVersion 隔离重置）
  const [olderTurns, setOlderTurns] = useState<TurnRecord[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = useState(true);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);

  const initialScrolledCardRef = useRef<string | null>(null);
  const loadingOlderRef = useRef(false);
  const pendingAnchorRef = useRef<PendingScrollAnchor | null>(null);

  // 切换角色卡或执行回退后重置更早分页状态
  useEffect(() => {
    setOlderTurns([]);
    setHasMoreOlder(true);
    setIsLoadingOlder(false);
    setOlderError(null);
    loadingOlderRef.current = false;
    pendingAnchorRef.current = null;
  }, [card.id, rewindVersion]);

  // 切换角色卡时重置首次贴底标记
  useEffect(() => {
    initialScrolledCardRef.current = null;
  }, [card.id]);

  // 根据首次拉回的最新页条数判断是否还有更早历史
  useEffect(() => {
    if (isLoadingLatest) {
      return;
    }
    if (olderTurns.length === 0 && latestTurns.length < PAGE_SIZE) {
      setHasMoreOlder(false);
    }
  }, [isLoadingLatest, latestTurns.length, olderTurns.length]);

  // 合并更早历史与最新页：按 id 去重（优先保留最新页快照），过滤外部回退残留并按 turn_index 严格升序
  const mergedTurns = useMemo<TurnRecord[]>(() => {
    if (latestTurns.length === 0 && olderTurns.length === 0) {
      return [];
    }

    const maxLatestIndex =
      latestTurns.length > 0
        ? latestTurns[latestTurns.length - 1].turn_index
        : null;

    const byId = new Map<string, TurnRecord>();
    if (maxLatestIndex !== null) {
      for (const turn of olderTurns) {
        if (turn.turn_index <= maxLatestIndex) {
          byId.set(turn.id, turn);
        }
      }
    }
    for (const turn of latestTurns) {
      byId.set(turn.id, turn);
    }

    return Array.from(byId.values()).sort(
      (a, b) => a.turn_index - b.turn_index,
    );
  }, [latestTurns, olderTurns]);

  const earliestTurnIndex =
    mergedTurns.length > 0 ? mergedTurns[0].turn_index : null;

  // 智能贴底滚动（在顶部补拉历史期间暂停自动贴底，防抢滚动条）
  const { containerRef, isNearBottom, scrollToBottom } = useAutoScroll({
    threshold: 80,
    enabled:
      !isLoadingOlder &&
      pendingAnchorRef.current === null &&
      initialScrolledCardRef.current === card.id,
    deps: [
      mergedTurns.length,
      stream?.updatedAt,
      stream?.responseText.length,
      stream?.thinkingText.length,
      stream?.tools.length,
      optimisticMessage?.id,
    ],
  });

  // 首次进入卡片并加载完最新轮次后，立即无动画定位到底部
  useLayoutEffect(() => {
    if (isLoadingLatest || initialScrolledCardRef.current === card.id) {
      return;
    }
    initialScrolledCardRef.current = card.id;
    scrollToBottom('auto');
  }, [card.id, isLoadingLatest, latestTurns.length, scrollToBottom]);

  // 用户主动发送新消息时，平滑滚回底部
  useEffect(() => {
    if (scrollTrigger <= 0) {
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      scrollToBottom('smooth');
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [scrollTrigger, scrollToBottom]);

  // 更早历史插入 DOM 后，同步执行 scrollHeight 增量补偿，严格锁定滚动锚点不跳动
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    const el = containerRef.current;
    if (!anchor || !el) {
      return;
    }
    const delta = el.scrollHeight - anchor.prevScrollHeight;
    el.scrollTop = anchor.prevScrollTop + Math.max(0, delta);
    pendingAnchorRef.current = null;
  }, [olderTurns, containerRef]);

  // 拉取更早一页历史记录
  const loadOlderTurns = useCallback(async () => {
    if (
      loadingOlderRef.current ||
      !hasMoreOlder ||
      isLoadingLatest ||
      earliestTurnIndex === null ||
      earliestTurnIndex <= 1
    ) {
      if (earliestTurnIndex !== null && earliestTurnIndex <= 1) {
        setHasMoreOlder(false);
      }
      return;
    }

    loadingOlderRef.current = true;
    setIsLoadingOlder(true);
    setOlderError(null);
    const targetCardId = card.id;

    try {
      const olderBatch = await listTurns(targetCardId, {
        before: earliestTurnIndex,
        limit: PAGE_SIZE,
      });

      // 防止切换角色卡后的陈旧响应回写
      if (targetCardId !== card.id) {
        return;
      }

      if (olderBatch.length === 0) {
        setHasMoreOlder(false);
        return;
      }

      if (olderBatch.length < PAGE_SIZE) {
        setHasMoreOlder(false);
      }

      const el = containerRef.current;
      if (el) {
        pendingAnchorRef.current = {
          prevScrollHeight: el.scrollHeight,
          prevScrollTop: el.scrollTop,
        };
      }

      setOlderTurns((prev) => {
        const mergedMap = new Map<string, TurnRecord>();
        for (const item of olderBatch) {
          mergedMap.set(item.id, item);
        }
        for (const item of prev) {
          mergedMap.set(item.id, item);
        }
        return Array.from(mergedMap.values()).sort(
          (a, b) => a.turn_index - b.turn_index,
        );
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '加载更早历史失败';
      setOlderError(msg);
    } finally {
      loadingOlderRef.current = false;
      setIsLoadingOlder(false);
    }
  }, [card.id, containerRef, earliestTurnIndex, hasMoreOlder, isLoadingLatest]);

  // 监听上滑触顶自动加载更早历史
  useEffect(() => {
    const el = containerRef.current;
    if (!el) {
      return;
    }

    const onScroll = () => {
      if (
        el.scrollTop <= 72 &&
        hasMoreOlder &&
        !loadingOlderRef.current &&
        !isLoadingLatest &&
        mergedTurns.length > 0
      ) {
        void loadOlderTurns();
      }
    };

    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
    };
  }, [
    containerRef,
    hasMoreOlder,
    isLoadingLatest,
    loadOlderTurns,
    mergedTurns.length,
  ]);

  // 判定活跃流式状态是否已绑定到列表中的某一条持久化轮次（避免重复渲染）
  const activeLiveStream = stream?.isStreaming ? stream : undefined;

  const matchedTurnIdInList = useMemo<string | null>(() => {
    if (isRegenerating && regeneratingTurnId) {
      if (mergedTurns.some((t) => t.id === regeneratingTurnId)) {
        return regeneratingTurnId;
      }
    }
    if (activeLiveStream?.turnId) {
      if (mergedTurns.some((t) => t.id === activeLiveStream.turnId)) {
        return activeLiveStream.turnId;
      }
    }
    return null;
  }, [
    activeLiveStream?.turnId,
    isRegenerating,
    mergedTurns,
    regeneratingTurnId,
  ]);

  // 检查乐观提交的那一轮是否已抢先落库并出现在 mergedTurns 中（防 WS 先于 POST 返回时瞬态重复渲染）
  const isOptimisticFulfilled = useMemo(() => {
    if (!optimisticMessage) {
      return false;
    }
    return mergedTurns.some(
      (t) =>
        t.origin === 'user' && t.turn_index > optimisticMessage.prevMaxTurnIndex,
    );
  }, [mergedTurns, optimisticMessage]);

  // 若流式尚未匹配任何已有轮次（典型场景：刚提交新消息或收到主动流式消息），则在尾部渲染独立实时轮次
  const shouldRenderTailOptimistic =
    Boolean(optimisticMessage) &&
    !isOptimisticFulfilled &&
    matchedTurnIdInList === null;

  const shouldRenderTailLiveAssistant =
    matchedTurnIdInList === null &&
    !isRegenerating &&
    (Boolean(activeLiveStream) || (isSubmitting && !isOptimisticFulfilled));

  const tailStreamForRender = useMemo<CardStreamState | undefined>(() => {
    if (!shouldRenderTailLiveAssistant) {
      return undefined;
    }
    return activeLiveStream ?? createPendingStreamPlaceholder(card.id);
  }, [activeLiveStream, card.id, shouldRenderTailLiveAssistant]);

  const hasAnyContent =
    mergedTurns.length > 0 ||
    shouldRenderTailOptimistic ||
    shouldRenderTailLiveAssistant;

  const latestPersistedTurnId =
    mergedTurns.length > 0 ? mergedTurns[mergedTurns.length - 1].id : null;

  return (
    <div className={cn('relative flex min-h-0 flex-1 flex-col', className)}>
      <div
        ref={containerRef}
        className="flex-1 overflow-y-auto px-4 pb-6 pt-4 sm:px-6"
      >
        <div className="mx-auto flex min-h-full w-full max-w-[820px] flex-col">
          {/* 顶部更早历史加载条 */}
          {mergedTurns.length > 0 && (
            <div className="mb-4 flex min-h-[28px] items-center justify-center">
              {isLoadingOlder ? (
                <div className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-surface-subtle)] px-3 py-1 text-xs text-[var(--text-secondary)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                  <span>正在加载更早对话…</span>
                </div>
              ) : olderError ? (
                <button
                  type="button"
                  onClick={() => void loadOlderTurns()}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-xs text-[var(--danger)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <RefreshCw className="h-3 w-3" />
                  <span>加载失败，点击重试</span>
                </button>
              ) : hasMoreOlder && earliestTurnIndex !== null && earliestTurnIndex > 1 ? (
                <button
                  type="button"
                  onClick={() => void loadOlderTurns()}
                  className="rounded-full px-3 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  加载更早对话记录
                </button>
              ) : (
                <span className="text-[11px] text-[var(--text-secondary)]/65">
                  已展示全部历史对话
                </span>
              )}
            </div>
          )}

          {/* 首次加载骨架态 */}
          {isLoadingLatest && mergedTurns.length === 0 && (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 py-16 text-xs text-[var(--text-secondary)]">
              <Loader2 className="h-5 w-5 animate-spin text-[var(--accent)]" />
              <span>正在载入对话记录…</span>
            </div>
          )}

          {/* 加载错误兜底态 */}
          {isLatestError && mergedTurns.length === 0 && (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 py-16 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--danger-bg)] text-[var(--danger)]">
                <AlertCircle className="h-5 w-5" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-[var(--text-primary)]">
                  对话历史加载失败
                </p>
                <p className="max-w-sm text-xs text-[var(--text-secondary)]">
                  {latestError instanceof Error
                    ? latestError.message
                    : '请检查后端服务状态与网络连接'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void refetchLatest()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>重新加载</span>
              </button>
            </div>
          )}

          {/* 空对话欢迎态 */}
          {!isLoadingLatest && !isLatestError && !hasAnyContent && (
            <div className="flex flex-1 flex-col items-center justify-center py-16 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-lg font-semibold text-[var(--accent)] shadow-xs">
                {card.avatar_media_id ? (
                  <AuthImage
                    mediaId={card.avatar_media_id}
                    alt={card.name}
                    compact
                    className="h-full w-full"
                  />
                ) : (
                  getInitials(card.name)
                )}
              </div>
              <h2 className="text-lg font-semibold text-[var(--text-primary)]">
                与 {card.name} 开启对话
              </h2>
              <p className="mt-2 max-w-md text-sm leading-relaxed text-[var(--text-secondary)]">
                在下方输入你想说的话，或附带图片分享此刻的场景。开启「推进剧情」可主动唤醒幕后导演推进故事节奏。
              </p>
              <div className="mt-5 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1 text-xs text-[var(--text-secondary)]">
                <MessageSquare className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>对话记忆与世界书将随进度自动演进并支持随时回溯</span>
              </div>
            </div>
          )}

          {/* 历史与活跃对话流 */}
          {hasAnyContent && (
            <div className="flex flex-col gap-7 pb-4">
              {mergedTurns.map((turn) => {
                const isBoundToLiveStream = matchedTurnIdInList === turn.id;
                const boundStream = isBoundToLiveStream
                  ? activeLiveStream ?? createPendingStreamPlaceholder(card.id)
                  : undefined;
                const isLatest =
                  turn.id === latestPersistedTurnId &&
                  !shouldRenderTailOptimistic &&
                  !shouldRenderTailLiveAssistant;

                return (
                  <div
                    key={turn.id}
                    data-turn-index={turn.turn_index}
                    className="flex flex-col gap-4"
                  >
                    {/* 主动消息（proactive）不展示用户气泡 */}
                    {turn.origin !== 'proactive' &&
                      turn.user_content.length > 0 && (
                        <UserBubble
                          content={turn.user_content}
                          createdAt={turn.created_at}
                        />
                      )}

                    <AssistantTurn
                      cardId={card.id}
                      cardName={card.name}
                      turn={turn}
                      stream={boundStream}
                      isLatestTurn={isLatest}
                      isBusy={isBusy || Boolean(activeLiveStream)}
                      onRegenerate={onRegenerate}
                      onRewind={onRewind}
                    />
                  </div>
                );
              })}

              {/* 尾部乐观用户消息 + 实时流式响应（尚未落库进入列表时） */}
              {(shouldRenderTailOptimistic || shouldRenderTailLiveAssistant) && (
                <div className="flex flex-col gap-4">
                  {shouldRenderTailOptimistic && optimisticMessage && (
                    <UserBubble
                      content={optimisticMessage.content}
                      createdAt={optimisticMessage.createdAt}
                      isOptimistic
                    />
                  )}

                  {shouldRenderTailLiveAssistant && tailStreamForRender && (
                    <AssistantTurn
                      cardId={card.id}
                      cardName={card.name}
                      stream={tailStreamForRender}
                      isLatestTurn={false}
                      isBusy
                    />
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 回到底部悬浮胶囊按钮 */}
      {!isNearBottom && hasAnyContent && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center">
          <button
            type="button"
            onClick={() => scrollToBottom('smooth')}
            aria-label="回到底部"
            className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] shadow-[var(--shadow-floating)] backdrop-blur-xs transition-all hover:bg-[var(--bg-hover)]"
          >
            <ArrowDown className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>回到底部</span>
          </button>
        </div>
      )}
    </div>
  );
}
