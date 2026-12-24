import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowDown,
  ChevronLeft,
  ChevronRight,
  MessageSquare,
  RefreshCw,
  Sparkles,
} from 'lucide-react-native';
import { listTurns, queryKeys, selectCardGreeting } from '@/api/endpoints';
import { toast } from '@/components/common';
import type {
  CardRecord,
  TurnRecord,
  UserContentBlock,
} from '@/api/types';
import { narratorLabel } from '@/lib/narrative';
import { AuthImage, ConfirmDialog, LoadingSpinner } from '@/components/common';
import { PrimaryButton } from '@/components/ui';
import {
  createEmptyCardStream,
  useStreamStore,
  useUIStore,
  type CardStreamState,
} from '@/stores';
import { useTheme } from '@/theme';
import { AssistantTurn } from './AssistantTurn';
import { PlayerBriefCard } from './PlayerBriefCard';
import {
  TurnActionSheet,
  type TurnActionSheetInitialPanel,
} from './TurnActionSheet';
import { UserBubble } from './UserBubble';

const PAGE_SIZE = 50;
const NEAR_BOTTOM_THRESHOLD = 80;

export interface OptimisticUserMessage {
  id: string;
  content: UserContentBlock[];
  createdAt: number;
  prevMaxTurnIndex: number;
}

export interface MessageListProps {
  card: CardRecord;
  optimisticMessage: OptimisticUserMessage | null;
  isSubmitting: boolean;
  isRegenerating: boolean;
  regeneratingTurnId?: string | null;
  isBusy: boolean;
  rewindVersion: number;
  scrollTrigger: number;
  onRegenerate: (
    mode: 'main_only' | 'full_turn',
    hint?: string | null,
  ) => Promise<void>;
  onRewind: (turnIndex: number) => Promise<void>;
  /** 回退到本轮之前并将用户原文回填至输入框重新编辑 */
  onRewindAndEdit?: (
    targetTurnIndex: number,
    originalText: string,
  ) => Promise<void>;
}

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
  onQuickRegenerate: () => void;
  onOpenActionSheet: (
    turn: TurnRecord,
    isLatest: boolean,
    initialPanel?: TurnActionSheetInitialPanel,
  ) => void;
  onRequestRewindAndEdit?: (turn: TurnRecord, originalText: string) => void;
  stateChangesExpanded?: boolean;
  onStateChangesExpandedChange?: (turnId: string, expanded: boolean) => void;
}

/**
 * 记忆化单轮对话行：流式期间未绑定活跃流的历史轮次全部被 memo 冻结跳过。
 */
const TurnRow = memo(function TurnRow({
  cardId,
  cardName,
  cardAvatarMediaId = null,
  turn,
  stream,
  isLatestTurn,
  isBusy,
  onQuickRegenerate,
  onOpenActionSheet,
  onRequestRewindAndEdit,
  stateChangesExpanded,
  onStateChangesExpandedChange,
}: TurnRowProps) {
  const handleUserRewindAndEdit = useCallback(
    (originalText: string) => {
      onRequestRewindAndEdit?.(turn, originalText);
    },
    [onRequestRewindAndEdit, turn],
  );

  return (
    <View style={styles.turnRow}>
      {turn.origin !== 'proactive' && turn.user_content.length > 0 ? (
        <UserBubble
          content={turn.user_content}
          createdAt={turn.created_at}
          isBusy={isBusy}
          onRewindAndEdit={
            onRequestRewindAndEdit ? handleUserRewindAndEdit : undefined
          }
        />
      ) : null}

      <AssistantTurn
        cardId={cardId}
        cardName={cardName}
        cardAvatarMediaId={cardAvatarMediaId}
        turn={turn}
        stream={stream}
        isLatestTurn={isLatestTurn}
        isBusy={isBusy}
        onQuickRegenerate={onQuickRegenerate}
        onOpenActionSheet={onOpenActionSheet}
        stateChangesExpanded={stateChangesExpanded}
        onStateChangesExpandedChange={onStateChangesExpandedChange}
      />
    </View>
  );
});

