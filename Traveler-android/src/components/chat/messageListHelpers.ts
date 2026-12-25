/**
 * 移动端对话列表（MessageList）滚动锚点、滑动窗口防裁顶与触顶防误触纯逻辑辅助函数。
 * 抽离为无 React Native 运行时依赖的纯函数，便于 Vitest 直接执行高覆盖率回归测试。
 */

import type { TurnRecord } from '@/api/types';

/** 单次会话在内存中自动保留的已展示旧轮次软上限（兼顾长对话零偏移与内存安全） */
export const MAX_PRESERVED_OLDER_TURNS = 120;

/** 主动回到底部或发送新消息后，内存中保留的近期旧轮次缓冲数（超出部分释放以防高楼层卡顿） */
export const RETAINED_OLDER_TURNS_ON_BOTTOM = 30;

/** 触顶自动加载历史分页的最短冷却间隔（毫秒），防止单次触顶引发雪崩式连拉 */
export const OLDER_LOAD_COOLDOWN_MS = 600;

export interface PostGenerationScrollMetrics {
  /** ScrollView 当前上报的列表内容总高度（dp） */
  contentHeight: number;
  /** 列表可视视口高度（dp） */
  layoutHeight: number;
  /** ListFooterComponent 真实测量高度（dp） */
  footerHeight: number;
  /** FlatList contentContainerStyle.paddingBottom（dp） */
  bottomContentPadding: number;
  /** 目标轮次 CellRenderer 在 ScrollView 内容容器中的原生实测 layout.y（dp） */
  cellTopY: number;
  /** 目标轮次 CellRenderer 的原生实测 layout.height（dp） */
  cellHeight: number;
  /** 模型回复卡片（4楼）相对于本轮 TurnRow 顶部的原生实测 layout.y（dp） */
  assistantOffsetY: number;
  /** 模型回复卡片（4楼）自身的原生实测 layout.height（dp） */
  assistantHeight: number;
  /** 定位到模型回复卡片顶部时预留的顶部呼吸间距（dp，默认 8） */
  topMargin?: number;
}

export type PostGenerationScrollTarget =
  | { kind: 'none' }
  | { kind: 'pending' }
  | { kind: 'offset'; offset: number };

export interface MainReplyStreamingCheckInput {
  /** 当前卡片是否处于实时流式连接态 */
  isLiveStreaming: boolean;
  /** 当前流式阶段（如 director_thinking / main_streaming / tool_running / state_settling） */
  liveStreamPhase: string | null;
  /** 是否正在提交新消息请求 */
  isSubmitting: boolean;
  /** 是否正在重生成回复 */
  isRegenerating: boolean;
  /** 本轮主模型是否已经进入状态师结算阶段 */
  hasSettledMainInCurrentRun: boolean;
}

/**
 * 判定主模型正文是否仍处于活跃生成/准备阶段：
 * 一旦后端广播 state_settling 或 main_completed（主模型回复已完成），
 * 立即返回 false，使前端立刻停止贴底拉扯并跳转至模型回复开头供用户阅读正文。
 */
export function isMainReplyActivelyStreaming(
  input: MainReplyStreamingCheckInput,
): boolean {
  if (input.isLiveStreaming) {
    return (
      input.liveStreamPhase !== 'state_settling' &&
      input.liveStreamPhase !== 'main_completed'
    );
  }
  return (
    (input.isSubmitting || input.isRegenerating) &&
    !input.hasSettledMainInCurrentRun
  );
}

export interface SkipPostGenScrollCheckInput {
  /** 用户在本轮流式期间是否曾手动向上滑动离开底部 */
  userManuallyScrolledUp: boolean;
  /** 当前 ScrollView 纵向偏移（dp） */
  currentOffsetY: number;
  /** 列表可视视口高度（dp） */
  layoutHeight: number;
  /** 4 楼（AssistantTurn）在 ScrollView 内容中的顶部纵坐标（dp） */
  assistantTopY: number;
  /** 计算得出的目标滚动偏移（dp） */
  targetOffset: number;
}

/**
 * 判定正文生成完毕（进入状态师结算或落盘）时是否应跳过“跳转到 4 楼开头”：
 * - 未手动上滑过：必须执行跳转；
 * - 曾手动上滑过且已翻回前序历史楼层（1/2 楼）：尊重用户翻历史，不强拉回来；
 * - 曾手动上滑过且已停在 4 楼开头附近：避免多余微颤；
 * - 仅是收键盘轻触或仍停在 4 楼中下部（4 楼开头仍在视口上方）：照常平滑跳回 4 楼开头。
 */
