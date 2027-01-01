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
  type CellRendererProps,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  MessageSquare,
  RefreshCw,
  Sparkles,
} from 'lucide-react-native';
import {
  listModels,
  listTurns,
  queryKeys,
  selectCardGreeting,
} from '@/api/endpoints';
import { toast } from '@/components/common';
import type {
  CardRecord,
  RegenerateMode,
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
import {
  collectSlidOutTurns,
  computePostGenerationScrollTarget,
  evaluateBottomSeekStep,
  isMainReplyActivelyStreaming,
  mergePreservedOlderTurns,
  RETAINED_OLDER_TURNS_ON_BOTTOM,
  shouldAutoLoadOlderTurns,
  shouldInferLegacyStateSettling,
  shouldShowScrollFabGroup,
  shouldSkipPostGenerationScrollToStart,
} from './messageListHelpers';

const PAGE_SIZE = 50;
const NEAR_BOTTOM_THRESHOLD = 80;
const NEAR_TOP_THRESHOLD = 160;
const STREAM_SCROLL_THROTTLE_MS = 100;
const SCROLL_FAB_HIDE_DELAY_MS = 1000;
const SCROLL_FAB_MOMENTUM_END_DELAY_MS = 800;
const BOTTOM_SEEK_POLL_INTERVAL_MS = 56;
const BOTTOM_SEEK_ANIMATION_HOLD_MS = 280;
const BOTTOM_SEEK_MAX_DURATION_MS = 2800;
const MAINTAIN_VISIBLE_POSITION_CONFIG = { minIndexForVisible: 0 } as const;
const EMPTY_TURNS: TurnRecord[] = [];

export interface OptimisticUserMessage {
  id: string;
  content: UserContentBlock[];
  createdAt: number;
  prevMaxTurnIndex: number;
}

type MessageListItem =
  | {
      kind: 'persisted';
      slotKey: string;
      turnIndex: number;
      turn: TurnRecord;
    }
  | {
      kind: 'live_tail';
      slotKey: string;
      turnIndex: number;
      optimistic: OptimisticUserMessage | null;
      showLiveAssistant: boolean;
    };

interface SlotLayoutRecord {
  cellTopY?: number;
  cellHeight?: number;
  assistantOffsetY?: number;
  assistantHeight?: number;
}

export interface MessageListProps {
  card: CardRecord;
  optimisticMessage: OptimisticUserMessage | null;
  isSubmitting: boolean;
  isRegenerating: boolean;
  isRegeneratingState?: boolean;
  isSelectingVariant?: boolean;
  regeneratingTurnId?: string | null;
  isBusy: boolean;
  rewindVersion: number;
  scrollTrigger: number;
  onRegenerate: (
    mode: RegenerateMode,
    hint?: string | null,
  ) => Promise<void>;
  onSelectVariant?: (
    turnId: string,
    variantIndex: number,
  ) => Promise<void> | void;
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

/**
 * 仅在列表末尾存在活跃新回复流时挂载的独立订阅容器：
 * 将 32ms 高频增量文本订阅彻底隔离在本组件内部，避免流式期间整棵 MessageList 与 FlatList 重渲染。
 */
const LiveTailAssistant = memo(function LiveTailAssistant({
  cardId,
  cardName,
  cardAvatarMediaId,
  pendingPlaceholder,
}: {
  cardId: string;
  cardName: string;
  cardAvatarMediaId?: string | null;
  pendingPlaceholder: CardStreamState;
}) {
  const liveStream = useStreamStore((s) => s.streamsByCard[cardId]);
  const streamForRender = liveStream?.isStreaming
    ? liveStream
    : pendingPlaceholder;

  return (
    <AssistantTurn
      cardId={cardId}
      cardName={cardName}
      cardAvatarMediaId={cardAvatarMediaId}
      stream={streamForRender}
      isLatestTurn={false}
      isBusy
    />
  );
});

/**
 * 仅在原地重生成或已落库 running 轮次绑定活跃流时挂载的局部流订阅包装器：
 * 普通历史轮次绝不订阅高频流状态，保持零重渲染开销。
 */
const BoundAssistantTurn = memo(function BoundAssistantTurn({
  cardId,
  cardName,
  cardAvatarMediaId = null,
  turn,
  pendingPlaceholder,
  isLatestTurn,
  isBusy,
  stateEnabled,
  isRegeneratingState,
  isSelectingVariant,
  fallbackContextWindow,
  onQuickRegenerate,
  onRegenerateState,
  onSelectVariant,
  onOpenActionSheet,
  stateChangesExpanded,
  onStateChangesExpandedChange,
}: {
  cardId: string;
  cardName: string;
  cardAvatarMediaId?: string | null;
  turn: TurnRecord;
  pendingPlaceholder: CardStreamState;
  isLatestTurn: boolean;
  isBusy: boolean;
  stateEnabled: boolean;
  isRegeneratingState: boolean;
  isSelectingVariant: boolean;
  fallbackContextWindow?: number | null;
  onQuickRegenerate: () => void;
  onRegenerateState: () => void;
  onSelectVariant?: (turnId: string, variantIndex: number) => void;
  onOpenActionSheet: (
    turn: TurnRecord,
    isLatest: boolean,
    initialPanel?: TurnActionSheetInitialPanel,
  ) => void;
  stateChangesExpanded?: boolean;
  onStateChangesExpandedChange?: (turnId: string, expanded: boolean) => void;
}) {
  const liveStream = useStreamStore((s) => s.streamsByCard[cardId]);
  const boundStream = liveStream?.isStreaming ? liveStream : pendingPlaceholder;

  return (
    <AssistantTurn
      cardId={cardId}
      cardName={cardName}
      cardAvatarMediaId={cardAvatarMediaId}
      turn={turn}
      stream={boundStream}
      isLatestTurn={isLatestTurn}
      isBusy={isBusy}
      stateEnabled={stateEnabled}
      isRegeneratingState={isRegeneratingState}
      isSelectingVariant={isSelectingVariant}
      fallbackContextWindow={fallbackContextWindow}
      onQuickRegenerate={onQuickRegenerate}
      onRegenerateState={onRegenerateState}
      onSelectVariant={onSelectVariant}
      onOpenActionSheet={onOpenActionSheet}
      stateChangesExpanded={stateChangesExpanded}
      onStateChangesExpandedChange={onStateChangesExpandedChange}
    />
  );
});

/**
 * 列表末尾原地活跃流式行（与落库后的持久化行共享同一 slotKey，杜绝 Footer 卸载坍缩）：
 * 包含乐观用户气泡（3楼）与隔离高频订阅的角色流式回复卡片（4楼）。
 */
const LiveTailRow = memo(function LiveTailRow({
  slotKey,
  cardId,
  cardName,
  cardAvatarMediaId,
  optimistic,
  showLiveAssistant,
  pendingPlaceholder,
  onAssistantLayout,
  onAssistantRef,
}: {
  slotKey: string;
  cardId: string;
  cardName: string;
  cardAvatarMediaId?: string | null;
  optimistic: OptimisticUserMessage | null;
  showLiveAssistant: boolean;
  pendingPlaceholder: CardStreamState;
  onAssistantLayout?: (slotKey: string, offsetY: number, height: number) => void;
  onAssistantRef?: (slotKey: string, node: View | null) => void;
}) {
  const handleAssistantLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { y, height } = event.nativeEvent.layout;
      onAssistantLayout?.(slotKey, y, height);
    },
    [onAssistantLayout, slotKey],
  );

  const handleAssistantRef = useCallback(
    (node: View | null) => {
      onAssistantRef?.(slotKey, node);
    },
    [onAssistantRef, slotKey],
  );

  const { colors, radii } = useTheme();
  return (
    <View style={styles.turnRow}>
      {optimistic ? (
        optimistic.content.length > 0 ? (
          <UserBubble
            content={optimistic.content}
            createdAt={optimistic.createdAt}
            isOptimistic
          />
        ) : (
          <View style={{ alignItems: 'flex-end', paddingRight: 4 }}>
            <View
              style={{
                paddingHorizontal: 11,
                paddingVertical: 5,
                borderRadius: radii.pill,
                borderWidth: StyleSheet.hairlineWidth * 2,
                borderColor: colors.border,
                backgroundColor: colors.sidebar,
              }}
            >
              <Text style={{ fontSize: 11.5, fontWeight: '500', color: colors.foregroundMuted }}>
                静观其变 · 继续推进
              </Text>
            </View>
          </View>
        )
      ) : null}

      {showLiveAssistant ? (
        <View
          ref={handleAssistantRef}
          collapsable={false}
          onLayout={handleAssistantLayout}
        >
          <LiveTailAssistant
            cardId={cardId}
            cardName={cardName}
            cardAvatarMediaId={cardAvatarMediaId}
            pendingPlaceholder={pendingPlaceholder}
          />
        </View>
      ) : null}
    </View>
  );
});

