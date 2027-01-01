import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  ArrowDown,
  ChevronLeft,
  ChevronRight,
  Loader2,
  MessageSquare,
  PencilLine,
  RefreshCw,
  RotateCw,
  Save,
  Sparkles,
  X,
} from 'lucide-react';
import {
  editTurnAssistantText,
  listModels,
  listTurns,
  queryKeys,
  selectCardGreeting,
} from '@/api/endpoints';
import { toast } from '@/components/common/Toast';
import type {
  CardRecord,
  RegenerateMode,
  TurnRecord,
  UserContentBlock,
} from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { useAutoScroll } from '@/hooks/useAutoScroll';
import { narratorLabel } from '@/lib/narrative';
import { cn, getInitials } from '@/lib/utils';
import {
  createEmptyCardStream,
  useStreamStore,
  type CardStreamState,
} from '@/stores/useStreamStore';
import { useUIStore } from '@/stores/useUIStore';
import { AssistantTurn } from './AssistantTurn';
import { PlayerBriefCard } from './PlayerBriefCard';
import { UserBubble } from './UserBubble';

const PAGE_SIZE = 50;
const RETAINED_OLDER_TURNS_ON_BOTTOM = 30;
const BOTTOM_TRIM_DEBOUNCE_MS = 500;
const EMPTY_TURNS: TurnRecord[] = [];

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
  /** 是否正处于单独重跑状态师结算中 */
  isRegeneratingState?: boolean;
  /** 是否正处于切换候选版本中 */
  isSelectingVariant?: boolean;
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
    mode: RegenerateMode,
    hint?: string | null,
  ) => Promise<void>;
  /** 切换最新轮候选版本回调 */
  onSelectVariant?: (turnId: string, variantIndex: number) => Promise<void>;
  /** 回退回调 */
  onRewind: (turnIndex: number) => Promise<void>;
  /** 回退到本轮之前并将用户原文回填至输入框重新编辑 */
  onRewindAndEdit?: (
    targetTurnIndex: number,
    originalText: string,
  ) => Promise<void>;
  className?: string;
}

type PendingScrollAnchor =
  | {
      kind: 'prepend';
      prevScrollHeight: number;
      prevScrollTop: number;
    }
  | {
      kind: 'trim_top';
      distFromBottom: number;
    };

function createPendingStreamPlaceholder(cardId: string): CardStreamState {
  return {
    ...createEmptyCardStream(cardId),
    isStreaming: true,
  };
}

interface TurnRowProps {
  cardId: string;
  cardName: string;
  cardAvatarMediaId?: string | null;
  turn: TurnRecord;
  stream?: CardStreamState;
  isLatestTurn: boolean;
  isBusy: boolean;
  stateEnabled: boolean;
  isRegeneratingState: boolean;
  isSelectingVariant: boolean;
  fallbackContextWindow?: number | null;
  virtualize?: boolean;
  onRegenerate: (
    mode: RegenerateMode,
    hint?: string | null,
  ) => Promise<void>;
  onSelectVariant?: (turnId: string, variantIndex: number) => Promise<void>;
  onRequestFullRegenerate: (turn: TurnRecord) => void;
  onRequestRewind: (turn: TurnRecord) => void;
  onRequestEditTurn: (turn: TurnRecord, currentText: string) => void;
  onRequestRewindAndEdit?: (turn: TurnRecord, originalText: string) => void;
}

/**
 * 单条对话轮次记忆化行组件：
 * 在流式吐字期间，所有未绑定活跃流式的历史轮次均被 React.memo 跳过，避免全列表 60fps 重复 diff。
 */