export function shouldSkipPostGenerationScrollToStart(
  input: SkipPostGenScrollCheckInput,
): boolean {
  if (!input.userManuallyScrolledUp) {
    return false;
  }
  if (
    input.layoutHeight > 0 &&
    input.currentOffsetY + input.layoutHeight * 0.5 < input.assistantTopY
  ) {
    return true;
  }
  if (Math.abs(input.currentOffsetY - input.targetOffset) <= 32) {
    return true;
  }
  return false;
}

export interface LegacyStateSettlingCheckInput {
  /** 当前后端是否显式声明支持 state_settling / main_completed 阶段广播 */
  supportsStatePhase: boolean;
  /** 当前角色卡是否启用了结构化状态追踪 */
  stateEnabled: boolean;
  /** 本机请求（发送或重生成）是否仍在等待后端响应返回 */
  isWaitingTurnResponse: boolean;
  /** 当前卡片是否处于实时流式态 */
  isStreaming: boolean;
  /** 当前流式阶段 */
  phase: string | null;
  /** 是否仍在输出思考链 */
  isActivelyThinking: boolean;
  /** 当前步是否刚经历工具调用（正等待下一步模型输出） */
  hasToolInCurrentStep: boolean;
  /** 是否仍有运行中的工具 */
  hasRunningTool: boolean;
  /** 已收到的正文字符长度 */
  responseTextLength: number;
  /** 最近一次收到正文 text_delta 的毫秒时间戳 */
  lastTextDeltaAt: number | null;
  /** 当前毫秒时间戳 */
  nowMs: number;
  /** 判定正文静默完毕的毫秒阈值（默认 750ms） */
  quietThresholdMs?: number;
}

/**
 * 兼容尚未升级的旧版后端：当后端未声明 supports_state_phase、本机仍在等待状态师结算返回、
 * 且主模型已产出正文（严格排除思考期与工具调用衔接期）后静默达到阈值，自动识别进入状态结算阶段。
 */
export function shouldInferLegacyStateSettling(
  input: LegacyStateSettlingCheckInput,
): boolean {
  if (
    input.supportsStatePhase ||
    !input.stateEnabled ||
    !input.isWaitingTurnResponse ||
    !input.isStreaming ||
    input.phase !== 'main_streaming' ||
    input.isActivelyThinking ||
    input.hasToolInCurrentStep ||
    input.hasRunningTool ||
    input.responseTextLength <= 0 ||
    input.lastTextDeltaAt === null
  ) {
    return false;
  }
  const threshold =
    input.quietThresholdMs !== undefined &&
    Number.isFinite(input.quietThresholdMs)
      ? Math.max(200, input.quietThresholdMs)
      : 750;
  return input.nowMs - input.lastTextDeltaAt >= threshold;
}

/**
 * 识别正常对话超过 PAGE_SIZE（默认 50 轮）后最新页窗口右移滑出的旧轮次：
 * - 当后端返回最新 50 条（如 #2..#51）替换本地已有（如 #1..#51）时，提取被滑出左边界的 #1；
 * - 若检测到最大轮次倒退（外部 Rewind），返回空数组以放行回退裁剪，绝不保留已被回退的未来轮次。
 */
export function collectSlidOutTurns(
  prevLatest: readonly TurnRecord[],
  nextLatest: readonly TurnRecord[],
  pageSize: number,
): TurnRecord[] {
  if (
    prevLatest.length === 0 ||
    nextLatest.length === 0 ||
    nextLatest.length < pageSize
  ) {
    return [];
  }

  const prevMin = prevLatest[0].turn_index;
  const prevMax = prevLatest[prevLatest.length - 1].turn_index;
  const nextMin = nextLatest[0].turn_index;
  const nextMax = nextLatest[nextLatest.length - 1].turn_index;

  // 若最大轮次变小，说明发生了时空回退，绝不归档旧轮次
  if (nextMax < prevMax) {
    return [];
  }

  // 左边界右移（如 #1 -> #2），收集所有严格早于新窗口起点的已展示轮次
  if (nextMin > prevMin) {
    return prevLatest.filter((turn) => turn.turn_index < nextMin);
  }

  return [];
}