interface TurnRowProps {
  slotKey: string;
  cardId: string;
  cardName: string;
  cardAvatarMediaId?: string | null;
  turn: TurnRecord;
  isBoundToLiveStream: boolean;
  pendingPlaceholder: CardStreamState;
  isLatestTurn: boolean;
  isBusy: boolean;
  stateEnabled: boolean;
  isRegeneratingState: boolean;
  isSelectingVariant: boolean;
  fallbackContextWindow?: number | null;
  onQuickRegenerate: () => void;
  onRegenerateState: () => void;
  onSelectVariant?: (turnId: string, variantIndex: number) => void;
  onOpenActionSheet: (
    turn: TurnRecord,
    isLatest: boolean,
    initialPanel?: TurnActionSheetInitialPanel,
  ) => void;
  onRequestRewindAndEdit?: (turn: TurnRecord, originalText: string) => void;
  stateChangesExpanded?: boolean;
  onStateChangesExpandedChange?: (turnId: string, expanded: boolean) => void;
  onAssistantLayout?: (slotKey: string, offsetY: number, height: number) => void;
  onAssistantRef?: (slotKey: string, node: View | null) => void;
}

/**
 * 记忆化单轮对话行：流式期间未绑定活跃流的历史轮次全部被 memo 冻结跳过。
 */