/**
 * 高性能移动端对话列表：
 * - 初始拉取最新 50 轮，支持上滑加载更早历史分页并补偿 scrollOffset 尽量稳住阅读位置；
 * - 流式期间距底部 < 80dp 自动平滑贴底，用户上翻即停并在右下角浮现「回到底部」圆钮；
 * - 单例托管 TurnActionSheet 与 Git 回退 ConfirmDialog。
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
  onRewindAndEdit,
}: MessageListProps) {
  const { colors, radii, spacing } = useTheme();
  const canvasBg = colors.background;
  const queryClient = useQueryClient();
  const stream = useStreamStore((s) => s.streamsByCard[card.id]);
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);

  const listRef = useRef<FlatList<TurnRecord> | null>(null);

  const {
    data: latestTurns = [],
    isLoading: isLoadingLatest,
    isError: isLatestError,
    error: latestError,
    refetch: refetchLatest,
  } = useQuery({
    queryKey: queryKeys.turns(card.id, directorDebugMode),
    queryFn: () =>
      listTurns(card.id, { limit: PAGE_SIZE, debug: directorDebugMode }),
    staleTime: 10_000,
  });

  const [olderTurns, setOlderTurns] = useState<TurnRecord[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = useState(true);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [expandedStateTurnIds, setExpandedStateTurnIds] = useState<Set<string>>(
    () => new Set(),
  );

  // 单例操作抽屉与回退确认弹窗态
  const [actionSheetState, setActionSheetState] = useState<{
    turn: TurnRecord;
    isLatest: boolean;
    initialPanel: TurnActionSheetInitialPanel;
  } | null>(null);
  const [rewindTarget, setRewindTarget] = useState<TurnRecord | null>(null);
  const [rewindEditTarget, setRewindEditTarget] = useState<{
    turn: TurnRecord;
    originalText: string;
  } | null>(null);
  const [isConfirmingRewind, setIsConfirmingRewind] = useState(false);

  const isNearBottomRef = useRef(true);
  const userDraggedAwayRef = useRef(false);
  const isUserDraggingRef = useRef(false);
  const isActivelyGeneratingRef = useRef(false);
  const wasGeneratingRef = useRef(false);
  const lastStreamScrollAtRef = useRef(0);
  const initialScrolledCardRef = useRef<string | null>(null);
  const loadingOlderRef = useRef(false);
  const scrollMetricsRef = useRef({
    offsetY: 0,
    contentHeight: 0,
    layoutHeight: 0,
  });
  const pendingPrependAnchorRef = useRef<{
    prevContentHeight: number;
    prevOffsetY: number;
  } | null>(null);
  const debugModeRef = useRef(directorDebugMode);
  debugModeRef.current = directorDebugMode;

  // 切卡或回退时重置更早分页与弹窗状态
  useEffect(() => {
    setOlderTurns([]);
    setHasMoreOlder(true);
    setIsLoadingOlder(false);
    setOlderError(null);
    setExpandedStateTurnIds(new Set());
    setActionSheetState(null);
    setRewindTarget(null);
    setRewindEditTarget(null);
    setIsConfirmingRewind(false);
    loadingOlderRef.current = false;
    pendingPrependAnchorRef.current = null;
    wasGeneratingRef.current = false;
    userDraggedAwayRef.current = false;
  }, [card.id, rewindVersion]);

  // 切换导演调试视角时清理已加载分页与 debug 缓存防剧透残留
  useEffect(() => {
    setOlderTurns([]);
    setHasMoreOlder(true);
    setIsLoadingOlder(false);
    setOlderError(null);
    loadingOlderRef.current = false;
    pendingPrependAnchorRef.current = null;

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

  useEffect(() => {
    initialScrolledCardRef.current = null;
    isNearBottomRef.current = true;
    userDraggedAwayRef.current = false;
    setIsNearBottom(true);
  }, [card.id]);

  useEffect(() => {
    if (!isLoadingLatest && olderTurns.length === 0 && latestTurns.length < PAGE_SIZE) {
      setHasMoreOlder(false);
    }
  }, [isLoadingLatest, latestTurns.length, olderTurns.length]);

  // 合并更早历史与最新页并按 turn_index 严格升序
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

  const scrollToBottom = useCallback((animated = true) => {
    try {
      userDraggedAwayRef.current = false;
      isNearBottomRef.current = true;
      setIsNearBottom(true);
      listRef.current?.scrollToEnd({ animated });
    } catch {
      // 列表尚未完成初次测量时静默忽略
    }
  }, []);

  // 用户发送新消息或触发重生成时主动平滑滚到底部，展示最新输入与实时流式卡片
  useEffect(() => {
    if (scrollTrigger <= 0) {
      return;
    }
    userDraggedAwayRef.current = false;
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    const timer = setTimeout(() => {
      scrollToBottom(true);
    }, 60);
    return () => clearTimeout(timer);
  }, [scrollTrigger, scrollToBottom]);

  // 软键盘弹出导致视口缩小时，若原本在底部则自动顺滑贴底，确保页面内容随输入框一起顶上去
  useEffect(() => {
    const sub = Keyboard.addListener('keyboardDidShow', () => {
      if (isNearBottomRef.current && !userDraggedAwayRef.current) {
        setTimeout(() => {
          listRef.current?.scrollToEnd({ animated: true });
        }, 60);
      }
    });
    return () => {
      sub.remove();
    };
  }, []);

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

      pendingPrependAnchorRef.current = {
        prevContentHeight: scrollMetricsRef.current.contentHeight,
        prevOffsetY: scrollMetricsRef.current.offsetY,
      };

      setOlderTurns((prev) => {
        const map = new Map<string, TurnRecord>();
        for (const item of olderBatch) {
          map.set(item.id, item);
        }
        for (const item of prev) {
          map.set(item.id, item);
        }
        return Array.from(map.values()).sort(
          (a, b) => a.turn_index - b.turn_index,
        );
      });
    } catch (err) {
      setOlderError(err instanceof Error ? err.message : '加载更早历史失败');
    } finally {
      loadingOlderRef.current = false;
      setIsLoadingOlder(false);
    }
  }, [card.id, directorDebugMode, earliestTurnIndex, hasMoreOlder, isLoadingLatest]);

  const handleScrollBeginDrag = useCallback(() => {
    isUserDraggingRef.current = true;
  }, []);

  const handleScrollEndDrag = useCallback(() => {
    isUserDraggingRef.current = false;
  }, []);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } =
        event.nativeEvent;
      scrollMetricsRef.current = {
        offsetY: contentOffset.y,
        contentHeight: contentSize.height,
        layoutHeight: layoutMeasurement.height,
      };

      const distanceFromBottom =
        contentSize.height - (contentOffset.y + layoutMeasurement.height);
      const nextNearBottom = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD;
      if (nextNearBottom !== isNearBottomRef.current) {
        isNearBottomRef.current = nextNearBottom;
        setIsNearBottom(nextNearBottom);
      }

      // 仅在用户主动拖拽远离底部时记录“已上翻”，避免内容高度变化误判为上翻
      if (isUserDraggingRef.current && !nextNearBottom) {
        userDraggedAwayRef.current = true;
      } else if (nextNearBottom) {
        userDraggedAwayRef.current = false;
      }

      // 触顶自动加载更早历史
      if (
        contentOffset.y <= 72 &&
        hasMoreOlder &&
        !loadingOlderRef.current &&
        !isLoadingLatest &&
        mergedTurns.length > 0
      ) {
        void loadOlderTurns();
      }
    },
    [hasMoreOlder, isLoadingLatest, loadOlderTurns, mergedTurns.length],
  );

  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      const prevHeight = scrollMetricsRef.current.contentHeight;
      scrollMetricsRef.current.contentHeight = height;

      // 1. 补拉更早历史后的位置锚点补偿，避免视口跳动
      const anchor = pendingPrependAnchorRef.current;
      if (anchor) {
        const delta = height - anchor.prevContentHeight;
        if (delta > 0) {
          pendingPrependAnchorRef.current = null;
          listRef.current?.scrollToOffset({
            offset: anchor.prevOffsetY + delta,
            animated: false,
          });
        }
        return;
      }

      // 2. 首次进入卡片载入后直接滚至底部
      if (
        !isLoadingLatest &&
        initialScrolledCardRef.current !== card.id &&
        height > 0
      ) {
        initialScrolledCardRef.current = card.id;
        scrollToBottom(false);
        return;
      }

      // 3. 严格仅在「流式生成 / 发送等待中」且用户未手动上翻时跟随滚到底部；
      //    静态阅读时展开状态变动卡片/思考块/长文绝不抢夺滚动条！
      if (
        isActivelyGeneratingRef.current &&
        !userDraggedAwayRef.current &&
        initialScrolledCardRef.current === card.id &&
        height > prevHeight
      ) {
        const now = Date.now();
        if (now - lastStreamScrollAtRef.current >= 80) {
          lastStreamScrollAtRef.current = now;
          const layoutH = scrollMetricsRef.current.layoutHeight;
          if (layoutH > 0 && height > layoutH) {
            listRef.current?.scrollToOffset({
              offset: Math.max(0, height - layoutH),
              animated: false,
            });
          } else {
            listRef.current?.scrollToEnd({ animated: false });
          }
        }
      }
    },
    [card.id, isLoadingLatest, scrollToBottom],
  );

  const activeLiveStream = stream?.isStreaming ? stream : undefined;
  const isActivelyGenerating =
    isSubmitting || isRegenerating || Boolean(activeLiveStream);
  isActivelyGeneratingRef.current = isActivelyGenerating;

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

  const isOptimisticFulfilled = useMemo(() => {
    if (!optimisticMessage) {
      return false;
    }
    return mergedTurns.some(
      (t) =>
        t.origin === 'user' && t.turn_index > optimisticMessage.prevMaxTurnIndex,
    );
  }, [mergedTurns, optimisticMessage]);

  const shouldRenderTailOptimistic =
    Boolean(optimisticMessage) &&
    !isOptimisticFulfilled &&
    matchedTurnIdInList === null;

  const shouldRenderTailLiveAssistant =
    matchedTurnIdInList === null &&
    !isRegenerating &&
    !isOptimisticFulfilled &&
    (Boolean(activeLiveStream) || isSubmitting);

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
  const latestPersistedTurnStatus =
    mergedTurns.length > 0 ? mergedTurns[mergedTurns.length - 1].status : null;
  const effectiveBusy = isBusy || Boolean(activeLiveStream);

  // 生成生命周期追踪：流式生成完毕后，若用户未手动翻看历史，自动将最新一条消息从头定位到屏幕顶部方便完整阅读
  useEffect(() => {
    if (isActivelyGenerating) {
      wasGeneratingRef.current = true;
      return;
    }
    if (
      wasGeneratingRef.current &&
      !userDraggedAwayRef.current &&
      mergedTurns.length > 0 &&
      latestPersistedTurnStatus !== 'running'
    ) {
      wasGeneratingRef.current = false;
      const targetIndex = mergedTurns.length - 1;
      const timer = setTimeout(() => {
        try {
          listRef.current?.scrollToIndex({
            index: targetIndex,
            viewPosition: 0,
            animated: true,
          });
        } catch {
          listRef.current?.scrollToEnd({ animated: true });
        }
      }, 120);
      return () => clearTimeout(timer);
    }
  }, [isActivelyGenerating, latestPersistedTurnStatus, mergedTurns.length]);

  const handleStateChangesExpandedChange = useCallback(
    (turnId: string, expanded: boolean) => {
      setExpandedStateTurnIds((prev) => {
        const next = new Set(prev);
        if (expanded) {
          next.add(turnId);
        } else {
          next.delete(turnId);
        }
        return next;
      });
      // 若用户展开的是最新一条轮次的状态变动卡片，平滑向下露出刚展开的明细，绝不弹回上面的用户消息
      if (expanded && turnId === latestPersistedTurnId) {
        setTimeout(() => {
          listRef.current?.scrollToEnd({ animated: true });
        }, 90);
      }
    },
    [latestPersistedTurnId],
  );

  const handleScrollToIndexFailed = useCallback(
    (info: {
      index: number;
      highestMeasuredFrameIndex: number;
      averageItemLength: number;
    }) => {
      const approxOffset = Math.max(0, info.averageItemLength * info.index);
      listRef.current?.scrollToOffset({
        offset: approxOffset,
        animated: false,
      });
      setTimeout(() => {
        try {
          listRef.current?.scrollToIndex({
            index: info.index,
            viewPosition: 0,
            animated: true,
          });
        } catch {
          listRef.current?.scrollToEnd({ animated: true });
        }
      }, 100);
    },
    [],
  );

  const handleQuickRegenerate = useCallback(() => {
    void onRegenerate('main_only', null);
  }, [onRegenerate]);

  const handleOpenActionSheet = useCallback(
    (
      turn: TurnRecord,
      isLatest: boolean,
      initialPanel: TurnActionSheetInitialPanel = 'menu',
    ) => {
      setActionSheetState({ turn, isLatest, initialPanel });
    },
    [],
  );

  const handleConfirmRewind = useCallback(async () => {
    if (!rewindTarget || isConfirmingRewind) {
      return;
    }
    setIsConfirmingRewind(true);
    try {
      await onRewind(rewindTarget.turn_index);
      setRewindTarget(null);
    } finally {
      setIsConfirmingRewind(false);
    }
  }, [isConfirmingRewind, onRewind, rewindTarget]);

  const handleRequestRewindAndEdit = useCallback(
    (turn: TurnRecord, originalText: string) => {
      setRewindEditTarget({ turn, originalText });
    },
    [],
  );

  const handleConfirmRewindAndEdit = useCallback(async () => {
    if (!rewindEditTarget || !onRewindAndEdit || isConfirmingRewind) {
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
  }, [isConfirmingRewind, onRewindAndEdit, rewindEditTarget]);

  const renderItem = useCallback(
    ({ item: turn }: { item: TurnRecord }) => {
      const isBound = matchedTurnIdInList === turn.id;
      const boundStream = isBound
        ? activeLiveStream ?? pendingPlaceholder
        : undefined;
      const isLatest =
        turn.id === latestPersistedTurnId &&
        !shouldRenderTailOptimistic &&
        !shouldRenderTailLiveAssistant;

      return (
        <TurnRow
          cardId={card.id}
          cardName={narratorLabel(card, turn)}
          cardAvatarMediaId={card.avatar_media_id}
          turn={turn}
          stream={boundStream}
          isLatestTurn={isLatest}
          isBusy={effectiveBusy}
          onQuickRegenerate={handleQuickRegenerate}
          onOpenActionSheet={handleOpenActionSheet}
          onRequestRewindAndEdit={
            onRewindAndEdit ? handleRequestRewindAndEdit : undefined
          }
          stateChangesExpanded={expandedStateTurnIds.has(turn.id)}
          onStateChangesExpandedChange={handleStateChangesExpandedChange}
        />
      );
    },
    [
      activeLiveStream,
      card,
      effectiveBusy,
      expandedStateTurnIds,
      handleOpenActionSheet,
      handleQuickRegenerate,
      handleRequestRewindAndEdit,
      handleStateChangesExpandedChange,
      latestPersistedTurnId,
      matchedTurnIdInList,
      onRewindAndEdit,
      pendingPlaceholder,
      shouldRenderTailLiveAssistant,
      shouldRenderTailOptimistic,
    ],
  );

  const hasUserTurn = mergedTurns.some(
    (t) => t.origin === 'user' || t.turn_index > 1,
  );
  const showBriefInHeader = Boolean(
    card.player_brief?.trim() &&
      (!hasMoreOlder || earliestTurnIndex === null || earliestTurnIndex <= 1),
  );

  const listHeader = useMemo(() => {
    if (mergedTurns.length === 0) {
      return null;
    }
    return (
      <View>
        <View style={styles.historyHeader}>
          {isLoadingOlder ? (
            <View
              style={[
                styles.historyPill,
                { backgroundColor: colors.sidebar, borderRadius: radii.pill },
              ]}
            >
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                正在加载更早对话...
              </Text>
            </View>
          ) : olderError ? (
            <Pressable
              onPress={() => void loadOlderTurns()}
              style={[
                styles.historyPill,
                {
                  backgroundColor: colors.dangerSoft,
                  borderColor: colors.danger,
                  borderWidth: StyleSheet.hairlineWidth * 2,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <RefreshCw size={12} color={colors.danger} />
              <Text style={{ fontSize: 12, color: colors.danger }}>
                加载失败，点击重试
              </Text>
            </Pressable>
          ) : hasMoreOlder && earliestTurnIndex !== null && earliestTurnIndex > 1 ? (
            <Pressable
              onPress={() => void loadOlderTurns()}
              style={[
                styles.historyPill,
                { backgroundColor: colors.sidebar, borderRadius: radii.pill },
              ]}
            >
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                加载更早对话记录
              </Text>
            </Pressable>
          ) : (
            <Text style={{ fontSize: 11.5, color: colors.foregroundExtraMuted }}>
              已展示全部历史对话
            </Text>
          )}
        </View>
        {showBriefInHeader && card.player_brief ? (
          <PlayerBriefCard
            cardId={card.id}
            brief={card.player_brief}
            isFreshOpening={!hasUserTurn}
          />
        ) : null}
      </View>
    );
  }, [
    card.id,
    card.player_brief,
    colors,
    earliestTurnIndex,
    hasMoreOlder,
    hasUserTurn,
    isLoadingOlder,
    loadOlderTurns,
    mergedTurns.length,
    olderError,
    radii.pill,
    showBriefInHeader,
  ]);

  const greetingOptions = card.greetings ?? [];
  const selectedGreetingIndex = card.selected_greeting_index ?? 0;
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
      void queryClient.invalidateQueries({
        queryKey: queryKeys.cardStatePrefix(card.id),
      });
      const chosen = res.card.greetings?.[res.selected_greeting_index];
      if (chosen) {
        toast.success(`已切换开局：${chosen.label}`);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '切换开局失败');
    },
  });

  const handleSelectGreetingIndex = useCallback(
    (nextIdx: number) => {
      if (
        switchGreetingMutation.isPending ||
        nextIdx === selectedGreetingIndex ||
        nextIdx < 0 ||
        nextIdx >= greetingOptions.length
      ) {
        return;
      }
      switchGreetingMutation.mutate(nextIdx);
    },
    [greetingOptions.length, selectedGreetingIndex, switchGreetingMutation],
  );

  const listFooter = useMemo(() => {
    const switcher = canSwitchOpening ? (
      <View
        testID="chat-greeting-switcher"
        style={{
          marginHorizontal: 14,
          marginTop: 8,
          marginBottom: 14,
          padding: 12,
          borderRadius: radii.card,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.border,
          backgroundColor: colors.card,
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Sparkles size={14} color={colors.accent} />
            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.foreground }}>
              首聊前切换开局 ({selectedGreetingIndex + 1}/{greetingOptions.length})
            </Text>
          </View>
          <View style={{ flexDirection: 'row', gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="上一个开局"
              disabled={switchGreetingMutation.isPending}
              onPress={() =>
                handleSelectGreetingIndex(
                  (selectedGreetingIndex - 1 + greetingOptions.length) %
                    greetingOptions.length,
                )
              }
              style={{
                width: 28,
                height: 28,
                borderRadius: radii.md,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.border,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: colors.sidebar,
              }}
            >
              <ChevronLeft size={14} color={colors.foreground} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="下一个开局"
              disabled={switchGreetingMutation.isPending}
              onPress={() =>
                handleSelectGreetingIndex(
                  (selectedGreetingIndex + 1) % greetingOptions.length,
                )
              }
              style={{
                width: 28,
                height: 28,
                borderRadius: radii.md,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.border,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: colors.sidebar,
              }}
            >
              <ChevronRight size={14} color={colors.foreground} />
            </Pressable>
          </View>
        </View>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {greetingOptions.map((opt) => {
            const active = opt.index === selectedGreetingIndex;
            return (
              <Pressable
                key={opt.index}
                disabled={switchGreetingMutation.isPending}
                onPress={() => handleSelectGreetingIndex(opt.index)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: radii.pill,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: active ? colors.accent : colors.border,
                  backgroundColor: active ? colors.accentSoft : colors.sidebar,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: active ? '700' : '500',
                    color: active ? colors.accent : colors.foreground,
                  }}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    ) : null;

    if (!shouldRenderTailOptimistic && !shouldRenderTailLiveAssistant) {
      return switcher ?? <View style={{ height: 18 }} />;
    }
    return (
      <View style={[styles.turnRow, { paddingBottom: 18 }]}>
        {shouldRenderTailOptimistic && optimisticMessage ? (
          <UserBubble
            content={optimisticMessage.content}
            createdAt={optimisticMessage.createdAt}
            isOptimistic
          />
        ) : null}

        {shouldRenderTailLiveAssistant && tailStreamForRender ? (
          <AssistantTurn
            cardId={card.id}
            cardName={narratorLabel(card)}
            cardAvatarMediaId={card.avatar_media_id}
            stream={tailStreamForRender}
            isLatestTurn={false}
            isBusy
          />
        ) : null}
      </View>
    );
  }, [
    canSwitchOpening,
    card,
    colors,
    greetingOptions,
    handleSelectGreetingIndex,
    optimisticMessage,
    radii,
    selectedGreetingIndex,
    shouldRenderTailLiveAssistant,
    shouldRenderTailOptimistic,
    switchGreetingMutation.isPending,
    tailStreamForRender,
  ]);

  if (isLoadingLatest && mergedTurns.length === 0) {
    return <LoadingSpinner fullScreen label="正在载入对话记录..." />;
  }

  if (isLatestError && mergedTurns.length === 0) {
    return (
      <View style={[styles.centerState, { paddingHorizontal: spacing.xl }]}>
        <View
          style={[
            styles.errorIconBox,
            { backgroundColor: colors.dangerSoft, borderRadius: radii.card },
          ]}
        >
          <AlertCircle size={22} color={colors.danger} />
        </View>
        <Text
          style={{
            marginTop: spacing.md,
            fontSize: 15.5,
            fontWeight: '600',
            color: colors.foreground,
          }}
        >
          对话历史加载失败
        </Text>
        <Text
          style={{
            marginTop: spacing.xs,
            fontSize: 13,
            lineHeight: 19,
            color: colors.foregroundMuted,
            textAlign: 'center',
          }}
        >
          {latestError instanceof Error
            ? latestError.message
            : '请检查后端服务状态与网络连接'}
        </Text>
        <View style={{ marginTop: spacing.lg }}>
          <PrimaryButton
            label="重新加载"
            variant="secondary"
            icon={<RefreshCw size={15} color={colors.foreground} />}
            onPress={() => void refetchLatest()}
          />
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: canvasBg }]}>
      {!hasAnyContent ? (
        <View style={[styles.centerState, { paddingHorizontal: spacing.xl }]}>
          {card.player_brief?.trim() ? (
            <View style={{ width: '100%', marginBottom: spacing.md }}>
              <PlayerBriefCard
                cardId={card.id}
                brief={card.player_brief}
                isFreshOpening
              />
            </View>
          ) : null}
          <AuthImage
            mediaId={card.avatar_media_id}
            fallbackText={card.name}
            borderRadius={20}
            style={styles.welcomeAvatar}
          />
          <Text
            style={{
              marginTop: spacing.md,
              fontSize: 17.5,
              fontWeight: '600',
              color: colors.foreground,
              textAlign: 'center',
            }}
          >
            开启对话 · {narratorLabel(card)}
          </Text>
          <Text
            style={{
              marginTop: spacing.xs,
              fontSize: 13.5,
              lineHeight: 20,
              color: colors.foregroundMuted,
              textAlign: 'center',
              maxWidth: 300,
            }}
          >
            在下方输入你想说的话，或附带图片分享此刻的场景。开启「推进剧情」可主动唤醒幕后导演推动故事节奏。
          </Text>
          <View
            style={[
              styles.welcomeTip,
              {
                marginTop: spacing.lg,
                backgroundColor: colors.card,
                borderColor: colors.border,
                borderRadius: radii.pill,
              },
            ]}
          >
            <MessageSquare size={13} color={colors.accent} />
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              记忆、世界书与状态将自动演进并支持随时回溯
            </Text>
          </View>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={mergedTurns}
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          removeClippedSubviews={false}
          initialNumToRender={12}
          maxToRenderPerBatch={8}
          windowSize={9}
          ListHeaderComponent={listHeader}
          ListFooterComponent={listFooter}
          onScroll={handleScroll}
          onScrollBeginDrag={handleScrollBeginDrag}
          onScrollEndDrag={handleScrollEndDrag}
          onScrollToIndexFailed={handleScrollToIndexFailed}
          scrollEventThrottle={16}
          onContentSizeChange={handleContentSizeChange}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            paddingHorizontal: 14,
            paddingTop: spacing.sm,
            paddingBottom: spacing.md,
          }}
          showsVerticalScrollIndicator={false}
        />
      )}

      {/* 右下角「回到底部」悬浮圆钮 */}
      {!isNearBottom && hasAnyContent ? (
        <Pressable
          testID="chat-scroll-to-bottom-btn"
          accessibilityRole="button"
          accessibilityLabel="回到底部"
          onPress={() => scrollToBottom(true)}
          style={({ pressed }) => [
            styles.scrollBottomBtn,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
              borderRadius: radii.pill,
              opacity: pressed ? 0.85 : 1,
            },
          ]}
        >
          <ArrowDown size={19} color={colors.accent} />
        </Pressable>
      ) : null}

      {/* 单例消息轮次操作抽屉 */}
      <TurnActionSheet
        visible={Boolean(actionSheetState)}
        turn={actionSheetState?.turn ?? null}
        isLatestTurn={Boolean(actionSheetState?.isLatest)}
        isBusy={effectiveBusy}
        directorDebugMode={directorDebugMode}
        initialPanel={actionSheetState?.initialPanel ?? 'menu'}
        onClose={() => setActionSheetState(null)}
        onRegenerate={onRegenerate}
        onRequestRewind={(target) => setRewindTarget(target)}
        onTurnEdited={(updated) => {
          setOlderTurns((prev) =>
            prev.map((item) => (item.id === updated.id ? updated : item)),
          );
        }}
      />

      {/* 单例：回退并重新编辑用户消息确认弹窗 */}
      <ConfirmDialog
        testID="chat-rewind-edit-confirm-dialog"
        visible={Boolean(rewindEditTarget)}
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
        confirmLabel="回退并编辑"
        destructive
        loading={isConfirmingRewind}
        onCancel={() => setRewindEditTarget(null)}
        onConfirm={() => void handleConfirmRewindAndEdit()}
      />

      {/* 单例 Git 时空回退二次确认弹窗 */}
      <ConfirmDialog
        testID="chat-rewind-confirm-dialog"
        visible={Boolean(rewindTarget)}
        title={
          rewindTarget
            ? `确认回退到第 ${rewindTarget.turn_index} 轮？`
            : '确认回退？'
        }
        description={
          rewindTarget
            ? `此操作将通过 Git 同步回档该角色卡的世界书、记忆与结构化状态数值至第 ${rewindTarget.turn_index} 轮结束时的快照。第 ${rewindTarget.turn_index} 轮之后的全部对话记录、失效的上下文压缩与待执行后台任务将被永久清除，无法撤销。`
            : undefined
        }
        confirmLabel="确认回退"
        destructive
        loading={isConfirmingRewind}
        onCancel={() => setRewindTarget(null)}
        onConfirm={() => void handleConfirmRewind()}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    position: 'relative',
  },
  turnRow: {
    gap: 12,
    paddingBottom: 18,
  },
  historyHeader: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    marginBottom: 4,
  },
  historyPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  centerState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  errorIconBox: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  welcomeAvatar: {
    width: 64,
    height: 64,
  },
  welcomeTip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  scrollBottomBtn: {
    position: 'absolute',
    right: 14,
    bottom: 12,
    width: 44,
    height: 44,
    borderWidth: StyleSheet.hairlineWidth * 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