const TurnRow = memo(function TurnRow({
  cardId,
  cardName,
  cardAvatarMediaId = null,
  turn,
  stream,
  isLatestTurn,
  isBusy,
  stateEnabled,
  isRegeneratingState,
  isSelectingVariant,
  fallbackContextWindow = null,
  virtualize = false,
  onRegenerate,
  onSelectVariant,
  onRequestFullRegenerate,
  onRequestRewind,
  onRequestEditTurn,
  onRequestRewindAndEdit,
}: TurnRowProps) {
  const handleUserRewindAndEdit = useCallback(
    (originalText: string) => {
      onRequestRewindAndEdit?.(turn, originalText);
    },
    [onRequestRewindAndEdit, turn],
  );

  return (
    <div
      data-turn-index={turn.turn_index}
      className={cn(
        'flex flex-col gap-3.5',
        virtualize && 'chat-turn-virtual-item',
      )}
    >
      {/* 主动消息（proactive）不展示用户气泡；免输入继续剧情轮次展示轻量过渡标识 */}
      {turn.origin !== 'proactive' && turn.user_content.length > 0 && (
        <UserBubble
          content={turn.user_content}
          createdAt={turn.created_at}
          isBusy={isBusy}
          onRewindAndEdit={
            onRequestRewindAndEdit ? handleUserRewindAndEdit : undefined
          }
        />
      )}
      {turn.origin === 'user' && turn.user_content.length === 0 && (
        <div className="flex justify-end pr-1">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1 text-[11.5px] font-medium text-[var(--text-secondary)]">
            静观其变 · 继续推进
          </span>
        </div>
      )}

      <AssistantTurn
        cardId={cardId}
        cardName={cardName}
        cardAvatarMediaId={cardAvatarMediaId}
        turn={turn}
        stream={stream}
        isLatestTurn={isLatestTurn}
        isBusy={isBusy}
        stateEnabled={stateEnabled}
        isRegeneratingState={isRegeneratingState}
        isSelectingVariant={isSelectingVariant}
        fallbackContextWindow={fallbackContextWindow}
        onRegenerate={onRegenerate}
        onSelectVariant={onSelectVariant}
        onRequestFullRegenerate={onRequestFullRegenerate}
        onRequestRewind={onRequestRewind}
        onRequestEditTurn={onRequestEditTurn}
      />
    </div>
  );
});

/**
 * 对话列表、分页加载与智能滚动容器：
 * - 居中 max-w-[820px] 高留白文档流；
 * - 初始拉取最新 50 条，上滑触顶自动加载更早历史并补偿 scrollHeight（配合 overflow-anchor: none）保持锚点不跳动；
 * - 复用 useAutoScroll 智能贴底（含 ResizeObserver）与底部「回到底部」悬浮按钮；
 * - 单条轮次 React.memo 隔离，回退确认与重生成引导弹窗全局单例复用，流式期零历史项 diff 开销。
 */