/**
 * 将新归档或手动加载的更早历史合并进 olderTurns，按 id 去重并严格按 turn_index 升序排列。
 * 当超出软上限时优先保留更接近当前阅读位置的较新历史轮次。
 */
export function mergePreservedOlderTurns(
  existingOlder: readonly TurnRecord[],
  incoming: readonly TurnRecord[],
  maxRetained: number = MAX_PRESERVED_OLDER_TURNS,
): TurnRecord[] {
  if (incoming.length === 0) {
    return existingOlder as TurnRecord[];
  }
  const byId = new Map<string, TurnRecord>();
  for (const item of existingOlder) {
    byId.set(item.id, item);
  }
  for (const item of incoming) {
    byId.set(item.id, item);
  }
  const sorted = Array.from(byId.values()).sort(
    (a, b) => a.turn_index - b.turn_index,
  );
  if (maxRetained > 0 && sorted.length > maxRetained) {
    return sorted.slice(sorted.length - maxRetained);
  }
  return sorted;
}

/**
 * 计算主模型回复完毕后的一次性精确滚动目标（基于原生实测 Cell 坐标与回复卡片内部偏移）：
 * - 布局尚未完成首次原生测量时返回 pending，绝不基于过期 contentHeight/footerHeight 盲目倒推回 1/2 楼；
 * - 整页不足一屏：返回 none 无需滚动；
 * - 模型回复卡片超过一屏：精准对齐至模型回复卡片（4楼）顶部并留出呼吸顶距，跳过用户消息气泡方便直接从头阅读；
 * - 模型回复卡片一屏内可完整展示：自然钳制在最大可滚动偏移（列表底部），在屏幕内完整展示本轮回复并保留上方用户消息上下文。
 */
export function computePostGenerationScrollTarget(
  metrics: PostGenerationScrollMetrics,
): PostGenerationScrollTarget {
  const {
    contentHeight,
    layoutHeight,
    footerHeight,
    bottomContentPadding,
    cellTopY,
    cellHeight,
    assistantOffsetY,
    assistantHeight,
    topMargin = 8,
  } = metrics;

  if (!Number.isFinite(layoutHeight) || layoutHeight <= 0) {
    return { kind: 'pending' };
  }

  if (
    !Number.isFinite(cellTopY) ||
    cellTopY < 0 ||
    !Number.isFinite(cellHeight) ||
    cellHeight <= 0 ||
    !Number.isFinite(assistantHeight) ||
    assistantHeight <= 0
  ) {
    return { kind: 'pending' };
  }

  const safeFooter = Math.max(0, Number.isFinite(footerHeight) ? footerHeight : 0);
  const safeBottomPadding = Math.max(
    0,
    Number.isFinite(bottomContentPadding) ? bottomContentPadding : 0,
  );
  const safeContentHeight = Number.isFinite(contentHeight) ? contentHeight : 0;

  // 当 Cell.onLayout 先于 ScrollView.onContentSizeChange 到达时，使用实测几何下界防止误截断
  const effectiveContentHeight = Math.max(
    safeContentHeight,
    cellTopY + cellHeight + safeFooter + safeBottomPadding,
  );

  if (effectiveContentHeight <= layoutHeight) {
    return { kind: 'none' };
  }

  const maxOffset = Math.max(0, effectiveContentHeight - layoutHeight);
  const safeAssistantOffsetY = Number.isFinite(assistantOffsetY)
    ? Math.max(0, assistantOffsetY)
    : 0;
  const safeTopMargin = Number.isFinite(topMargin) ? Math.max(0, topMargin) : 8;

  const assistantStartOffset = Math.max(
    0,
    cellTopY + safeAssistantOffsetY - safeTopMargin,
  );
  const clampedOffset = Math.max(0, Math.min(maxOffset, assistantStartOffset));
  return { kind: 'offset', offset: clampedOffset };
}