const TurnRow = memo(function TurnRow({
  slotKey,
  cardId,
  cardName,
  cardAvatarMediaId = null,
  turn,
  isBoundToLiveStream,
  pendingPlaceholder,
  isLatestTurn,
  isBusy,
  stateEnabled,
  isRegeneratingState,
  isSelectingVariant,
  fallbackContextWindow = null,
  onQuickRegenerate,
  onRegenerateState,
  onSelectVariant,
  onOpenActionSheet,
  onRequestRewindAndEdit,
  stateChangesExpanded,
  onStateChangesExpandedChange,
  onAssistantLayout,
  onAssistantRef,
}: TurnRowProps) {
  const handleUserRewindAndEdit = useCallback(
    (originalText: string) => {
      onRequestRewindAndEdit?.(turn, originalText);
    },
    [onRequestRewindAndEdit, turn],
  );

  const handleAssistantLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { y, height } = event.nativeEvent.layout;
      onAssistantLayout?.(slotKey, y, height);
    },
    [onAssistantLayout, slotKey],
  );

  const handleAssistantRef = useCallback(
    (node: View | null) => {
      onAssistantRef?.(slotKey, node);
    },
    [onAssistantRef, slotKey],
  );

  const { colors, radii } = useTheme();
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
      ) : turn.origin === 'user' && turn.user_content.length === 0 ? (
        <View style={{ alignItems: 'flex-end', paddingRight: 4 }}>
          <View
            style={{
              paddingHorizontal: 11,
              paddingVertical: 5,
              borderRadius: radii.pill,
              borderWidth: StyleSheet.hairlineWidth * 2,
              borderColor: colors.border,
              backgroundColor: colors.sidebar,
            }}
          >
            <Text style={{ fontSize: 11.5, fontWeight: '500', color: colors.foregroundMuted }}>
              静观其变 · 继续推进
            </Text>
          </View>
        </View>
      ) : null}

      <View
        ref={handleAssistantRef}
        collapsable={false}
        onLayout={handleAssistantLayout}
      >
        {isBoundToLiveStream ? (
          <BoundAssistantTurn
            cardId={cardId}
            cardName={cardName}
            cardAvatarMediaId={cardAvatarMediaId}
            turn={turn}
            pendingPlaceholder={pendingPlaceholder}
            isLatestTurn={isLatestTurn}
            isBusy={isBusy}
            stateEnabled={stateEnabled}
            isRegeneratingState={isRegeneratingState}
            isSelectingVariant={isSelectingVariant}
            fallbackContextWindow={fallbackContextWindow}
            onQuickRegenerate={onQuickRegenerate}
            onRegenerateState={onRegenerateState}
            onSelectVariant={onSelectVariant}
            onOpenActionSheet={onOpenActionSheet}
            stateChangesExpanded={stateChangesExpanded}
            onStateChangesExpandedChange={onStateChangesExpandedChange}
          />
        ) : (
          <AssistantTurn
            cardId={cardId}
            cardName={cardName}
            cardAvatarMediaId={cardAvatarMediaId}
            turn={turn}
            isLatestTurn={isLatestTurn}
            isBusy={isBusy}
            stateEnabled={stateEnabled}
            isRegeneratingState={isRegeneratingState}
            isSelectingVariant={isSelectingVariant}
            fallbackContextWindow={fallbackContextWindow}
            onQuickRegenerate={onQuickRegenerate}
            onRegenerateState={onRegenerateState}
            onSelectVariant={onSelectVariant}
            onOpenActionSheet={onOpenActionSheet}
            stateChangesExpanded={stateChangesExpanded}
            onStateChangesExpandedChange={onStateChangesExpandedChange}
          />
        )}
      </View>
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
}: MessageListProps) {
  const { colors, radii, spacing } = useTheme();
  const canvasBg = colors.background;
  const queryClient = useQueryClient();
  // 仅订阅流式开关、turnId 与低频阶段标量，将 32ms 高频正文更新隔离到子组件
  const isLiveStreaming = useStreamStore((s) =>
    Boolean(s.streamsByCard[card.id]?.isStreaming),
  );
  const liveStreamTurnId = useStreamStore((s) => {
    const st = s.streamsByCard[card.id];
    return st?.isStreaming ? st.turnId : null;
  });
  const liveStreamPhase = useStreamStore((s) => {
    const st = s.streamsByCard[card.id];
    return st?.isStreaming ? st.phase : null;
  });
  const supportsStatePhase = useStreamStore((s) => {
    const st = s.streamsByCard[card.id];
    return Boolean(st?.isStreaming && st.supportsStatePhase);
  });
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);

  const listRef = useRef<FlatList<MessageListItem> | null>(null);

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

  const {
    data: latestTurnsData,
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
  const latestTurns = latestTurnsData ?? EMPTY_TURNS;

  const [olderTurns, setOlderTurns] = useState<TurnRecord[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = useState(true);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [holdOlderScrollAnchor, setHoldOlderScrollAnchor] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [isNearTop, setIsNearTop] = useState(true);
  const [isScrollFabVisible, setIsScrollFabVisible] = useState(false);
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
  const isNearTopRef = useRef(true);
  const isScrollFabVisibleRef = useRef(false);
  const scrollFabHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const listItemsRef = useRef<MessageListItem[]>([]);
  const bottomSeekTimerRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );
  const bottomSeekRef = useRef<{
    active: boolean;
    cardId: string;
    reason: 'initial' | 'manual' | 'trigger';
    preferAnimated: boolean;
    startedAt: number;
    lastHeightGrowthAt: number;
    attempts: number;
    animatingUntil: number;
    lastDispatchedOffset: number | null;
  }>({
    active: false,
    cardId: '',
    reason: 'initial',
    preferAnimated: false,
    startedAt: 0,
    lastHeightGrowthAt: 0,
    attempts: 0,
    animatingUntil: 0,
    lastDispatchedOffset: null,
  });
  const driveBottomSeekRef = useRef<() => void>(() => {});
  const userDraggedAwayRef = useRef(false);
  const userTouchSessionRef = useRef(false);
  const userTouchedAfterSettleRef = useRef(false);
  const isUserDraggingRef = useRef(false);
  const isUserMomentumRef = useRef(false);
  const isActivelyGeneratingRef = useRef(false);
  const isMainGeneratingRef = useRef(false);
  const wasMainGeneratingRef = useRef(false);
  const hasSettledMainInCurrentRunRef = useRef(false);
  const generatingSlotKeyRef = useRef<string | null>(null);
  const settledScrollDoneSlotRef = useRef<string | null>(null);
  const lastStreamScrollAtRef = useRef(0);
  const lastOffsetYRef = useRef(0);
  const initialScrolledCardRef = useRef<string | null>(null);
  const initialScrollSettlingUntilRef = useRef(0);
  const loadingOlderRef = useRef(false);
  const lastOlderLoadDoneAtRef = useRef(0);
  const scrollMetricsRef = useRef({
    offsetY: 0,
    contentHeight: 0,
    layoutHeight: 0,
  });
  const slotLayoutMapRef = useRef<Map<string, SlotLayoutRecord>>(new Map());
  const assistantViewRefsMapRef = useRef<Map<string, View>>(new Map());
  const footerHeightRef = useRef(18);
  const pendingPostGenSlotKeyRef = useRef<string | null>(null);
  const pendingScrollTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(
    new Set(),
  );
  const performPostGenerationScrollRef = useRef<
    (
      targetSlotKey: string,
      options?: { allowStaleContentHeight?: boolean; isVerification?: boolean },
    ) => boolean
  >(() => false);
  const scheduleScrollTaskRef = useRef<
    (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  >(() => setTimeout(() => {}, 0));
  const listContextKey = `${card.id}|${directorDebugMode ? '1' : '0'}|${rewindVersion}`;
  const prevLatestContextRef = useRef<string>(listContextKey);
  const prevLatestTurnsRef = useRef<TurnRecord[]>([]);
  const debugModeRef = useRef(directorDebugMode);
  debugModeRef.current = directorDebugMode;

  const clearPendingScrollTimers = useCallback(() => {
    for (const timer of pendingScrollTimersRef.current) {
      clearTimeout(timer);
    }
    pendingScrollTimersRef.current.clear();
  }, []);

  const clearScrollFabHideTimer = useCallback(() => {
    if (scrollFabHideTimerRef.current !== null) {
      clearTimeout(scrollFabHideTimerRef.current);
      scrollFabHideTimerRef.current = null;
    }
  }, []);

  const hideScrollFabImmediate = useCallback(() => {
    clearScrollFabHideTimer();
    if (isScrollFabVisibleRef.current) {
      isScrollFabVisibleRef.current = false;
      setIsScrollFabVisible(false);
    }
  }, [clearScrollFabHideTimer]);

  const showScrollFab = useCallback(() => {
    clearScrollFabHideTimer();
    const { contentHeight, layoutHeight } = scrollMetricsRef.current;
    const isScrollable =
      (layoutHeight > 0 && contentHeight > layoutHeight + 24) ||
      !isNearTopRef.current ||
      !isNearBottomRef.current;
    if (isScrollable && !isScrollFabVisibleRef.current) {
      isScrollFabVisibleRef.current = true;
      setIsScrollFabVisible(true);
    }
  }, [clearScrollFabHideTimer]);

  const scheduleHideScrollFab = useCallback(
    (delayMs: number = SCROLL_FAB_HIDE_DELAY_MS) => {
      clearScrollFabHideTimer();
      scrollFabHideTimerRef.current = setTimeout(() => {
        scrollFabHideTimerRef.current = null;
        if (!isUserDraggingRef.current && isScrollFabVisibleRef.current) {
          isScrollFabVisibleRef.current = false;
          setIsScrollFabVisible(false);
        }
      }, delayMs);
    },
    [clearScrollFabHideTimer],
  );

  const stopBottomSeek = useCallback(() => {
    if (bottomSeekTimerRef.current !== null) {
      clearInterval(bottomSeekTimerRef.current);
      bottomSeekTimerRef.current = null;
    }
    if (
      bottomSeekRef.current.active &&
      bottomSeekRef.current.reason === 'initial'
    ) {
      initialScrollSettlingUntilRef.current = 0;
    }
    bottomSeekRef.current.active = false;
    bottomSeekRef.current.animatingUntil = 0;
    bottomSeekRef.current.lastDispatchedOffset = null;
  }, []);

  const scheduleScrollTask = useCallback(
    (fn: () => void, delayMs: number): ReturnType<typeof setTimeout> => {
      const timer = setTimeout(() => {
        pendingScrollTimersRef.current.delete(timer);
        fn();
      }, delayMs);
      pendingScrollTimersRef.current.add(timer);
      return timer;
    },
    [],
  );
  scheduleScrollTaskRef.current = scheduleScrollTask;

  // 组件卸载时彻底清理所有挂起的滚动、寻底与悬浮按钮定时器
  useEffect(() => {
    return () => {
      clearPendingScrollTimers();
      clearScrollFabHideTimer();
      stopBottomSeek();
    };
  }, [clearPendingScrollTimers, clearScrollFabHideTimer, stopBottomSeek]);

  // 切卡或回退时重置更早分页、滚动任务与弹窗状态
  useEffect(() => {
    clearPendingScrollTimers();
    hideScrollFabImmediate();
    stopBottomSeek();
    setOlderTurns([]);
    setHasMoreOlder(true);
    setIsLoadingOlder(false);
    setHoldOlderScrollAnchor(false);
    setOlderError(null);
    setExpandedStateTurnIds(new Set());
    setActionSheetState(null);
    setRewindTarget(null);
    setRewindEditTarget(null);
    setIsConfirmingRewind(false);
    loadingOlderRef.current = false;
    lastOlderLoadDoneAtRef.current = 0;
    wasMainGeneratingRef.current = false;
    hasSettledMainInCurrentRunRef.current = false;
    generatingSlotKeyRef.current = null;
    settledScrollDoneSlotRef.current = null;
    userDraggedAwayRef.current = false;
    userTouchSessionRef.current = false;
    userTouchedAfterSettleRef.current = false;
    isUserDraggingRef.current = false;
    isUserMomentumRef.current = false;
    pendingPostGenSlotKeyRef.current = null;
    slotLayoutMapRef.current.clear();
    assistantViewRefsMapRef.current.clear();
    prevLatestTurnsRef.current = [];
  }, [
    card.id,
    clearPendingScrollTimers,
    hideScrollFabImmediate,
    rewindVersion,
    stopBottomSeek,
  ]);

  // 切换导演调试视角时清理已加载分页与 debug 缓存防剧透残留
  useEffect(() => {
    clearPendingScrollTimers();
    hideScrollFabImmediate();
    stopBottomSeek();
    setOlderTurns([]);
    setHasMoreOlder(true);
    setIsLoadingOlder(false);
    setOlderError(null);
    loadingOlderRef.current = false;
    lastOlderLoadDoneAtRef.current = 0;
    pendingPostGenSlotKeyRef.current = null;
    settledScrollDoneSlotRef.current = null;
    userTouchedAfterSettleRef.current = false;
    slotLayoutMapRef.current.clear();
    assistantViewRefsMapRef.current.clear();
    prevLatestTurnsRef.current = [];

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
  }, [
    card.id,
    clearPendingScrollTimers,
    directorDebugMode,
    hideScrollFabImmediate,
    queryClient,
    stopBottomSeek,
  ]);

  useEffect(() => {
    initialScrolledCardRef.current = null;
    initialScrollSettlingUntilRef.current = 0;
    isNearBottomRef.current = true;
    isNearTopRef.current = true;
    hideScrollFabImmediate();
    stopBottomSeek();
    userDraggedAwayRef.current = false;
    userTouchSessionRef.current = false;
    isUserDraggingRef.current = false;
    isUserMomentumRef.current = false;
    lastOffsetYRef.current = 0;
    scrollMetricsRef.current = { offsetY: 0, contentHeight: 0, layoutHeight: 0 };
    setIsNearBottom(true);
    setIsNearTop(true);
  }, [card.id, hideScrollFabImmediate, stopBottomSeek]);

  // 同步捕捉超 50 轮最新页滑动窗口右移被挤出的头部旧轮次，零帧丢失并防止 FlatList 全表索引错位
  const slidOutInCurrentRender = useMemo<TurnRecord[]>(() => {
    if (prevLatestContextRef.current !== listContextKey) {
      return [];
    }
    return collectSlidOutTurns(prevLatestTurnsRef.current, latestTurns, PAGE_SIZE);
  }, [latestTurns, listContextKey]);

  useEffect(() => {
    if (prevLatestContextRef.current !== listContextKey) {
      prevLatestContextRef.current = listContextKey;
      prevLatestTurnsRef.current = latestTurns;
      return;
    }

    const prevLatest = prevLatestTurnsRef.current;
    if (slidOutInCurrentRender.length > 0) {
      setOlderTurns((prev) =>
        mergePreservedOlderTurns(prev, slidOutInCurrentRender),
      );
    } else if (
      prevLatest.length > 0 &&
      latestTurns.length > 0 &&
      latestTurns[latestTurns.length - 1].turn_index <
        prevLatest[prevLatest.length - 1].turn_index
    ) {
      // 外部触发时空回退时同步收敛已缓存的更早历史
      const maxIndex = latestTurns[latestTurns.length - 1].turn_index;
      setOlderTurns((prev) =>
        prev.filter((item) => item.turn_index <= maxIndex),
      );
    }
    prevLatestTurnsRef.current = latestTurns;
  }, [latestTurns, listContextKey, slidOutInCurrentRender]);

  // 合并更早历史与最新页并按 turn_index 严格升序
  const mergedTurns = useMemo<TurnRecord[]>(() => {
    if (
      latestTurns.length === 0 &&
      olderTurns.length === 0 &&
      slidOutInCurrentRender.length === 0
    ) {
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
      for (const turn of slidOutInCurrentRender) {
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
  }, [latestTurns, olderTurns, slidOutInCurrentRender]);

  const earliestTurnIndex =
    mergedTurns.length > 0 ? mergedTurns[0].turn_index : null;

  useEffect(() => {
    if (isLoadingLatest) {
      return;
    }
    if (earliestTurnIndex !== null && earliestTurnIndex <= 1) {
      setHasMoreOlder(false);
    } else if (olderTurns.length === 0 && latestTurns.length < PAGE_SIZE) {
      setHasMoreOlder(false);
    }
  }, [earliestTurnIndex, isLoadingLatest, latestTurns.length, olderTurns.length]);

  // 释放超出近期缓冲的远端早期分页（仅在主动回底或发新消息时调用，避免静态阅读中途改写 FlatList 索引）
  const releaseDistantOlderTurns = useCallback(() => {
    setOlderTurns((prev) => {
      if (prev.length <= RETAINED_OLDER_TURNS_ON_BOTTOM) {
        return prev;
      }
      // 头部裁剪会整体平移后续项的纵坐标，清空旧缓存防止寻底读取过期坐标
      slotLayoutMapRef.current.clear();
      setHasMoreOlder(true);
      return prev.slice(prev.length - RETAINED_OLDER_TURNS_ON_BOTTOM);
    });
  }, []);

  /**
   * 优先直调原生 ScrollView.scrollToEnd，规避 FlatList.scrollToEnd 基于未测高估算偏移回跳的问题。
   * 当非强制调用（force=false）且本轮主模型已进入状态师结算/待跳开头阶段时严格拦截，杜绝迟到贴底反扑。
   */
  const scrollToNativeBottom = useCallback((animated = false, force = false) => {
    const list = listRef.current;
    if (!list) {
      return;
    }
    if (
      !force &&
      (hasSettledMainInCurrentRunRef.current ||
        pendingPostGenSlotKeyRef.current !== null)
    ) {
      return;
    }
    isUserMomentumRef.current = false;
    try {
      const { contentHeight, layoutHeight } = scrollMetricsRef.current;
      if (layoutHeight > 0 && contentHeight > layoutHeight + NEAR_TOP_THRESHOLD) {
        if (isNearTopRef.current) {
          isNearTopRef.current = false;
          setIsNearTop(false);
        }
      }
      const responder = list.getScrollResponder?.() as
        | { scrollToEnd?: (options?: { animated?: boolean }) => void }
        | null
        | undefined;
      if (responder && typeof responder.scrollToEnd === 'function') {
        responder.scrollToEnd({ animated });
        return;
      }
      if (layoutHeight > 0 && contentHeight > layoutHeight) {
        list.scrollToOffset({
          offset: Math.max(0, contentHeight - layoutHeight),
          animated,
        });
        return;
      }
      list.scrollToEnd({ animated });
    } catch {
      // 列表尚未完成初次测量时静默忽略
    }
  }, []);

  /**
   * 闭环直达最新楼层推进器：
   * 规避 React Native VirtualizedList 无 getItemLayout 时尾项占位被 constrainToMeasured 截断为 0 的问题，
   * 持续推进虚拟化挂载窗口直至最后一个列表项（最新楼层）完成原生测高并稳稳贴底。
   */
  const driveBottomSeek = useCallback(() => {
    const seek = bottomSeekRef.current;
    if (!seek.active) {
      return;
    }
    if (seek.cardId !== card.id) {
      stopBottomSeek();
      return;
    }
    if (
      seek.reason !== 'manual' &&
      (hasSettledMainInCurrentRunRef.current ||
        pendingPostGenSlotKeyRef.current !== null)
    ) {
      stopBottomSeek();
      return;
    }

    const now = Date.now();
    if (now < seek.animatingUntil) {
      return;
    }

    const items = listItemsRef.current;
    const lastItem = items.length > 0 ? items[items.length - 1] : null;
    const lastLayout = lastItem
      ? slotLayoutMapRef.current.get(lastItem.slotKey)
      : undefined;
    const isLastItemMeasured = Boolean(
      lastLayout &&
        lastLayout.cellTopY !== undefined &&
        lastLayout.cellHeight !== undefined &&
        lastLayout.cellHeight > 0,
    );

    const decision = evaluateBottomSeekStep({
      itemCount: items.length,
      layoutHeight: scrollMetricsRef.current.layoutHeight,
      contentHeight: scrollMetricsRef.current.contentHeight,
      offsetY: scrollMetricsRef.current.offsetY,
      isLastItemMeasured,
      lastItemTopY: lastLayout?.cellTopY ?? null,
      lastItemHeight: lastLayout?.cellHeight ?? null,
      preferAnimated: seek.preferAnimated,
      msSinceLastHeightGrowth: now - seek.lastHeightGrowthAt,
      elapsedMs: now - seek.startedAt,
      attempts: seek.attempts,
      maxDurationMs: BOTTOM_SEEK_MAX_DURATION_MS,
    });

    if (decision.kind === 'done') {
      stopBottomSeek();
      return;
    }
    if (decision.kind === 'wait_layout' || decision.kind === 'hold_settle') {
      return;
    }

    seek.attempts += 1;
    if (decision.animated) {
      seek.animatingUntil = now + BOTTOM_SEEK_ANIMATION_HOLD_MS;
    } else {
      seek.animatingUntil = 0;
    }

    const prevDispatched = seek.lastDispatchedOffset;
    seek.lastDispatchedOffset = decision.targetOffset;
    scrollToNativeBottom(decision.animated, true);

    // 若无动画推进时原生 scrollToEnd 尚未将偏移推至目标区，补发 scrollToOffset 强制驱动虚拟列表扩展下一批
    if (
      !decision.animated &&
      decision.targetOffset > 0 &&
      (Math.abs(scrollMetricsRef.current.offsetY - (prevDispatched ?? -1)) > 24 ||
        scrollMetricsRef.current.offsetY + scrollMetricsRef.current.layoutHeight <
          decision.targetOffset)
    ) {
      try {
        listRef.current?.scrollToOffset({
          offset: decision.targetOffset,
          animated: false,
        });
      } catch {
        // 列表尚未完成初次测量时静默忽略
      }
    }
  }, [card.id, scrollToNativeBottom, stopBottomSeek]);
  driveBottomSeekRef.current = driveBottomSeek;

  const startBottomSeek = useCallback(
    (reason: 'initial' | 'manual' | 'trigger', preferAnimated: boolean) => {
      stopBottomSeek();
      const now = Date.now();
      if (reason === 'initial') {
        initialScrolledCardRef.current = card.id;
        initialScrollSettlingUntilRef.current =
          now + BOTTOM_SEEK_MAX_DURATION_MS;
      }
      bottomSeekRef.current = {
        active: true,
        cardId: card.id,
        reason,
        preferAnimated,
        startedAt: now,
        lastHeightGrowthAt: now,
        attempts: 0,
        animatingUntil: 0,
        lastDispatchedOffset: null,
      };
      driveBottomSeek();
      if (bottomSeekRef.current.active) {
        bottomSeekTimerRef.current = setInterval(() => {
          driveBottomSeekRef.current();
        }, BOTTOM_SEEK_POLL_INTERVAL_MS);
      }
    },
    [card.id, driveBottomSeek, stopBottomSeek],
  );

  const scrollToTop = useCallback(
    (animated = true) => {
      clearPendingScrollTimers();
      stopBottomSeek();
      hideScrollFabImmediate();
      pendingPostGenSlotKeyRef.current = null;
      userDraggedAwayRef.current = true;
      isNearTopRef.current = true;
      setIsNearTop(true);
      const { contentHeight, layoutHeight } = scrollMetricsRef.current;
      if (layoutHeight > 0 && contentHeight > layoutHeight + NEAR_BOTTOM_THRESHOLD) {
        isNearBottomRef.current = false;
        setIsNearBottom(false);
      }
      try {
        listRef.current?.scrollToOffset({ offset: 0, animated });
      } catch {
        // 列表尚未完成初次测量时静默忽略
      }
    },
    [clearPendingScrollTimers, hideScrollFabImmediate, stopBottomSeek],
  );

  const scrollToBottom = useCallback(
    (animated = true) => {
      clearPendingScrollTimers();
      hideScrollFabImmediate();
      pendingPostGenSlotKeyRef.current = null;
      userDraggedAwayRef.current = false;
      isNearBottomRef.current = true;
      setIsNearBottom(true);
      releaseDistantOlderTurns();
      startBottomSeek('manual', animated);
    },
    [
      clearPendingScrollTimers,
      hideScrollFabImmediate,
      releaseDistantOlderTurns,
      startBottomSeek,
    ],
  );

  // 用户发送新消息或触发重生成时启动闭环寻底，确保无论此前位于哪一楼层都能直达最新输入与流式回复
  useEffect(() => {
    if (scrollTrigger <= 0) {
      return;
    }
    clearPendingScrollTimers();
    hideScrollFabImmediate();
    pendingPostGenSlotKeyRef.current = null;
    settledScrollDoneSlotRef.current = null;
    hasSettledMainInCurrentRunRef.current = false;
    generatingSlotKeyRef.current = null;
    userDraggedAwayRef.current = false;
    userTouchSessionRef.current = false;
    userTouchedAfterSettleRef.current = false;
    isUserDraggingRef.current = false;
    isUserMomentumRef.current = false;
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    releaseDistantOlderTurns();
    startBottomSeek('trigger', true);
  }, [
    clearPendingScrollTimers,
    hideScrollFabImmediate,
    releaseDistantOlderTurns,
    scrollTrigger,
    startBottomSeek,
  ]);

  // 软键盘弹出导致视口缩小时，若原本在底部则自动顺滑贴底，确保页面内容随输入框一起顶上去
  useEffect(() => {
    const sub = Keyboard.addListener('keyboardDidShow', () => {
      if (isNearBottomRef.current && !userDraggedAwayRef.current) {
        scheduleScrollTask(() => {
          scrollToNativeBottom(true);
        }, 60);
      }
    });
    return () => {
      sub.remove();
    };
  }, [scheduleScrollTask, scrollToNativeBottom]);

  // 拉取更早一页历史记录（仅在补拉分页期间按需开启 maintainVisibleContentPosition 稳住阅读位置）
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
    setHoldOlderScrollAnchor(true);
    setOlderError(null);
    const targetCardId = card.id;
    const targetDebugMode = directorDebugMode;
    let prepended = false;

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
      if (olderBatch.length < PAGE_SIZE || olderBatch[0].turn_index <= 1) {
        setHasMoreOlder(false);
      }

      prepended = true;
      setOlderTurns((prev) =>
        mergePreservedOlderTurns(prev, olderBatch, Number.MAX_SAFE_INTEGER),
      );
    } catch (err) {
      setOlderError(err instanceof Error ? err.message : '加载更早历史失败');
    } finally {
      loadingOlderRef.current = false;
      lastOlderLoadDoneAtRef.current = Date.now();
      setIsLoadingOlder(false);
      if (prepended) {
        // 等待原生完成新增分页的布局锚定补偿后释放，避免常态下干扰顶部前情背景展开
        scheduleScrollTask(() => {
          setHoldOlderScrollAnchor(false);
        }, 150);
      } else {
        setHoldOlderScrollAnchor(false);
      }
    }
  }, [
    card.id,
    directorDebugMode,
    earliestTurnIndex,
    hasMoreOlder,
    isLoadingLatest,
    scheduleScrollTask,
  ]);

  const handleScrollBeginDrag = useCallback(() => {
    userTouchSessionRef.current = true;
    userTouchedAfterSettleRef.current = true;
    isUserDraggingRef.current = true;
    isUserMomentumRef.current = false;
    initialScrollSettlingUntilRef.current = 0;
    pendingPostGenSlotKeyRef.current = null;
    stopBottomSeek();
    clearPendingScrollTimers();
    showScrollFab();
  }, [clearPendingScrollTimers, showScrollFab, stopBottomSeek]);

  const handleScrollEndDrag = useCallback(() => {
    isUserDraggingRef.current = false;
    if (isScrollFabVisibleRef.current) {
      scheduleHideScrollFab(SCROLL_FAB_HIDE_DELAY_MS);
    }
    scheduleScrollTask(() => {
      if (!isUserDraggingRef.current && !isUserMomentumRef.current) {
        userTouchSessionRef.current = false;
      }
    }, 120);
  }, [scheduleHideScrollFab, scheduleScrollTask]);

  const handleMomentumScrollBegin = useCallback(() => {
    // 仅在真实触摸拖拽会话之后才视为用户惯性，屏蔽 Android 程序化滚动动画误报
    if (userTouchSessionRef.current) {
      isUserMomentumRef.current = true;
    }
  }, []);

  const handleMomentumScrollEnd = useCallback(() => {
    isUserMomentumRef.current = false;
    userTouchSessionRef.current = false;
    if (isScrollFabVisibleRef.current) {
      scheduleHideScrollFab(SCROLL_FAB_MOMENTUM_END_DELAY_MS);
    }
  }, [scheduleHideScrollFab]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } =
        event.nativeEvent;
      const prevOffsetY = lastOffsetYRef.current;
      lastOffsetYRef.current = contentOffset.y;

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

      const nextNearTop = contentOffset.y <= NEAR_TOP_THRESHOLD;
      if (nextNearTop !== isNearTopRef.current) {
        isNearTopRef.current = nextNearTop;
        setIsNearTop(nextNearTop);
      }

      const isUserInitiated =
        isUserDraggingRef.current || isUserMomentumRef.current;

      // 仅用户主动滑动期间显示右下角快捷按钮，惯性滑行时持续顺延隐藏计时，停滑后自动隐藏
      if (isUserInitiated && Math.abs(contentOffset.y - prevOffsetY) > 1) {
        showScrollFab();
        if (!isUserDraggingRef.current) {
          scheduleHideScrollFab(SCROLL_FAB_HIDE_DELAY_MS);
        }
      }

      // 仅在用户主动向上滑动且远离底部时记录“已上翻”，杜绝流式内容增高引发误判
      if (
        isUserInitiated &&
        !nextNearBottom &&
        contentOffset.y < prevOffsetY - 2
      ) {
        userDraggedAwayRef.current = true;
      } else if (nextNearBottom) {
        userDraggedAwayRef.current = false;
      }

      // 触顶自动加载更早历史（严格校对入场态、滚动方向、用户交互与冷却窗口，杜绝高度波动误触发）
      const now = Date.now();
      if (
        shouldAutoLoadOlderTurns({
          offsetY: contentOffset.y,
          prevOffsetY,
          contentHeight: contentSize.height,
          layoutHeight: layoutMeasurement.height,
          hasCompletedInitialScroll: initialScrolledCardRef.current === card.id,
          isInitialSettling: now < initialScrollSettlingUntilRef.current,
          isActivelyGenerating: isActivelyGeneratingRef.current,
          isUserInitiatedScroll: isUserInitiated,
          hasMoreOlder,
          isLoading: loadingOlderRef.current || isLoadingLatest,
          turnCount: mergedTurns.length,
          nowMs: now,
          lastLoadCompletedAtMs: lastOlderLoadDoneAtRef.current,
        })
      ) {
        void loadOlderTurns();
      }
    },
    [
      card.id,
      hasMoreOlder,
      isLoadingLatest,
      loadOlderTurns,
      mergedTurns.length,
      scheduleHideScrollFab,
      showScrollFab,
    ],
  );

  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      const prevHeight = scrollMetricsRef.current.contentHeight;
      scrollMetricsRef.current.contentHeight = height;

      // 1. 寻底会话进行中：每次内容增高立即续推，直到最新楼层挂载测高并稳稳贴底
      if (bottomSeekRef.current.active) {
        if (height > prevHeight + 1) {
          bottomSeekRef.current.lastHeightGrowthAt = Date.now();
        }
        driveBottomSeek();
        return;
      }

      const now = Date.now();
      // 2. 严格仅在「主模型正文生成中」且用户未手动上翻或拖拽时节流跟底；
      //    状态师写状态阶段与静态阅读期间绝不抢夺滚动条！
      if (
        isMainGeneratingRef.current &&
        !hasSettledMainInCurrentRunRef.current &&
        pendingPostGenSlotKeyRef.current === null &&
        !userDraggedAwayRef.current &&
        !isUserDraggingRef.current &&
        !isUserMomentumRef.current &&
        initialScrolledCardRef.current === card.id &&
        height > prevHeight + 2
      ) {
        if (now - lastStreamScrollAtRef.current >= STREAM_SCROLL_THROTTLE_MS) {
          lastStreamScrollAtRef.current = now;
          scrollToNativeBottom(false, false);
        }
      }
    },
    [card.id, driveBottomSeek, scrollToNativeBottom],
  );

  // 同步记录当前运行轮次是否已进入状态师结算或主回复完结期，确保首帧立即放开贴底与触发跳转
  if (
    liveStreamPhase === 'state_settling' ||
    liveStreamPhase === 'main_completed'
  ) {
    hasSettledMainInCurrentRunRef.current = true;
  } else if (
    liveStreamPhase === 'director_thinking' ||
    liveStreamPhase === 'main_streaming' ||
    liveStreamPhase === 'tool_running' ||
    (!isLiveStreaming && !isSubmitting && !isRegenerating)
  ) {
    hasSettledMainInCurrentRunRef.current = false;
  }

  const stateEnabled = card.state_config?.enabled !== false;

  // 兼容尚未升级的旧版后端：若后端未声明 supports_state_phase，在主模型吐字静默达到阈值后
  // 自动识别已进入状态师生成阶段，立刻切换到 state_settling 并触发跳到 4 楼开头
  useEffect(() => {
    if (
      supportsStatePhase ||
      !stateEnabled ||
      !isLiveStreaming ||
      liveStreamPhase !== 'main_streaming' ||
      (!isSubmitting && !isRegenerating)
    ) {
      return;
    }
    const timer = setInterval(() => {
      const st = useStreamStore.getState().streamsByCard[card.id];
      if (!st) {
        return;
      }
      if (
        shouldInferLegacyStateSettling({
          supportsStatePhase: st.supportsStatePhase,
          stateEnabled,
          isWaitingTurnResponse: true,
          isStreaming: st.isStreaming,
          phase: st.phase,
          isActivelyThinking: st.isActivelyThinking,
          hasToolInCurrentStep: st.hasToolInCurrentStep,
          hasRunningTool: st.tools.some((t) => t.status === 'running'),
          responseTextLength: st.responseText.trim().length,
          lastTextDeltaAt: st.lastTextDeltaAt,
          nowMs: Date.now(),
        })
      ) {
        useStreamStore
          .getState()
          .setPhase(card.id, 'state_settling', st.turnId);
      }
    }, 250);
    return () => {
      clearInterval(timer);
    };
  }, [
    card.id,
    isLiveStreaming,
    isRegenerating,
    isSubmitting,
    liveStreamPhase,
    stateEnabled,
    supportsStatePhase,
  ]);

  const isMainGenerating = isMainReplyActivelyStreaming({
    isLiveStreaming,
    liveStreamPhase,
    isSubmitting,
    isRegenerating,
    hasSettledMainInCurrentRun: hasSettledMainInCurrentRunRef.current,
  });
  isMainGeneratingRef.current = isMainGenerating;

  const isActivelyGenerating =
    isMainGenerating || isSubmitting || isRegenerating || isLiveStreaming;
  isActivelyGeneratingRef.current = isActivelyGenerating;

  const matchedTurnIdInList = useMemo<string | null>(() => {
    if (isRegenerating && regeneratingTurnId) {
      if (mergedTurns.some((t) => t.id === regeneratingTurnId)) {
        return regeneratingTurnId;
      }
    }
    if (liveStreamTurnId) {
      if (mergedTurns.some((t) => t.id === liveStreamTurnId)) {
        return liveStreamTurnId;
      }
    }
    return null;
  }, [
    isRegenerating,
    liveStreamTurnId,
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
    (isLiveStreaming || isSubmitting);

  const pendingPlaceholder = useMemo(
    () => createPendingStreamPlaceholder(card.id),
    [card.id],
  );

  // 将活跃流式回复与乐观用户消息直接作为 FlatList 原地尾部项，共享稳定 slotKey 彻底根除 Footer 卸载坍缩
  const listItems = useMemo<MessageListItem[]>(() => {
    const items: MessageListItem[] = [];
    const usedKeys = new Set<string>();
    const allocateSlotKey = (turnIndex: number, fallbackId: string): string => {
      const base = `${card.id}:r${rewindVersion}:slot-${turnIndex}`;
      if (!usedKeys.has(base)) {
        usedKeys.add(base);
        return base;
      }
      const unique = `${base}:${fallbackId}`;
      usedKeys.add(unique);
      return unique;
    };

    for (const turn of mergedTurns) {
      items.push({
        kind: 'persisted',
        slotKey: allocateSlotKey(turn.turn_index, turn.id),
        turnIndex: turn.turn_index,
        turn,
      });
    }

    if (shouldRenderTailOptimistic || shouldRenderTailLiveAssistant) {
      const maxPersistedTurnIndex =
        mergedTurns.length > 0
          ? mergedTurns[mergedTurns.length - 1].turn_index
          : 0;
      const tailTurnIndex =
        Math.max(
          maxPersistedTurnIndex,
          optimisticMessage?.prevMaxTurnIndex ?? 0,
        ) + 1;
      items.push({
        kind: 'live_tail',
        slotKey: allocateSlotKey(tailTurnIndex, 'live-tail'),
        turnIndex: tailTurnIndex,
        optimistic: shouldRenderTailOptimistic ? optimisticMessage : null,
        showLiveAssistant: shouldRenderTailLiveAssistant,
      });
    }

    return items;
  }, [
    card.id,
    mergedTurns,
    optimisticMessage,
    rewindVersion,
    shouldRenderTailLiveAssistant,
    shouldRenderTailOptimistic,
  ]);
  listItemsRef.current = listItems;

  // 首次进入或切换角色卡加载出历史消息后，启动闭环寻底直至最新楼层真实挂载并贴底
  useEffect(() => {
    if (
      !isLoadingLatest &&
      listItems.length > 0 &&
      initialScrolledCardRef.current !== card.id
    ) {
      startBottomSeek('initial', false);
    }
  }, [card.id, isLoadingLatest, listItems.length, startBottomSeek]);

  const hasAnyContent = listItems.length > 0;

  const latestPersistedTurnId =
    mergedTurns.length > 0 ? mergedTurns[mergedTurns.length - 1].id : null;
  const effectiveBusy = isBusy || isLiveStreaming;

  const latestListItem =
    listItems.length > 0 ? listItems[listItems.length - 1] : null;
  const activeTargetSlotKey = latestListItem?.slotKey ?? null;
  const isPhaseMainDone =
    liveStreamPhase === 'state_settling' ||
    liveStreamPhase === 'main_completed';
  const isTargetReadyForPostGenScroll = Boolean(
    latestListItem &&
      (latestListItem.kind === 'live_tail'
        ? isPhaseMainDone
        : latestListItem.turn.status !== 'running' || isPhaseMainDone),
  );

  const applyMeasuredPostGenScroll = useCallback(
    (
      targetSlotKey: string,
      geometry: {
        cellTopY: number;
        cellHeight: number;
        assistantOffsetY: number;
        assistantHeight: number;
      },
      isVerification: boolean,
    ): boolean => {
      if (
        isUserDraggingRef.current ||
        userTouchedAfterSettleRef.current ||
        isMainGeneratingRef.current
      ) {
        return false;
      }
      if (!isVerification && pendingPostGenSlotKeyRef.current !== targetSlotKey) {
        return false;
      }

      const target = computePostGenerationScrollTarget({
        contentHeight: scrollMetricsRef.current.contentHeight,
        layoutHeight: scrollMetricsRef.current.layoutHeight,
        footerHeight: footerHeightRef.current,
        bottomContentPadding: spacing.md,
        cellTopY: geometry.cellTopY,
        cellHeight: geometry.cellHeight,
        assistantOffsetY: geometry.assistantOffsetY,
        assistantHeight: geometry.assistantHeight,
        topMargin: 8,
      });

      if (target.kind === 'pending') {
        return false;
      }

      settledScrollDoneSlotRef.current = targetSlotKey;

      if (target.kind === 'none') {
        if (isVerification) {
          pendingPostGenSlotKeyRef.current = null;
        }
        return true;
      }

      const assistantTopY =
        geometry.cellTopY + Math.max(0, geometry.assistantOffsetY);
      if (
        !isVerification &&
        shouldSkipPostGenerationScrollToStart({
          userManuallyScrolledUp: userDraggedAwayRef.current,
          currentOffsetY: scrollMetricsRef.current.offsetY,
          layoutHeight: scrollMetricsRef.current.layoutHeight,
          assistantTopY,
          targetOffset: target.offset,
        })
      ) {
        pendingPostGenSlotKeyRef.current = null;
        return true;
      }

      const delta = Math.abs(scrollMetricsRef.current.offsetY - target.offset);
      const threshold = isVerification ? 18 : 2;
      if (delta > threshold) {
        // 程序化跳转至 4 楼开头，同步清零可能卡死的 Android 假惯性状态
        isUserMomentumRef.current = false;
        try {
          listRef.current?.scrollToOffset({
            offset: target.offset,
            animated: true,
          });
        } catch {
          // 列表尚未完成初次测量时静默忽略
        }
      }

      if (isVerification) {
        pendingPostGenSlotKeyRef.current = null;
      }
      return true;
    },
    [spacing.md],
  );

  /**
   * 主模型回复完成后的精确滚动执行器：
   * 优先通过原生 measureLayout 直接查询 4 楼卡片在 ScrollView 内容容器中的实时绝对纵坐标，
   * 并在不支持或异常时无缝回退至 CellRendererComponent 实测缓存；移除 Android 假惯性阻塞。
   */
  const performPostGenerationScroll = useCallback(
    (
      targetSlotKey: string,
      options?: { allowStaleContentHeight?: boolean; isVerification?: boolean },
    ): boolean => {
      const allowStaleContentHeight = Boolean(options?.allowStaleContentHeight);
      const isVerification = Boolean(options?.isVerification);

      if (
        isUserDraggingRef.current ||
        userTouchedAfterSettleRef.current ||
        isMainGeneratingRef.current
      ) {
        return false;
      }
      if (!isVerification && pendingPostGenSlotKeyRef.current !== targetSlotKey) {
        return false;
      }

      const fallbackWithCachedLayout = (): boolean => {
        const measured = slotLayoutMapRef.current.get(targetSlotKey);
        if (
          !measured ||
          measured.cellTopY === undefined ||
          measured.cellHeight === undefined ||
          measured.assistantHeight === undefined ||
          measured.cellHeight <= 0 ||
          measured.assistantHeight <= 0
        ) {
          return false;
        }

        const expectedBottom = measured.cellTopY + measured.cellHeight;
        if (
          !allowStaleContentHeight &&
          !isVerification &&
          scrollMetricsRef.current.contentHeight < expectedBottom - 4
        ) {
          return false;
        }

        return applyMeasuredPostGenScroll(
          targetSlotKey,
          {
            cellTopY: measured.cellTopY,
            cellHeight: measured.cellHeight,
            assistantOffsetY: measured.assistantOffsetY ?? 0,
            assistantHeight: measured.assistantHeight,
          },
          isVerification,
        );
      };

      const assistantView = assistantViewRefsMapRef.current.get(targetSlotKey);
      const responder = listRef.current?.getScrollResponder?.() as
        | {
            getInnerViewRef?: () => unknown;
            getInnerViewNode?: () => number | null;
          }
        | null
        | undefined;
      const innerViewTarget =
        responder?.getInnerViewRef?.() ?? responder?.getInnerViewNode?.();

      if (
        assistantView &&
        innerViewTarget &&
        typeof assistantView.measureLayout === 'function'
      ) {
        try {
          assistantView.measureLayout(
            innerViewTarget as never,
            (_x: number, y: number, _w: number, h: number) => {
              if (Number.isFinite(y) && y >= 0 && Number.isFinite(h) && h > 0) {
                // y 已是 4 楼（AssistantTurn）在 ScrollView 内容中的绝对顶坐标，
                // 因此从 y 往下至行底的高度为 h + turnRow.paddingBottom(18)
                applyMeasuredPostGenScroll(
                  targetSlotKey,
                  {
                    cellTopY: y,
                    cellHeight: h + 18,
                    assistantOffsetY: 0,
                    assistantHeight: h,
                  },
                  isVerification,
                );
              } else {
                fallbackWithCachedLayout();
              }
            },
            () => {
              fallbackWithCachedLayout();
            },
          );
          return true;
        } catch {
          // measureLayout 异常时降级至实测缓存
        }
      }

      return fallbackWithCachedLayout();
    },
    [applyMeasuredPostGenScroll],
  );
  performPostGenerationScrollRef.current = performPostGenerationScroll;

  const handleAssistantLayout = useCallback(
    (slotKey: string, offsetY: number, height: number) => {
      const prev = slotLayoutMapRef.current.get(slotKey);
      slotLayoutMapRef.current.set(slotKey, {
        ...prev,
        assistantOffsetY: offsetY,
        assistantHeight: height,
      });
    },
    [],
  );

  const handleAssistantRef = useCallback(
    (slotKey: string, node: View | null) => {
      if (node) {
        assistantViewRefsMapRef.current.set(slotKey, node);
      } else {
        assistantViewRefsMapRef.current.delete(slotKey);
      }
    },
    [],
  );

  // 恒定引用的自定义 CellRendererComponent（空依赖数组，绝不触发 FlatList 全表重挂载），
  // 用于直接采集每个列表项在 ScrollView 内容容器中的真实物理 layout.y 与 layout.height
  const cellRendererComponent = useCallback(
    (props: CellRendererProps<MessageListItem>) => {
      const {
        item,
        index: _index,
        cellKey: _cellKey,
        onLayout,
        children,
        ...rest
      } = props;
      const slotKey = item?.slotKey;
      const handleCellLayout = (event: LayoutChangeEvent) => {
        onLayout?.(event);
        if (!slotKey) {
          return;
        }
        const { y, height } = event.nativeEvent.layout;
        const prev = slotLayoutMapRef.current.get(slotKey);
        slotLayoutMapRef.current.set(slotKey, {
          ...prev,
          cellTopY: y,
          cellHeight: height,
        });
        if (bottomSeekRef.current.active) {
          const items = listItemsRef.current;
          if (items.length > 0 && items[items.length - 1].slotKey === slotKey) {
            queueMicrotask(() => {
              driveBottomSeekRef.current();
            });
          }
        }
      };
      return (
        <View {...rest} onLayout={handleCellLayout}>
          {children}
        </View>
      );
    },
    [],
  );

  // 主模型生成生命周期追踪：正文刚完成（状态师开始生成 state_settling / main_completed 或整轮落盘）
  // 延迟 48ms 等末帧原生排版完成后精准定位至 4 楼开头，并在 280ms 后执行一次到位复核
  useEffect(() => {
    if (isMainGenerating) {
      wasMainGeneratingRef.current = true;
      if (activeTargetSlotKey) {
        generatingSlotKeyRef.current = activeTargetSlotKey;
      }
      pendingPostGenSlotKeyRef.current = null;
      userTouchedAfterSettleRef.current = false;
      return;
    }

    if (
      wasMainGeneratingRef.current &&
      activeTargetSlotKey &&
      isTargetReadyForPostGenScroll &&
      settledScrollDoneSlotRef.current !== activeTargetSlotKey &&
      (!generatingSlotKeyRef.current ||
        generatingSlotKeyRef.current === activeTargetSlotKey)
    ) {
      wasMainGeneratingRef.current = false;
      generatingSlotKeyRef.current = null;
      userTouchedAfterSettleRef.current = false;
      stopBottomSeek();
      pendingPostGenSlotKeyRef.current = activeTargetSlotKey;

      scheduleScrollTask(() => {
        const dispatched = performPostGenerationScroll(activeTargetSlotKey, {
          allowStaleContentHeight: false,
          isVerification: false,
        });
        if (!dispatched) {
          scheduleScrollTask(() => {
            performPostGenerationScroll(activeTargetSlotKey, {
              allowStaleContentHeight: true,
              isVerification: false,
            });
          }, 92);
        }

        // 280ms 后执行到位复核，防止首次动画被原生排版覆盖或吞掉
        scheduleScrollTask(() => {
          if (
            pendingPostGenSlotKeyRef.current === activeTargetSlotKey &&
            !userTouchedAfterSettleRef.current &&
            !isUserDraggingRef.current &&
            !isMainGeneratingRef.current
          ) {
            performPostGenerationScroll(activeTargetSlotKey, {
              allowStaleContentHeight: true,
              isVerification: true,
            });
          } else if (pendingPostGenSlotKeyRef.current === activeTargetSlotKey) {
            pendingPostGenSlotKeyRef.current = null;
          }
        }, 232);
      }, 48);
    }
  }, [
    activeTargetSlotKey,
    isMainGenerating,
    isTargetReadyForPostGenScroll,
    performPostGenerationScroll,
    scheduleScrollTask,
    stopBottomSeek,
  ]);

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
        scheduleScrollTask(() => {
          scrollToNativeBottom(true);
        }, 90);
      }
    },
    [latestPersistedTurnId, scheduleScrollTask, scrollToNativeBottom],
  );

  // 绝不递归重试 scrollToIndex，彻底封堵长列表估算失败死循环
  const handleScrollToIndexFailed = useCallback(() => {
    if (!userDraggedAwayRef.current && !isUserDraggingRef.current) {
      scrollToNativeBottom(false);
    }
  }, [scrollToNativeBottom]);

  const handleQuickRegenerate = useCallback(() => {
    void onRegenerate('main_only', null);
  }, [onRegenerate]);

  const handleRegenerateState = useCallback(() => {
    void onRegenerate('state_only', null);
  }, [onRegenerate]);

  const handleSelectTurnVariant = useCallback(
    (turnId: string, variantIndex: number) => {
      void onSelectVariant?.(turnId, variantIndex);
    },
    [onSelectVariant],
  );

  const handleBriefExpandedChange = useCallback(
    (expanded: boolean) => {
      if (expanded) {
        // 展开置顶「前情背景」时将列表平滑对齐至顶部，确保从背景第一句开始阅读
        scheduleScrollTask(() => {
          scrollToTop(true);
        }, 40);
      }
    },
    [scheduleScrollTask, scrollToTop],
  );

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

  const cardRef = useRef(card);
  cardRef.current = card;
  const cardIdentityKey = `${card.id}|${card.name}|${card.avatar_media_id ?? ''}|${card.role_contract?.narrative?.mode ?? ''}|${card.role_contract?.narrative?.viewpoint_character_id ?? ''}|${stateEnabled ? '1' : '0'}`;

  const defaultNarratorName = useMemo(() => narratorLabel(card), [card]);

  const renderItem = useCallback(
    ({ item }: { item: MessageListItem }) => {
      const currentCard = cardRef.current;
      if (item.kind === 'live_tail') {
        return (
          <LiveTailRow
            slotKey={item.slotKey}
            cardId={currentCard.id}
            cardName={defaultNarratorName}
            cardAvatarMediaId={currentCard.avatar_media_id}
            optimistic={item.optimistic}
            showLiveAssistant={item.showLiveAssistant}
            pendingPlaceholder={pendingPlaceholder}
            onAssistantLayout={handleAssistantLayout}
            onAssistantRef={handleAssistantRef}
          />
        );
      }

      const turn = item.turn;
      const isBound = matchedTurnIdInList === turn.id;
      const isLatest =
        turn.id === latestPersistedTurnId &&
        !shouldRenderTailOptimistic &&
        !shouldRenderTailLiveAssistant;
      const fallbackContextWindow = turn.model_used_main
        ? modelContextWindowMap.get(turn.model_used_main) ?? null
        : null;

      return (
        <TurnRow
          slotKey={item.slotKey}
          cardId={currentCard.id}
          cardName={narratorLabel(currentCard, turn)}
          cardAvatarMediaId={currentCard.avatar_media_id}
          turn={turn}
          isBoundToLiveStream={isBound}
          pendingPlaceholder={pendingPlaceholder}
          isLatestTurn={isLatest}
          isBusy={effectiveBusy}
          stateEnabled={currentCard.state_config?.enabled !== false}
          isRegeneratingState={isLatest && isRegeneratingState}
          isSelectingVariant={isLatest && isSelectingVariant}
          fallbackContextWindow={fallbackContextWindow}
          onQuickRegenerate={handleQuickRegenerate}
          onRegenerateState={handleRegenerateState}
          onSelectVariant={onSelectVariant ? handleSelectTurnVariant : undefined}
          onOpenActionSheet={handleOpenActionSheet}
          onRequestRewindAndEdit={
            onRewindAndEdit ? handleRequestRewindAndEdit : undefined
          }
          stateChangesExpanded={expandedStateTurnIds.has(turn.id)}
          onStateChangesExpandedChange={handleStateChangesExpandedChange}
          onAssistantLayout={handleAssistantLayout}
          onAssistantRef={handleAssistantRef}
        />
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      cardIdentityKey,
      defaultNarratorName,
      effectiveBusy,
      expandedStateTurnIds,
      handleAssistantLayout,
      handleAssistantRef,
      handleOpenActionSheet,
      handleQuickRegenerate,
      handleRegenerateState,
      handleSelectTurnVariant,
      handleRequestRewindAndEdit,
      handleStateChangesExpandedChange,
      isRegeneratingState,
      isSelectingVariant,
      latestPersistedTurnId,
      matchedTurnIdInList,
      modelContextWindowMap,
      onRewindAndEdit,
      onSelectVariant,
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
            onExpandedChange={handleBriefExpandedChange}
          />
        ) : null}
      </View>
    );
  }, [
    card.id,
    card.player_brief,
    colors,
    earliestTurnIndex,
    handleBriefExpandedChange,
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

  const handleFooterLayout = useCallback((event: LayoutChangeEvent) => {
    footerHeightRef.current = event.nativeEvent.layout.height;
  }, []);

  const handleListLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const nextHeight = event.nativeEvent.layout.height;
      scrollMetricsRef.current.layoutHeight = nextHeight;
      if (bottomSeekRef.current.active && nextHeight > 0) {
        driveBottomSeek();
      }
      if (
        initialScrolledCardRef.current === card.id &&
        isNearBottomRef.current &&
        scrollMetricsRef.current.contentHeight > nextHeight + NEAR_TOP_THRESHOLD &&
        isNearTopRef.current
      ) {
        isNearTopRef.current = false;
        setIsNearTop(false);
      }
    },
    [card.id, driveBottomSeek],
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

    return (
      <View onLayout={handleFooterLayout}>
        {switcher ?? <View style={{ height: 18 }} />}
      </View>
    );
  }, [
    canSwitchOpening,
    colors,
    greetingOptions,
    handleFooterLayout,
    handleSelectGreetingIndex,
    radii,
    selectedGreetingIndex,
    switchGreetingMutation.isPending,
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
          data={listItems}
          keyExtractor={(item) => item.slotKey}
          renderItem={renderItem}
          CellRendererComponent={cellRendererComponent}
          removeClippedSubviews={false}
          initialNumToRender={15}
          maxToRenderPerBatch={15}
          windowSize={9}
          updateCellsBatchingPeriod={24}
          maintainVisibleContentPosition={
            isLoadingOlder || holdOlderScrollAnchor
              ? MAINTAIN_VISIBLE_POSITION_CONFIG
              : undefined
          }
          ListHeaderComponent={listHeader}
          ListFooterComponent={listFooter}
          onLayout={handleListLayout}
          onScroll={handleScroll}
          onScrollBeginDrag={handleScrollBeginDrag}
          onScrollEndDrag={handleScrollEndDrag}
          onMomentumScrollBegin={handleMomentumScrollBegin}
          onMomentumScrollEnd={handleMomentumScrollEnd}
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

      {/* 右下角快捷滚动悬浮按钮组：「回到顶部」与「回到底部」（仅用户滑动时显示，未滑动时隐藏） */}
      {shouldShowScrollFabGroup({
        hasAnyContent,
        isUserScrollActive: isScrollFabVisible,
        isNearTop,
        isNearBottom,
      }) ? (
        <View pointerEvents="box-none" style={styles.floatingScrollGroup}>
          {!isNearTop ? (
            <Pressable
              testID="chat-scroll-to-top-btn"
              accessibilityRole="button"
              accessibilityLabel="回到顶部"
              onPress={() => scrollToTop(true)}
              style={({ pressed }) => [
                styles.scrollFabBtn,
                {
                  backgroundColor: colors.background,
                  borderColor: colors.border,
                  borderRadius: radii.pill,
                  opacity: pressed ? 0.85 : 1,
                },
              ]}
            >
              <ArrowUp size={19} color={colors.accent} />
            </Pressable>
          ) : null}

          {!isNearBottom ? (
            <Pressable
              testID="chat-scroll-to-bottom-btn"
              accessibilityRole="button"
              accessibilityLabel="回到底部"
              onPress={() => scrollToBottom(true)}
              style={({ pressed }) => [
                styles.scrollFabBtn,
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
        </View>
      ) : null}

      {/* 单例消息轮次操作抽屉 */}
      <TurnActionSheet
        visible={Boolean(actionSheetState)}
        turn={actionSheetState?.turn ?? null}
        isLatestTurn={Boolean(actionSheetState?.isLatest)}
        isBusy={effectiveBusy}
        stateEnabled={stateEnabled}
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
  floatingScrollGroup: {
    position: 'absolute',
    right: 14,
    bottom: 12,
    alignItems: 'center',
    gap: 10,
  },
  scrollFabBtn: {
    width: 44,
    height: 44,
    borderWidth: StyleSheet.hairlineWidth * 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