export function MessageList({
  card,
  optimisticMessage,
  isSubmitting,
  isRegenerating,
  isRegeneratingState = false,
  isSelectingVariant = false,
  regeneratingTurnId = null,
  isBusy,
  rewindVersion,
  scrollTrigger,
  onRegenerate,
  onSelectVariant,
  onRewind,
  onRewindAndEdit,
  className,
}: MessageListProps) {
  const queryClient = useQueryClient();
  const stream = useStreamStore((s) => s.streamsByCard[card.id]);
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);

  const { data: modelsData } = useQuery({
    queryKey: queryKeys.models(),
    queryFn: () => listModels(),
    staleTime: 60_000,
  });

  const modelContextWindowMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of modelsData ?? []) {
      if (m.id && m.context_window > 0) {
        map.set(m.id, m.context_window);
      }
    }
    return map;
  }, [modelsData]);

  // 拉取最新一页（50 条）持久化对话轮次（按 directorDebugMode 分 key，切换视角无需刷新即可即时重拉）
  const {
    data: latestTurnsData,
    isLoading: isLoadingLatest,
    isSuccess: isLatestSuccess,
    isError: isLatestError,
    error: latestError,
    refetch: refetchLatest,
  } = useQuery({
    queryKey: queryKeys.turns(card.id, directorDebugMode),
    queryFn: () =>
      listTurns(card.id, { limit: PAGE_SIZE, debug: directorDebugMode }),
    staleTime: 10_000,
  });

  const latestTurns = latestTurnsData ?? EMPTY_TURNS;

  // 更早历史分页状态（按 card.id 与 rewindVersion 隔离重置）
  const [olderTurns, setOlderTurns] = useState<TurnRecord[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = useState(true);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);

  // 提升至 MessageList 的单例弹窗状态（彻底消除每条历史轮次重复挂载 Radix Dialog 的开销）
  const [fullRegenTarget, setFullRegenTarget] = useState<TurnRecord | null>(null);
  const [directorHint, setDirectorHint] = useState('');
  const [rewindTarget, setRewindTarget] = useState<TurnRecord | null>(null);
  const [rewindEditTarget, setRewindEditTarget] = useState<{
    turn: TurnRecord;
    originalText: string;
  } | null>(null);
  const [editTurnTarget, setEditTurnTarget] = useState<TurnRecord | null>(null);
  const [editTurnDraft, setEditTurnDraft] = useState('');
  const [recalcStateAfterEdit, setRecalcStateAfterEdit] = useState(true);
  const [isConfirmingRewind, setIsConfirmingRewind] = useState(false);

  const initialScrolledCardRef = useRef<string | null>(null);
  const loadingOlderRef = useRef(false);
  const pendingAnchorRef = useRef<PendingScrollAnchor | null>(null);
  const debugModeRef = useRef(directorDebugMode);
  debugModeRef.current = directorDebugMode;

  // 切换角色卡或执行回退后重置更早分页与弹窗状态
  useEffect(() => {
    setOlderTurns([]);
    setHasMoreOlder(true);
    setIsLoadingOlder(false);
    setOlderError(null);
    setFullRegenTarget(null);
    setDirectorHint('');
    setRewindTarget(null);
    setRewindEditTarget(null);
    setEditTurnTarget(null);
    setEditTurnDraft('');
    setIsConfirmingRewind(false);
    loadingOlderRef.current = false;
    pendingAnchorRef.current = null;
  }, [card.id, rewindVersion]);

  // 切换导演调试视角时重置已加载的更早历史分页，并在关闭调试视角时清除 debug 缓存防剧透残留
  useEffect(() => {
    setOlderTurns([]);
    setHasMoreOlder(true);
    setIsLoadingOlder(false);
    setOlderError(null);
    loadingOlderRef.current = false;
    pendingAnchorRef.current = null;

    if (!directorDebugMode) {
      queryClient.removeQueries({
        queryKey: queryKeys.turns(card.id, true),
        exact: true,
      });
      queryClient.removeQueries({
        queryKey: queryKeys.cardState(card.id, true),
        exact: true,
      });
    }
  }, [card.id, directorDebugMode, queryClient]);

  // 切换角色卡时重置首次贴底标记
  useEffect(() => {
    initialScrolledCardRef.current = null;
  }, [card.id]);

  // 仅在首次成功拉回最新页后，根据条数判断是否还有更早历史，避免请求失败时误关闭历史翻页
  useEffect(() => {
    if (!isLatestSuccess || !latestTurnsData) {
      return;
    }
    if (olderTurns.length === 0 && latestTurnsData.length < PAGE_SIZE) {
      setHasMoreOlder(false);
    }
  }, [isLatestSuccess, latestTurnsData, olderTurns.length]);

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

  // 释放回到底部时超出近期缓冲的远端早期分页，并通过底部距离同步补偿实现零像素跳动
  const trimOlderTurnsForBottom = useCallback(() => {
    setOlderTurns((prev) => {
      if (prev.length <= RETAINED_OLDER_TURNS_ON_BOTTOM) {
        return prev;
      }
      const el = containerRef.current;
      if (el) {
        const distFromBottom = Math.max(
          0,
          el.scrollHeight - el.scrollTop - el.clientHeight,
        );
        pendingAnchorRef.current = {
          kind: 'trim_top',
          distFromBottom,
        };
      }
      setHasMoreOlder(true);
      return prev.slice(prev.length - RETAINED_OLDER_TURNS_ON_BOTTOM);
    });
  }, [containerRef]);

  // 稳定停留在底部时，延迟释放超量远端早期分页保持长期对话低内存与流畅度
  useEffect(() => {
    if (
      !isNearBottom ||
      isLoadingOlder ||
      loadingOlderRef.current ||
      olderTurns.length <= RETAINED_OLDER_TURNS_ON_BOTTOM
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (!loadingOlderRef.current) {
        trimOlderTurnsForBottom();
      }
    }, BOTTOM_TRIM_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [isLoadingOlder, isNearBottom, olderTurns.length, trimOlderTurnsForBottom]);

  // 用户主动发送新消息时，释放远端超量旧分页并平滑滚回底部
  useEffect(() => {
    if (scrollTrigger <= 0) {
      return;
    }
    trimOlderTurnsForBottom();
    const rafId = window.requestAnimationFrame(() => {
      scrollToBottom('smooth');
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [scrollTrigger, scrollToBottom, trimOlderTurnsForBottom]);

  // 更早历史插入或回底释放 DOM 后，同步执行像素级锚点补偿，严格锁定当前视野不跳动
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    const el = containerRef.current;
    if (!anchor || !el) {
      return;
    }
    if (anchor.kind === 'prepend') {
      const delta = el.scrollHeight - anchor.prevScrollHeight;
      el.scrollTop = anchor.prevScrollTop + Math.max(0, delta);
    } else {
      el.scrollTop = Math.max(
        0,
        el.scrollHeight - el.clientHeight - anchor.distFromBottom,
      );
    }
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
    const targetDebugMode = directorDebugMode;

    try {
      const olderBatch = await listTurns(targetCardId, {
        before: earliestTurnIndex,
        limit: PAGE_SIZE,
        debug: targetDebugMode,
      });

      // 防止切换角色卡或切换导演视角后的陈旧响应回写
      if (targetCardId !== card.id || targetDebugMode !== debugModeRef.current) {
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
          kind: 'prepend',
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
  }, [
    card.id,
    containerRef,
    directorDebugMode,
    earliestTurnIndex,
    hasMoreOlder,
    isLoadingLatest,
  ]);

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

  // 单例弹窗稳定回调，保证历史 TurnRow 的 memo 引用不抖动
  const handleRequestFullRegenerate = useCallback((turn: TurnRecord) => {
    setDirectorHint('');
    setFullRegenTarget(turn);
  }, []);

  const handleRequestRewind = useCallback((turn: TurnRecord) => {
    setRewindTarget(turn);
  }, []);

  const handleRequestRewindAndEdit = useCallback(
    (turn: TurnRecord, originalText: string) => {
      setRewindEditTarget({ turn, originalText });
    },
    [],
  );

  const handleConfirmFullRegenerate = useCallback(async () => {
    const trimmedHint = directorHint.trim();
    setFullRegenTarget(null);
    setDirectorHint('');
    await onRegenerate('full_turn', trimmedHint || null);
  }, [directorHint, onRegenerate]);

  const handleConfirmRewind = useCallback(async () => {
    if (!rewindTarget) {
      return;
    }
    const targetIndex = rewindTarget.turn_index;
    setIsConfirmingRewind(true);
    try {
      await onRewind(targetIndex);
      setRewindTarget(null);
    } finally {
      setIsConfirmingRewind(false);
    }
  }, [onRewind, rewindTarget]);

  const handleRequestEditTurn = useCallback(
    (turn: TurnRecord, currentText: string) => {
      setEditTurnTarget(turn);
      setEditTurnDraft(currentText);
      setRecalcStateAfterEdit(true);
    },
    [],
  );

  const editTurnMutation = useMutation({
    mutationFn: ({
      turnId,
      text,
    }: {
      turnId: string;
      text: string;
      shouldRecalcState?: boolean;
    }) => editTurnAssistantText(card.id, turnId, text, directorDebugMode),
    onSuccess: (updated, variables) => {
      queryClient.setQueryData<TurnRecord[]>(
        queryKeys.turns(card.id, directorDebugMode),
        (prev) =>
          prev
            ? prev.map((item) => (item.id === updated.id ? updated : item))
            : prev,
      );
      setOlderTurns((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.turns(card.id) });
      setEditTurnTarget(null);
      setEditTurnDraft('');
      toast.success(`已保存第 #${updated.turn_index} 轮回复修改`);
      if (variables.shouldRecalcState) {
        void onRegenerate('state_only', null);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '编辑回复失败');
    },
  });

  const handleConfirmRewindAndEdit = useCallback(async () => {
    if (!rewindEditTarget || !onRewindAndEdit) {
      return;
    }
    const targetIndex = Math.max(0, rewindEditTarget.turn.turn_index - 1);
    const originalText = rewindEditTarget.originalText;
    setIsConfirmingRewind(true);
    try {
      await onRewindAndEdit(targetIndex, originalText);
      setRewindEditTarget(null);
    } finally {
      setIsConfirmingRewind(false);
    }
  }, [onRewindAndEdit, rewindEditTarget]);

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

  const pendingPlaceholder = useMemo(
    () => createPendingStreamPlaceholder(card.id),
    [card.id],
  );

  const tailStreamForRender = useMemo<CardStreamState | undefined>(() => {
    if (!shouldRenderTailLiveAssistant) {
      return undefined;
    }
    return activeLiveStream ?? pendingPlaceholder;
  }, [activeLiveStream, pendingPlaceholder, shouldRenderTailLiveAssistant]);

  const hasAnyContent =
    mergedTurns.length > 0 ||
    shouldRenderTailOptimistic ||
    shouldRenderTailLiveAssistant;

  const latestPersistedTurnId =
    mergedTurns.length > 0 ? mergedTurns[mergedTurns.length - 1].id : null;
  const effectiveBusy = isBusy || Boolean(activeLiveStream);

  const greetingOptions = card.greetings ?? [];
  const selectedGreetingIndex = card.selected_greeting_index ?? 0;
  const hasUserTurn = mergedTurns.some(
    (t) => t.origin === 'user' || t.turn_index > 1,
  );
  const canSwitchOpening =
    Boolean(card.can_switch_greeting) &&
    greetingOptions.length > 1 &&
    !hasUserTurn &&
    !shouldRenderTailOptimistic &&
    !effectiveBusy;

  const switchGreetingMutation = useMutation({
    mutationFn: (index: number) => selectCardGreeting(card.id, index),
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.card(card.id), res.card);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: ['cards', card.id, 'turns'] });
      void queryClient.invalidateQueries({ queryKey: ['cards', card.id, 'state'] });
      const chosen = res.card.greetings?.[res.selected_greeting_index];
      if (chosen) {
        toast.success(`已切换开局：${chosen.label}`);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '切换开局失败');
    },
  });

  const handleSelectGreetingIndex = (nextIdx: number) => {
    if (
      switchGreetingMutation.isPending ||
      nextIdx === selectedGreetingIndex ||
      nextIdx < 0 ||
      nextIdx >= greetingOptions.length
    ) {
      return;
    }
    switchGreetingMutation.mutate(nextIdx);
  };

  return (
    <div className={cn('relative flex min-h-0 flex-1 flex-col', className)}>
      <div
        ref={containerRef}
        className="flex-1 overflow-y-auto px-4 pb-6 pt-4 [overflow-anchor:none] sm:px-6"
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

          {/* 对话开头默认折叠的前情背景卡片 */}
          {!isLoadingLatest &&
            card.player_brief?.trim() &&
            (!hasMoreOlder ||
              earliestTurnIndex === null ||
              earliestTurnIndex <= 1) && (
              <PlayerBriefCard
                cardId={card.id}
                brief={card.player_brief}
                isFreshOpening={!hasUserTurn}
              />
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
                开启对话 · {narratorLabel(card)}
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
            <div className="flex flex-col gap-5 pb-4">
              {mergedTurns.map((turn, idx) => {
                const isBoundToLiveStream = matchedTurnIdInList === turn.id;
                const boundStream = isBoundToLiveStream
                  ? activeLiveStream ?? pendingPlaceholder
                  : undefined;
                const isLatest =
                  turn.id === latestPersistedTurnId &&
                  !shouldRenderTailOptimistic &&
                  !shouldRenderTailLiveAssistant;
                const shouldVirtualize =
                  !isBoundToLiveStream && idx < mergedTurns.length - 3;
                const fallbackContextWindow = turn.model_used_main
                  ? modelContextWindowMap.get(turn.model_used_main) ?? null
                  : null;

                return (
                  <TurnRow
                    key={turn.id}
                    cardId={card.id}
                    cardName={narratorLabel(card, turn)}
                    cardAvatarMediaId={card.avatar_media_id}
                    turn={turn}
                    stream={boundStream}
                    isLatestTurn={isLatest}
                    isBusy={effectiveBusy}
                    stateEnabled={card.state_config?.enabled !== false}
                    isRegeneratingState={isLatest && isRegeneratingState}
                    isSelectingVariant={isLatest && isSelectingVariant}
                    fallbackContextWindow={fallbackContextWindow}
                    virtualize={shouldVirtualize}
                    onRegenerate={onRegenerate}
                    onSelectVariant={onSelectVariant}
                    onRequestFullRegenerate={handleRequestFullRegenerate}
                    onRequestRewind={handleRequestRewind}
                    onRequestEditTurn={handleRequestEditTurn}
                    onRequestRewindAndEdit={
                      onRewindAndEdit ? handleRequestRewindAndEdit : undefined
                    }
                  />
                );
              })}

              {/* 首次聊天前的多开局切换条 */}
              {canSwitchOpening && (
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3 shadow-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                      <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>首次对话前可自由切换开局</span>
                      <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                        ({selectedGreetingIndex + 1} / {greetingOptions.length})
                      </span>
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={switchGreetingMutation.isPending}
                        onClick={() =>
                          handleSelectGreetingIndex(
                            (selectedGreetingIndex - 1 + greetingOptions.length) %
                              greetingOptions.length,
                          )
                        }
                        aria-label="上一个开局"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={switchGreetingMutation.isPending}
                        onClick={() =>
                          handleSelectGreetingIndex(
                            (selectedGreetingIndex + 1) % greetingOptions.length,
                          )
                        }
                        aria-label="下一个开局"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {greetingOptions.map((opt) => {
                      const active = opt.index === selectedGreetingIndex;
                      return (
                        <button
                          key={opt.index}
                          type="button"
                          disabled={switchGreetingMutation.isPending}
                          onClick={() => handleSelectGreetingIndex(opt.index)}
                          className={cn(
                            'inline-flex items-center gap-1 rounded-xl border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-60',
                            active
                              ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          {switchGreetingMutation.isPending &&
                            switchGreetingMutation.variables === opt.index && (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            )}
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 尾部乐观用户消息 + 实时流式响应（尚未落库进入列表时） */}
              {(shouldRenderTailOptimistic || shouldRenderTailLiveAssistant) && (
                <div className="flex flex-col gap-3.5">
                  {shouldRenderTailOptimistic &&
                    optimisticMessage &&
                    (optimisticMessage.content.length > 0 ? (
                      <UserBubble
                        content={optimisticMessage.content}
                        createdAt={optimisticMessage.createdAt}
                        isOptimistic
                      />
                    ) : (
                      <div className="flex justify-end pr-1">
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1 text-[11.5px] font-medium text-[var(--text-secondary)]">
                          静观其变 · 继续推进
                        </span>
                      </div>
                    ))}

                  {shouldRenderTailLiveAssistant && tailStreamForRender && (
                    <AssistantTurn
                      cardId={card.id}
                      cardName={narratorLabel(card)}
                      cardAvatarMediaId={card.avatar_media_id}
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
            onClick={() => {
              trimOlderTurnsForBottom();
              scrollToBottom('smooth');
            }}
            aria-label="回到底部"
            className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] shadow-[var(--shadow-floating)] backdrop-blur-xs transition-all hover:bg-[var(--bg-hover)]"
          >
            <ArrowDown className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>回到底部</span>
          </button>
        </div>
      )}

      {/* 单例：连同导演重生成（full_turn）临时引导弹窗 */}
      <Dialog.Root
        open={Boolean(fullRegenTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setFullRegenTarget(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[1px]" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-[71] max-h-[88dvh] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto overscroll-contain rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-floating)] focus:outline-none sm:p-6">
            <div className="flex items-start justify-between gap-3">
              <div>
                <Dialog.Title className="flex items-center gap-2 text-base font-semibold text-[var(--text-primary)]">
                  <Sparkles className="h-4 w-4 text-[var(--accent)]" />
                  <span>连同导演重生成</span>
                </Dialog.Title>
                <Dialog.Description className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                  将先回退本轮的导演工作区改动，再重新触发幕后导演与角色演绎。可填写临时剧情引导，留空则由导演自由判定。
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="关闭弹窗"
                  className="rounded-lg p-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </Dialog.Close>
            </div>

            <div className="mt-4">
              <label
                htmlFor="director-hint-singleton"
                className="mb-1.5 block text-xs font-medium text-[var(--text-primary)]"
              >
                临时剧情引导（可选）
              </label>
              <textarea
                id="director-hint-singleton"
                value={directorHint}
                onChange={(e) => setDirectorHint(e.target.value)}
                rows={3}
                placeholder="例如：希望角色态度更细腻一些，或者顺着刚才提到的线索展开对话…"
                className="w-full resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/70 focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div className="mt-5 flex items-center justify-end gap-2.5">
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-sm font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  取消
                </button>
              </Dialog.Close>
              <button
                type="button"
                onClick={() => void handleConfirmFullRegenerate()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-92 dark:text-[#131314]"
              >
                <RotateCw className="h-3.5 w-3.5" />
                <span>开始重生成</span>
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 单例：直接微调编辑角色回复正文弹窗 */}
      <Dialog.Root
        open={Boolean(editTurnTarget)}
        onOpenChange={(open) => {
          if (!open && !editTurnMutation.isPending) {
            setEditTurnTarget(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[1px]" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-[71] max-h-[88dvh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto overscroll-contain rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-floating)] focus:outline-none sm:p-6">
            <div className="flex items-start justify-between gap-3">
              <div>
                <Dialog.Title className="flex items-center gap-2 text-base font-semibold text-[var(--text-primary)]">
                  <PencilLine className="h-4 w-4 text-[var(--accent)]" />
                  <span>
                    编辑回复正文
                    {editTurnTarget ? ` · 第 #${editTurnTarget.turn_index} 轮` : ''}
                  </span>
                </Dialog.Title>
                <Dialog.Description className="mt-1 text-xs text-[var(--text-secondary)]">
                  直接修正错别字、人称或局部台词，保存后立即生效并同步至其他设备（保留原有思考块与配图不变）。
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={editTurnMutation.isPending}
                  aria-label="关闭编辑弹窗"
                  className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <X className="h-4 w-4" />
                </button>
              </Dialog.Close>
            </div>

            <div className="mt-4">
              <textarea
                value={editTurnDraft}
                onChange={(e) => setEditTurnDraft(e.target.value)}
                rows={10}
                placeholder="输入修改后的回复正文…"
                className="w-full resize-y rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-3 text-sm leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </div>

            {editTurnTarget &&
              editTurnTarget.id === latestPersistedTurnId &&
              card.state_config?.enabled !== false &&
              !(
                editTurnTarget.origin === 'proactive' &&
                editTurnTarget.turn_index === 1 &&
                !editTurnTarget.model_used_main
              ) && (
                <label className="mt-3 flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/70 px-3 py-2 text-xs text-[var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={recalcStateAfterEdit}
                    onChange={(e) => setRecalcStateAfterEdit(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                  />
                  <span>保存后让状态师按修改后的新正文同步重新核算本轮状态</span>
                </label>
              )}

            <div className="mt-5 flex items-center justify-end gap-2.5">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={editTurnMutation.isPending}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-sm font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                >
                  取消
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={
                  !editTurnTarget ||
                  !editTurnDraft.trim() ||
                  editTurnMutation.isPending
                }
                onClick={() => {
                  if (editTurnTarget) {
                    const isLatestEditable =
                      editTurnTarget.id === latestPersistedTurnId &&
                      card.state_config?.enabled !== false &&
                      !(
                        editTurnTarget.origin === 'proactive' &&
                        editTurnTarget.turn_index === 1 &&
                        !editTurnTarget.model_used_main
                      );
                    editTurnMutation.mutate({
                      turnId: editTurnTarget.id,
                      text: editTurnDraft,
                      shouldRecalcState: isLatestEditable && recalcStateAfterEdit,
                    });
                  }
                }}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-92 disabled:opacity-50 dark:text-[#131314]"
              >
                {editTurnMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                <span>保存修改</span>
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 单例：回退并重新编辑用户消息确认弹窗 */}
      <ConfirmDialog
        open={Boolean(rewindEditTarget)}
        onOpenChange={(open) => {
          if (!open && !isConfirmingRewind) {
            setRewindEditTarget(null);
          }
        }}
        variant="danger"
        title={
          rewindEditTarget
            ? `回退并重新编辑第 ${rewindEditTarget.turn.turn_index} 轮？`
            : '确认回退并编辑？'
        }
        description={
          rewindEditTarget
            ? `将回退至第 ${Math.max(0, rewindEditTarget.turn.turn_index - 1)} 轮结束时的快照（清除第 ${rewindEditTarget.turn.turn_index} 轮及之后的回复与记忆变更），并自动把该条消息填回输入框供你修改重发。`
            : undefined
        }
        confirmText="回退并编辑"
        cancelText="取消"
        loading={isConfirmingRewind}
        onConfirm={handleConfirmRewindAndEdit}
      />

      {/* 单例：回退到此轮二次确认弹窗 */}
      <ConfirmDialog
        open={Boolean(rewindTarget)}
        onOpenChange={(open) => {
          if (!open && !isConfirmingRewind) {
            setRewindTarget(null);
          }
        }}
        variant="danger"
        title={
          rewindTarget
            ? `确认回退到第 ${rewindTarget.turn_index} 轮？`
            : '确认回退？'
        }
        description={
          rewindTarget
            ? `此操作将通过 Git 同步回档该角色卡的工作区记忆与世界书快照至第 ${rewindTarget.turn_index} 轮结束时的状态。第 ${rewindTarget.turn_index} 轮之后的全部对话记录、失效的上下文压缩与待执行后台任务将被永久清除，无法撤销。`
            : undefined
        }
        confirmText="确认回退"
        cancelText="取消"
        loading={isConfirmingRewind}
        onConfirm={handleConfirmRewind}
      />
    </div>
  );
}