export interface AutoLoadOlderCheckInput {
  /** 当前滚动纵坐标 */
  offsetY: number;
  /** 上一次滚动事件记录的纵坐标 */
  prevOffsetY: number;
  /** 列表内容总高度 */
  contentHeight: number;
  /** 列表视口高度 */
  layoutHeight: number;
  /** 是否已完成该卡片的首次滚底定位 */
  hasCompletedInitialScroll: boolean;
  /** 是否仍处于首次入场滚底收敛窗口期内 */
  isInitialSettling: boolean;
  /** 当前是否处于活跃流式生成 / 发送等待态 */
  isActivelyGenerating: boolean;
  /** 是否由用户触摸拖拽或拖拽惯性触发 */
  isUserInitiatedScroll: boolean;
  /** 服务端是否可能还有更早历史 */
  hasMoreOlder: boolean;
  /** 当前是否已在加载更早历史或初次最新页 */
  isLoading: boolean;
  /** 列表当前展示的轮次数量 */
  turnCount: number;
  /** 当前毫秒时间戳 */
  nowMs: number;
  /** 上一次更早历史加载结束的毫秒时间戳 */
  lastLoadCompletedAtMs: number;
}

/**
 * 严格判定当前滚动事件是否应自动触发上滑加载更早历史：
 * 杜绝首次挂载、虚拟列表高度跳变或流式输出期间误报 y <= 72 引发的雪崩式连续往上翻页。
 */
export function shouldAutoLoadOlderTurns(
  input: AutoLoadOlderCheckInput,
): boolean {
  if (
    !input.hasCompletedInitialScroll ||
    input.isInitialSettling ||
    input.isActivelyGenerating ||
    !input.isUserInitiatedScroll ||
    !input.hasMoreOlder ||
    input.isLoading ||
    input.turnCount <= 0
  ) {
    return false;
  }

  // 内容高度明显大于视口高度时才允许触顶自动拉取，避免短对话无意义触发
  if (input.contentHeight <= input.layoutHeight + 120) {
    return false;
  }

  // 必须处于明确向上翻看趋势（纵坐标减小）或用户贴顶继续拖拽
  if (input.offsetY > 72) {
    return false;
  }
  if (input.offsetY > input.prevOffsetY + 1) {
    return false;
  }

  // 冷却防抖：距上次补拉完成至少间隔 OLDER_LOAD_COOLDOWN_MS，阻断连续雪崩翻页
  if (
    input.lastLoadCompletedAtMs > 0 &&
    input.nowMs - input.lastLoadCompletedAtMs < OLDER_LOAD_COOLDOWN_MS
  ) {
    return false;
  }

  return true;
}

export interface BottomSeekStepInput {
  /** 列表当前总项数 */
  itemCount: number;
  /** ScrollView 可视视口高度（dp） */
  layoutHeight: number;
  /** ScrollView 当前上报的内容总高度（dp） */
  contentHeight: number;
  /** ScrollView 当前纵向偏移（dp） */
  offsetY: number;
  /** 最新楼层（最后一项）是否已完成原生 CellRenderer 测量 */
  isLastItemMeasured: boolean;
  /** 最新楼层的实测顶部纵坐标（dp，未测出时为 null） */
  lastItemTopY: number | null;
  /** 最新楼层的实测高度（dp，未测出时为 null） */
  lastItemHeight: number | null;
  /** 首次到位且尾项已测高时是否优先使用平滑滚动动画 */
  preferAnimated: boolean;
  /** 距最近一次 contentHeight 增长已过去的毫秒数 */
  msSinceLastHeightGrowth: number;
  /** 本次寻底会话已运行的毫秒数 */
  elapsedMs: number;
  /** 本次寻底会话已执行的滚动推进次数 */
  attempts: number;
  /** 判定已贴底的距离阈值（dp，默认 24） */
  bottomThreshold?: number;
  /** 尾部测高完成后等待排版高度稳定的静默期（ms，默认 160） */
  settleQuietMs?: number;
  /** 最大允许寻底总时长（ms，默认 2800） */
  maxDurationMs?: number;
  /** 最大允许推进步数（默认 32） */
  maxAttempts?: number;
}

export type BottomSeekStepDecision =
  | { kind: 'wait_layout' }
  | { kind: 'scroll'; animated: boolean; targetOffset: number }
  | { kind: 'hold_settle' }
  | { kind: 'done' };

/**
 * 评估「直达最新楼层（BottomSeek）」单步推进决策：
 * - 视口尚未完成首次 onLayout（layoutHeight <= 0）或内容尚未就绪时等待布局，绝不提前结束导致停在第一楼；
 * - 最新楼层尚未被 VirtualizedList 挂载测量（尾部占位被 constrainToMeasured 截断为 0）时，
 *   强制无动画高速推进至当前末尾以触发高优渲染下一批，直至最新楼层真实挂载；
 * - 最新楼层已测高后精确滚至 maxOffset，并在短暂高度稳定静默期后安全收口，附带时长与步数双重熔断防死循环。
 */
