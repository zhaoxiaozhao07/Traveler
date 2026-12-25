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
 * 一旦后端广播 state_settling（主模型回复已完成、后台状态师开始写状态），
 * 立即返回 false，使前端立刻停止贴底拉扯并跳转至模型回复开头供用户阅读正文。
 */
export function isMainReplyActivelyStreaming(
  input: MainReplyStreamingCheckInput,
): boolean {
  if (input.isLiveStreaming) {
    return input.liveStreamPhase !== 'state_settling';
  }
  return (
    (input.isSubmitting || input.isRegenerating) &&
    !input.hasSettledMainInCurrentRun
  );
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