export function evaluateBottomSeekStep(
  input: BottomSeekStepInput,
): BottomSeekStepDecision {
  if (input.itemCount <= 0) {
    return { kind: 'done' };
  }

  const bottomThreshold =
    input.bottomThreshold !== undefined && Number.isFinite(input.bottomThreshold)
      ? Math.max(0, input.bottomThreshold)
      : 24;
  const settleQuietMs =
    input.settleQuietMs !== undefined && Number.isFinite(input.settleQuietMs)
      ? Math.max(0, input.settleQuietMs)
      : 160;
  const maxDurationMs =
    input.maxDurationMs !== undefined && Number.isFinite(input.maxDurationMs)
      ? Math.max(200, input.maxDurationMs)
      : 2800;
  const maxAttempts =
    input.maxAttempts !== undefined && Number.isFinite(input.maxAttempts)
      ? Math.max(1, Math.floor(input.maxAttempts))
      : 32;

  if (input.elapsedMs >= maxDurationMs || input.attempts >= maxAttempts) {
    return { kind: 'done' };
  }

  if (
    !Number.isFinite(input.layoutHeight) ||
    input.layoutHeight <= 0 ||
    !Number.isFinite(input.contentHeight) ||
    input.contentHeight <= 0
  ) {
    return { kind: 'wait_layout' };
  }

  const safeOffsetY = Number.isFinite(input.offsetY) ? Math.max(0, input.offsetY) : 0;
  const safeQuietElapsed = Number.isFinite(input.msSinceLastHeightGrowth)
    ? Math.max(0, input.msSinceLastHeightGrowth)
    : 0;

  const hasValidLastLayout =
    input.isLastItemMeasured &&
    input.lastItemTopY !== null &&
    Number.isFinite(input.lastItemTopY) &&
    input.lastItemTopY >= 0 &&
    input.lastItemHeight !== null &&
    Number.isFinite(input.lastItemHeight) &&
    input.lastItemHeight > 0;

  if (!hasValidLastLayout) {
    const targetOffset = Math.max(
      0,
      input.contentHeight - input.layoutHeight,
      input.contentHeight,
    );
    return { kind: 'scroll', animated: false, targetOffset };
  }

  const expectedBottom =
    (input.lastItemTopY as number) + (input.lastItemHeight as number);
  const effectiveContentHeight = Math.max(input.contentHeight, expectedBottom);

  if (effectiveContentHeight <= input.layoutHeight) {
    return safeQuietElapsed < settleQuietMs
      ? { kind: 'hold_settle' }
      : { kind: 'done' };
  }

  const maxOffset = Math.max(0, effectiveContentHeight - input.layoutHeight);
  const distanceFromBottom = maxOffset - safeOffsetY;

  if (
    input.contentHeight < expectedBottom - 4 ||
    distanceFromBottom > bottomThreshold
  ) {
    const useAnimated = Boolean(input.preferAnimated && input.attempts === 0);
    return { kind: 'scroll', animated: useAnimated, targetOffset: maxOffset };
  }

  return safeQuietElapsed < settleQuietMs
    ? { kind: 'hold_settle' }
    : { kind: 'done' };
}

export interface ScrollFabVisibilityInput {
  /** 列表是否有任意对话内容 */
  hasAnyContent: boolean;
  /** 当前是否处于用户主动滑动或停滑后的短暂可点击窗口期 */
  isUserScrollActive: boolean;
  /** 当前是否位于列表顶部附近 */
  isNearTop: boolean;
  /** 当前是否位于列表底部附近 */
  isNearBottom: boolean;
}

/**
 * 判定右下角「回到顶部 / 到最新楼层」悬浮按钮组是否应当展示：
 * 仅在有对话内容、用户正在滑动（含短暂停滑留存窗口）且列表未同时处于顶部和底部时显示；
 * 静止阅读或程序化自动滚屏期间一律隐藏，避免遮挡正文。
 */
export function shouldShowScrollFabGroup(
  input: ScrollFabVisibilityInput,
): boolean {
  if (!input.hasAnyContent || !input.isUserScrollActive) {
    return false;
  }
  return !input.isNearTop || !input.isNearBottom;
}
