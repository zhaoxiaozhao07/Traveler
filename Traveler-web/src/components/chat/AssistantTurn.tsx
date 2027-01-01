import {
  memo,
  useCallback,
  useMemo,
  useState,
} from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  History,
  Loader2,
  OctagonX,
  PencilLine,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  Wrench,
} from 'lucide-react';
import type {
  AgentToolTraceEntry,
  DirectorTier,
  MediaErrorTraceEntry,
  MediaRefContentBlock,
  MediaStatus,
  RegenerateMode,
  ThinkingContentBlock,
  ToolTraceEntry,
  TurnRecord,
  TurnUsage,
  UsageDetail,
} from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { toast } from '@/components/common/Toast';
import { copyToClipboard } from '@/lib/clipboard';
import { formatStatePatch } from '@/lib/stateFormat';
import {
  cn,
  formatCostUsd,
  formatTimestamp,
  formatTokenCount,
  formatTurnFooterMetrics,
  getInitials,
} from '@/lib/utils';
import type { CardStreamState } from '@/stores/useStreamStore';
import { useUIStore } from '@/stores/useUIStore';
import { MarkdownBlock } from './MarkdownBlock';
import { StateChangesCard } from './StateChangesCard';
import { ThinkingBlock, type ThinkingSegment } from './ThinkingBlock';
import {
  extractPromptFromArgs,
  ToolCallCard,
  type NormalizedToolCallItem,
} from './ToolCallCard';

// =============================================================================
// 类型守卫与数据提取工具
// =============================================================================

function isAgentToolTrace(entry: ToolTraceEntry): entry is AgentToolTraceEntry {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'tool_name' in entry &&
    typeof entry.tool_name === 'string' &&
    'agent' in entry &&
    (entry.agent === 'main' || entry.agent === 'back')
  );
}

function isMediaBackfillTrace(
  entry: ToolTraceEntry,
): entry is { type: 'media_backfill'; media_id: string; completed_at?: number } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'media_backfill' &&
    'media_id' in entry &&
    typeof entry.media_id === 'string'
  );
}

function isMediaErrorTrace(
  entry: ToolTraceEntry,
): entry is MediaErrorTraceEntry {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'media_error' &&
    'media_id' in entry &&
    typeof entry.media_id === 'string'
  );
}

function isProactiveMediaTrace(
  entry: ToolTraceEntry,
): entry is { type: 'proactive_media'; media_id: string; status?: MediaStatus } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'proactive_media' &&
    'media_id' in entry &&
    typeof entry.media_id === 'string'
  );
}

function isWorldRecallTrace(
  entry: ToolTraceEntry,
): entry is { type: 'world_recall_snapshot'; content: string } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'world_recall_snapshot' &&
    'content' in entry &&
    typeof entry.content === 'string'
  );
}

function isErrorTrace(
  entry: ToolTraceEntry,
): entry is { type: 'error'; message: string } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'error' &&
    'message' in entry &&
    typeof entry.message === 'string'
  );
}

function isStateErrorTrace(
  entry: ToolTraceEntry,
): entry is { type: 'state_error'; message: string } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'state_error' &&
    'message' in entry &&
    typeof entry.message === 'string'
  );
}

function normalizeRawMediaStatus(raw?: string | null): MediaStatus | undefined {
  if (raw === 'ready' || raw === 'failed' || raw === 'pending') {
    return raw;
  }
  if (raw === 'queued') {
    return 'pending';
  }
  return undefined;
}

const DIRECTOR_TIER_META: Record<
  DirectorTier,
  { label: string; description: string }
> = {
  PASS: { label: 'PASS · 静默放行', description: '无需干预剧情节奏' },
  VIBE: { label: 'VIBE · 氛围微调', description: '轻柔调整情绪或环境细节' },
  NUDGE: { label: 'NUDGE · 剧情轻推', description: '引入线索或轻推事件发展' },
  STATE_SHIFT: {
    label: 'STATE_SHIFT · 状态跃迁',
    description: '已触发工作区状态或设定更新',
  },
};

function hasUsageStats(usage?: UsageDetail | TurnUsage | null): boolean {
  if (!usage) {
    return false;
  }
  const topHas = Boolean(
    usage.input ||
      usage.output ||
      usage.cache_read ||
      usage.cache_write ||
      usage.reasoning ||
      usage.total_tokens ||
      usage.cost,
  );
  if (topHas) {
    return true;
  }
  const turnUsage = usage as TurnUsage;
  return (
    hasUsageStats(turnUsage.main) ||
    hasUsageStats(turnUsage.back) ||
    hasUsageStats(turnUsage.state)
  );
}

// =============================================================================
// 导演详情调试面板子组件
// =============================================================================

function UsageMetricsRow({
  label,
  detail,
}: {
  label: string;
  detail: UsageDetail;
}) {
  const inputTokens = detail.input ?? 0;
  const cacheReadTokens = detail.cache_read ?? 0;
  const totalPromptTokens = inputTokens + cacheReadTokens;
  // 修复 input === 0 && cache_read > 0（100% 缓存命中）时漏显命中率的问题
  const cacheHitRate =
    cacheReadTokens > 0 && totalPromptTokens > 0
      ? Math.min(100, Math.round((cacheReadTokens / totalPromptTokens) * 100))
      : null;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-secondary)]">
      <span className="font-medium text-[var(--text-primary)]">{label}</span>
      <span>输入 {formatTokenCount(detail.input)}</span>
      <span>输出 {formatTokenCount(detail.output)}</span>
      {cacheReadTokens > 0 && (
        <span className="text-[var(--success)]">
          缓存命中 {formatTokenCount(cacheReadTokens)}
          {cacheHitRate !== null ? ` (${cacheHitRate}%)` : ''}
        </span>
      )}
      {Boolean(detail.cache_write) && (
        <span>缓存写入 {formatTokenCount(detail.cache_write)}</span>
      )}
      {Boolean(detail.reasoning) && (
        <span>推理 {formatTokenCount(detail.reasoning)}</span>
      )}
      {Boolean(detail.total_tokens) && (
        <span>合计 {formatTokenCount(detail.total_tokens)}</span>
      )}
      {Boolean(detail.cost) && (
        <span className="font-medium text-[var(--director-warn)]">
          {formatCostUsd(detail.cost)}
        </span>
      )}
    </div>
  );
}

function DirectorDetailsPanel({
  turn,
  worldRecallSnapshots,
}: {
  turn: TurnRecord;
  worldRecallSnapshots: string[];
}) {
  const [recallExpanded, setRecallExpanded] = useState(false);
  const tierMeta = turn.director_tier
    ? DIRECTOR_TIER_META[turn.director_tier]
    : null;
  const usage = turn.usage;
  const hasAgentBreakdown = Boolean(usage?.main || usage?.back || usage?.state);

  return (
    <div className="mt-2.5 rounded-2xl border border-[color-mix(in_srgb,var(--director-warn)_38%,var(--border-subtle))] bg-[color-mix(in_srgb,var(--director-warn-bg)_42%,var(--bg-card))] p-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 font-semibold text-[var(--director-warn)]">
            <SlidersHorizontal className="h-3.5 w-3.5" />
            导演调试详情 · 第 {turn.turn_index} 轮
          </span>
          {tierMeta && (
            <span
              title={tierMeta.description}
              className="rounded-full border border-[color-mix(in_srgb,var(--director-warn)_45%,transparent)] bg-[var(--director-warn-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--director-warn)]"
            >
              {tierMeta.label}
            </span>
          )}
        </div>

        <span className="text-[11px] text-[var(--text-secondary)]">
          {formatTimestamp(turn.created_at, 'datetime')}
        </span>
      </div>

      {/* 导演便签原文 */}
      {turn.director_note && (
        <div className="mt-2.5">
          <div className="mb-1 text-[11px] font-medium text-[var(--director-warn)]">
            导演指令（&lt;director_note&gt;）
          </div>
          <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[color-mix(in_srgb,var(--director-warn)_25%,var(--border-subtle))] bg-[var(--bg-surface)]/85 p-2.5 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)]">
            {turn.director_note}
          </pre>
        </div>
      )}

      {/* 使用模型信息 */}
      {(turn.model_used_main || turn.model_used_back) && (
        <div className="mt-2.5 flex flex-wrap gap-2">
          {turn.model_used_main && (
            <span
              title={
                turn.api_type_used_main
                  ? `协议类型：${turn.api_type_used_main}`
                  : undefined
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 px-2.5 py-1 text-[11px] text-[var(--text-secondary)]"
            >
              <span className="font-medium text-[var(--text-primary)]">主模型</span>
              <span className="font-mono">{turn.model_used_main}</span>
            </span>
          )}
          {turn.model_used_back && (
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 px-2.5 py-1 text-[11px] text-[var(--text-secondary)]">
              <span className="font-medium text-[var(--director-warn)]">导演模型</span>
              <span className="font-mono">{turn.model_used_back}</span>
            </span>
          )}
        </div>
      )}

      {/* Token、缓存命中与费用统计 */}
      {hasUsageStats(usage) && (
        <div className="mt-2.5 space-y-1.5 rounded-xl border border-[var(--border-subtle)]/80 bg-[var(--bg-surface)]/75 px-3 py-2">
          {hasAgentBreakdown ? (
            <>
              {usage.main && hasUsageStats(usage.main) && (
                <UsageMetricsRow label="演员用量" detail={usage.main} />
              )}
              {usage.back && hasUsageStats(usage.back) && (
                <UsageMetricsRow label="导演用量" detail={usage.back} />
              )}
              {usage.state && hasUsageStats(usage.state) && (
                <UsageMetricsRow label="状态结算用量" detail={usage.state} />
              )}
              <div className="border-t border-[var(--border-subtle)]/70 pt-1">
                <UsageMetricsRow label="本轮合计" detail={usage} />
              </div>
            </>
          ) : (
            <UsageMetricsRow label="本轮用量" detail={usage} />
          )}
        </div>
      )}

      {/* 世界书召回快照（若有） */}
      {worldRecallSnapshots.length > 0 && (
        <div className="mt-2.5">
          <button
            type="button"
            onClick={() => setRecallExpanded((v) => !v)}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--director-warn)] hover:underline"
          >
            {recallExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
            <span>世界书 FTS 召回快照（{worldRecallSnapshots.length} 段）</span>
          </button>
          {recallExpanded && (
            <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
              {worldRecallSnapshots.join('\n\n---\n\n')}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

// =============================================================================
// AssistantTurn 主组件
// =============================================================================

export interface AssistantTurnProps {
  /** 角色卡标识 */
  cardId: string;
  /** 角色卡显示名称 */
  cardName?: string;
  /** 角色卡头像媒体 ID */
  cardAvatarMediaId?: string | null;
  /** 已持久化的轮次记录（纯实时态尚未落库时可为空） */
  turn?: TurnRecord;
  /** 关联的实时流式状态（流式进行中传入） */
  stream?: CardStreamState;
  /** 是否为当前对话最新一轮（决定是否显示重生成按钮） */
  isLatestTurn?: boolean;
  /** 当前角色卡是否正处于生成/重生成/回退忙碌态 */
  isBusy?: boolean;
  /** 当前角色卡是否启用了结构化状态追踪 */
  stateEnabled?: boolean;
  /** 是否正在单独重跑状态师 */
  isRegeneratingState?: boolean;
  /** 是否正在切换重生成候选版本 */
  isSelectingVariant?: boolean;
  /** 模型上下文总长度兜底值（供未持久化 context_window 的旧轮次补全 /总长度） */
  fallbackContextWindow?: number | null;
  /** 直接触发重生成回调（支持 main_only / full_turn / state_only） */
  onRegenerate?: (
    mode: RegenerateMode,
    hint?: string | null,
  ) => Promise<void> | void;
  /** 切换最新轮重生成候选版本回调 */
  onSelectVariant?: (
    turnId: string,
    variantIndex: number,
  ) => Promise<void> | void;
  /** 请求父级打开单例「连同导演重生成」弹窗 */
  onRequestFullRegenerate?: (turn: TurnRecord) => void;
  /** 直接触发回退回调（向后兼容） */
  onRewind?: (turnIndex: number) => Promise<void> | void;
  /** 请求父级打开单例「时空回退确认」弹窗 */
  onRequestRewind?: (turn: TurnRecord) => void;
  /** 请求父级打开单例「编辑 AI 回复」弹窗 */
  onRequestEditTurn?: (turn: TurnRecord, currentText: string) => void;
  className?: string;
}

/**
 * 角色完整回复轮次组件（已做 React.memo 缓存，重生成/回退弹窗提升至 MessageList 单例复用）：
 * 1. 主动消息标识（origin === 'proactive'）
 * 2. 阶段指示器（director_thinking / tool_running）
 * 3. 稳定挂载的可折叠流式思考块（ThinkingBlock，流式结束不卸载重挂载）
 * 4. 普通工具调用卡片（非生图工具，位于正文之前）
 * 5. 高性能富文本正文（MarkdownBlock）
 * 6. 应景配图与异步生图卡片（位于正文末尾，按原图真实比例完整展示）与中断/错误状态标签
 * 7. 消息操作栏（局域网兼容复制、重生成与连同导演重生成、回退到此轮、导演详情）
 */
export const AssistantTurn = memo(function AssistantTurn({
  cardId,
  cardName,
  cardAvatarMediaId = null,
  turn,
  stream,
  isLatestTurn = false,
  isBusy = false,
  stateEnabled = true,
  isRegeneratingState = false,
  isSelectingVariant = false,
  fallbackContextWindow = null,
  onRegenerate,
  onSelectVariant,
  onRequestFullRegenerate,
  onRewind,
  onRequestRewind,
  onRequestEditTurn,
  className,
}: AssistantTurnProps) {
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);

  const [copied, setCopied] = useState(false);
  const [regenMenuOpen, setRegenMenuOpen] = useState(false);
  const [directorDetailsOpen, setDirectorDetailsOpen] = useState(false);

  const isLiveStreaming = Boolean(stream?.isStreaming);
  const isSettlingState =
    isLiveStreaming && stream?.phase === 'state_settling';
  const isMainTextSettled =
    isLiveStreaming &&
    (stream?.phase === 'state_settling' || stream?.phase === 'main_completed');

  // 1. 提取持久化记录中的思考块、正文文本、媒体引用、工具调用、生图错误与常规错误
  const parsedTurn = useMemo(() => {
    const thinkingBlocks: ThinkingContentBlock[] = [];
    const textParts: string[] = [];
    const mediaRefs: MediaRefContentBlock[] = [];
    const agentTools: AgentToolTraceEntry[] = [];
    const backfilledMediaIds = new Set<string>();
    const mediaErrorMap = new Map<string, string>();
    const proactiveMedias: Array<{ media_id: string; status?: MediaStatus }> = [];
    const worldRecallSnapshots: string[] = [];
    const errorMessages: string[] = [];
    const stateErrorMessages: string[] = [];

    if (turn?.assistant_content) {
      for (const block of turn.assistant_content) {
        if (block.type === 'thinking') {
          thinkingBlocks.push(block);
        } else if (block.type === 'text' && block.text) {
          textParts.push(block.text);
        } else if (block.type === 'media_ref' && block.media_id) {
          mediaRefs.push(block);
        }
      }
    }

    if (turn?.tool_trace) {
      for (const entry of turn.tool_trace) {
        if (isAgentToolTrace(entry)) {
          agentTools.push(entry);
        } else if (isMediaBackfillTrace(entry)) {
          backfilledMediaIds.add(entry.media_id);
        } else if (isMediaErrorTrace(entry)) {
          mediaErrorMap.set(
            entry.media_id,
            entry.error?.trim() || '配图生成失败，请检查生图服务日志',
          );
        } else if (isProactiveMediaTrace(entry)) {
          proactiveMedias.push(entry);
        } else if (isWorldRecallTrace(entry)) {
          if (entry.content.trim()) {
            worldRecallSnapshots.push(entry.content.trim());
          }
        } else if (isStateErrorTrace(entry)) {
          if (entry.message.trim()) {
            stateErrorMessages.push(entry.message.trim());
          }
        } else if (isErrorTrace(entry)) {
          if (entry.message.trim()) {
            errorMessages.push(entry.message.trim());
          }
        }
      }
    }

    return {
      thinkingBlocks,
      responseText: textParts.join('\n\n'),
      mediaRefs,
      agentTools,
      backfilledMediaIds,
      mediaErrorMap,
      proactiveMedias,
      worldRecallSnapshots,
      errorMessages,
      stateErrorMessages,
    };
  }, [turn]);

  // 2. 合并最终正文文本（流式态优先流式文本，历史态使用持久化文本）
  const displayText = isLiveStreaming
    ? stream?.responseText || (isMainTextSettled ? parsedTurn.responseText : '') || ''
    : parsedTurn.responseText || stream?.responseText || '';

  // 3. 统一构造 ThinkingBlock 属性，保持组件实例稳定不随流式结束销毁重挂载
  const thinkingProps = useMemo(() => {
    if (isLiveStreaming && stream) {
      const liveSegments: ThinkingSegment[] =
        stream.thinkingSegments.length > 0
          ? stream.thinkingSegments.map((seg) => ({
              content: seg.content,
              redacted: false,
            }))
          : stream.thinkingText
            ? [{ content: stream.thinkingText, redacted: false }]
            : [];

      if (liveSegments.length === 0) {
        return null;
      }

      const isCurrentlyThinking = stream.isActivelyThinking;
      return {
        segments: liveSegments,
        isThinking: isCurrentlyThinking,
        hasResponseStarted:
          (!isCurrentlyThinking && stream.responseText.length > 0) ||
          stream.phase === 'state_settling' ||
          stream.phase === 'main_completed',
        startedAt: stream.thinkingStartedAt,
        baseElapsedMs: stream.thinkingAccumulatedMs,
        durationMs: isCurrentlyThinking ? null : stream.thinkingDurationMs,
        defaultExpanded: undefined as boolean | undefined,
      };
    }

    if (parsedTurn.thinkingBlocks.length > 0) {
      return {
        segments: parsedTurn.thinkingBlocks.map((block) => ({
          content: block.thinking,
          redacted: Boolean(block.redacted),
        })),
        isThinking: false,
        hasResponseStarted: true,
        startedAt: null as number | null,
        baseElapsedMs: 0,
        durationMs: null as number | null,
        defaultExpanded: false as boolean | undefined,
      };
    }

    return null;
  }, [isLiveStreaming, parsedTurn.thinkingBlocks, stream]);

  // 4. 合并并按 media_id 去重工具调用与异步生图卡片
  const visibleToolItems = useMemo<NormalizedToolCallItem[]>(() => {
    const items: NormalizedToolCallItem[] = [];
    const seenMediaIds = new Set<string>();

    if (isLiveStreaming && stream) {
      for (const t of stream.tools) {
        if (!directorDebugMode && t.agent === 'back' && !t.isImageTool) {
          continue;
        }
        if (t.isImageTool && t.mediaId) {
          if (seenMediaIds.has(t.mediaId)) {
            continue;
          }
          seenMediaIds.add(t.mediaId);
        }
        items.push({
          key: t.id,
          cardId,
          toolName: t.toolName,
          agent: t.agent,
          status: t.status,
          arguments: t.arguments,
          resultPreview: t.resultPreview,
          isImageTool: Boolean(t.isImageTool),
          mediaId: t.mediaId ?? null,
          initialMediaStatus: normalizeRawMediaStatus(t.mediaStatus),
          promptSummary: extractPromptFromArgs(t.arguments),
        });
      }
      return items;
    }

    // 历史持久化模式：聚合 media_ref、proactive_media、多版本 variants 与 media_error 状态映射
    const mediaRefStatusMap = new Map<string, MediaStatus>();
    const mediaRefByMediaId = new Map<string, MediaRefContentBlock>();
    for (const ref of parsedTurn.mediaRefs) {
      if (ref.status) {
        mediaRefStatusMap.set(ref.media_id, ref.status);
      }
      mediaRefByMediaId.set(ref.media_id, ref);
      if (Array.isArray(ref.variants)) {
        for (const v of ref.variants) {
          if (v.media_id) {
            mediaRefByMediaId.set(v.media_id, ref);
            if (v.status) {
              mediaRefStatusMap.set(v.media_id, v.status);
            }
          }
        }
      }
    }
    for (const pm of parsedTurn.proactiveMedias) {
      if (pm.status && !mediaRefStatusMap.has(pm.media_id)) {
        mediaRefStatusMap.set(pm.media_id, pm.status);
      }
    }

    const resolveHistoricalMediaStatus = (
      mediaId: string,
      fallbackRaw?: string | null,
    ): MediaStatus => {
      if (parsedTurn.backfilledMediaIds.has(mediaId)) {
        return 'ready';
      }
      if (parsedTurn.mediaErrorMap.has(mediaId)) {
        return 'failed';
      }
      return (
        mediaRefStatusMap.get(mediaId) ??
        normalizeRawMediaStatus(fallbackRaw) ??
        'pending'
      );
    };

    const buildNormalizedVariants = (
      primaryMediaId: string | null,
      primaryFallbackStatus?: string | null,
      traceVariants?: Array<{ media_id: string; status?: MediaStatus }>,
      linkedRef?: MediaRefContentBlock,
    ) => {
      const orderedIds: string[] = [];
      const fallbackMap = new Map<string, string | null | undefined>();
      const pushVariant = (mid?: string | null, rawSt?: string | null) => {
        const cleaned = (mid ?? '').trim();
        if (!cleaned) {
          return;
        }
        if (!orderedIds.includes(cleaned)) {
          orderedIds.push(cleaned);
        }
        if (rawSt && !fallbackMap.has(cleaned)) {
          fallbackMap.set(cleaned, rawSt);
        }
      };

      if (linkedRef?.variants && linkedRef.variants.length > 0) {
        for (const v of linkedRef.variants) {
          pushVariant(v.media_id, v.status);
        }
      }
      if (traceVariants && traceVariants.length > 0) {
        for (const v of traceVariants) {
          pushVariant(v.media_id, v.status);
        }
      }
      if (primaryMediaId) {
        pushVariant(primaryMediaId, primaryFallbackStatus);
      }
      if (linkedRef?.media_id) {
        pushVariant(linkedRef.media_id, linkedRef.status);
      }

      return orderedIds.map((vid) => ({
        mediaId: vid,
        initialStatus: resolveHistoricalMediaStatus(vid, fallbackMap.get(vid)),
        mediaError: parsedTurn.mediaErrorMap.get(vid) ?? null,
      }));
    };

    const turnId = turn?.id ?? null;

    for (let i = 0; i < parsedTurn.agentTools.length; i += 1) {
      const entry = parsedTurn.agentTools[i];
      const isImg = Boolean(entry.is_image_tool);
      if (!directorDebugMode && entry.agent === 'back' && !isImg) {
        continue;
      }

      const mediaId = entry.media_id ?? null;
      const linkedRef =
        (mediaId ? mediaRefByMediaId.get(mediaId) : undefined) ??
        entry.variants
          ?.map((v) => mediaRefByMediaId.get(v.media_id))
          .find((r): r is MediaRefContentBlock => Boolean(r));
      const variants = isImg
        ? buildNormalizedVariants(
            mediaId,
            entry.media_status,
            entry.variants,
            linkedRef,
          )
        : undefined;

      if (isImg && variants && variants.length > 0) {
        if (variants.some((v) => seenMediaIds.has(v.mediaId))) {
          continue;
        }
        for (const v of variants) {
          seenMediaIds.add(v.mediaId);
        }
      }

      const effectiveMediaId =
        linkedRef?.media_id ??
        (variants && variants.length > 0
          ? variants[variants.length - 1].mediaId
          : mediaId);
      const initialMediaStatus = effectiveMediaId
        ? resolveHistoricalMediaStatus(effectiveMediaId, entry.media_status)
        : undefined;
      const mediaError = effectiveMediaId
        ? parsedTurn.mediaErrorMap.get(effectiveMediaId)
        : undefined;

      items.push({
        key: entry.tool_call_id || `trace-${i}-${entry.tool_name}`,
        cardId,
        turnId,
        toolName: entry.tool_name,
        agent: entry.agent,
        status: entry.is_error ? 'error' : 'done',
        arguments: entry.arguments,
        resultPreview: entry.result_preview,
        isImageTool: isImg,
        mediaId: effectiveMediaId,
        initialMediaStatus,
        mediaError,
        promptSummary: extractPromptFromArgs(entry.arguments),
        variants,
      });
    }

    // 补充独立存在的 media_ref（如主动消息配图或工具记录未包含的生图）
    for (const ref of parsedTurn.mediaRefs) {
      const variants = buildNormalizedVariants(
        ref.media_id,
        ref.status,
        undefined,
        ref,
      );
      if (variants.some((v) => seenMediaIds.has(v.mediaId))) {
        continue;
      }
      for (const v of variants) {
        seenMediaIds.add(v.mediaId);
      }
      items.push({
        key: `media-ref-${ref.media_id}`,
        cardId,
        turnId,
        toolName: '应景配图',
        agent: 'main',
        status: 'done',
        isImageTool: true,
        mediaId: ref.media_id,
        initialMediaStatus: resolveHistoricalMediaStatus(ref.media_id, ref.status),
        mediaError: parsedTurn.mediaErrorMap.get(ref.media_id),
        variants,
      });
    }

    for (const pm of parsedTurn.proactiveMedias) {
      if (seenMediaIds.has(pm.media_id)) {
        continue;
      }
      const linkedRef = mediaRefByMediaId.get(pm.media_id);
      const variants = buildNormalizedVariants(
        pm.media_id,
        pm.status,
        undefined,
        linkedRef,
      );
      for (const v of variants) {
        seenMediaIds.add(v.mediaId);
      }
      items.push({
        key: `proactive-media-${pm.media_id}`,
        cardId,
        turnId,
        toolName: '主动配图',
        agent: 'main',
        status: 'done',
        isImageTool: true,
        mediaId: pm.media_id,
        initialMediaStatus: resolveHistoricalMediaStatus(pm.media_id, pm.status),
        mediaError: parsedTurn.mediaErrorMap.get(pm.media_id),
        variants,
      });
    }

    return items;
  }, [cardId, directorDebugMode, isLiveStreaming, parsedTurn, stream, turn?.id]);

  // 4.5 拆分普通工具调用（正文前）与生图/配图卡片（正文末尾）
  const nonImageToolItems = useMemo(
    () => visibleToolItems.filter((item) => !item.isImageTool),
    [visibleToolItems],
  );
  const imageToolItems = useMemo(
    () => visibleToolItems.filter((item) => item.isImageTool),
    [visibleToolItems],
  );

  // 5. 阶段指示器展示逻辑
  const phaseIndicator = useMemo(() => {
    if (
      !isLiveStreaming ||
      !stream ||
      stream.phase === 'state_settling' ||
      stream.phase === 'main_completed'
    ) {
      return null;
    }

    if (stream.phase === 'director_thinking') {
      return {
        icon: 'sparkles' as const,
        text: '剧情酝酿中…',
      };
    }

    if (stream.phase === 'narrative_polishing') {
      return {
        icon: 'sparkles' as const,
        text: '正在润色叙事视角…',
      };
    }

    if (stream.phase === 'tool_running') {
      const runningNames = stream.tools
        .filter((t) => t.status === 'running')
        .map((t) => t.toolName);
      return {
        icon: 'tool' as const,
        text:
          runningNames.length > 0
            ? `正在调用工具：${runningNames.join('、')}`
            : '正在调用工具…',
      };
    }

    // 进入 main_streaming 后，一旦正文或思考开始输出立即消隐
    if (stream.phase === 'main_streaming') {
      if (stream.responseText.length > 0 || stream.thinkingText.length > 0) {
        return null;
      }
      return {
        icon: 'sparkles' as const,
        text: '正在组织回复…',
      };
    }

    // 刚提交等待后端首个 phase 帧的极轻过渡态
    if (!stream.responseText && !stream.thinkingText && stream.tools.length === 0) {
      return {
        icon: 'sparkles' as const,
        text: '正在准备回应…',
      };
    }

    return null;
  }, [isLiveStreaming, stream]);

  // 6. 本轮可见的状态变动微标列表（非调试模式下前端兜底过滤 hidden 字段）
  const visibleStatePatches = useMemo(() => {
    if (isLiveStreaming || !turn?.state_patches || turn.state_patches.length === 0) {
      return [];
    }
    return turn.state_patches
      .filter((patch) => patch && patch.key && (directorDebugMode || !patch.hidden))
      .map((patch) => formatStatePatch(patch));
  }, [directorDebugMode, isLiveStreaming, turn?.state_patches]);

  // 7. 导演调试详情可见条件
  const hasDirectorDetails = useMemo(() => {
    if (!directorDebugMode || !turn) {
      return false;
    }
    return Boolean(
      turn.director_tier ||
        turn.director_note ||
        turn.model_used_main ||
        turn.model_used_back ||
        hasUsageStats(turn.usage) ||
        parsedTurn.worldRecallSnapshots.length > 0,
    );
  }, [directorDebugMode, parsedTurn.worldRecallSnapshots.length, turn]);

  // 7. 交互动作
  const handleCopyText = useCallback(async () => {
    const textToCopy = displayText.trim();
    if (!textToCopy) {
      toast.info('当前轮次没有可复制的正文内容');
      return;
    }
    const ok = await copyToClipboard(textToCopy);
    if (ok) {
      setCopied(true);
      toast.success('已复制正文内容');
      window.setTimeout(() => setCopied(false), 1800);
    } else {
      toast.error('复制失败，请检查浏览器剪贴板权限或手动复制');
    }
  }, [displayText]);

  const handleTriggerFullRegenerate = useCallback(() => {
    if (!turn) {
      return;
    }
    if (onRequestFullRegenerate) {
      onRequestFullRegenerate(turn);
      return;
    }
    void onRegenerate?.('full_turn', null);
  }, [onRegenerate, onRequestFullRegenerate, turn]);

  const handleTriggerRewind = useCallback(() => {
    if (!turn) {
      return;
    }
    if (onRequestRewind) {
      onRequestRewind(turn);
      return;
    }
    void onRewind?.(turn.turn_index);
  }, [onRequestRewind, onRewind, turn]);

  const footerMetricsText = useMemo(
    () => formatTurnFooterMetrics(turn?.usage, fallbackContextWindow),
    [fallbackContextWindow, turn?.usage],
  );

  const isProactive = turn?.origin === 'proactive';
  const isOpeningGreeting = Boolean(
    isProactive && turn?.turn_index === 1 && !turn?.model_used_main,
  );
  const showActionBar = !isLiveStreaming && Boolean(turn) && turn?.status !== 'running';
  const canRegenerate = Boolean(
    isLatestTurn &&
      !isBusy &&
      !isOpeningGreeting &&
      (onRegenerate || onRequestFullRegenerate),
  );
  const variantCount = turn?.variants?.length ?? 0;
  const activeVariantIndex =
    turn?.active_variant_index ?? (variantCount > 0 ? variantCount - 1 : 0);
  const showVariantSwitcher = Boolean(
    isLatestTurn &&
      !isOpeningGreeting &&
      variantCount > 1 &&
      turn &&
      onSelectVariant,
  );
  const canRewind = Boolean(onRequestRewind || onRewind);

  return (
    <article className={cn('group relative w-full min-w-0', className)}>
      {/* 1) 主动消息居中时间线与胶囊（与移动端对齐） */}
      {isProactive && turn && (
        <div className="mb-3 flex items-center gap-3 px-1">
          <div className="h-px flex-1 bg-[var(--border-subtle)]" />
          <div className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] font-medium text-[var(--text-secondary)]">
            <Clock className="h-3 w-3 text-[var(--accent)]" />
            <span className="tabular-nums">
              {formatTimestamp(turn.created_at, 'time')} ·{' '}
              {turn.turn_index === 1 && !turn.model_used_main ? '故事开场' : '主动消息'}
            </span>
          </div>
          <div className="h-px flex-1 bg-[var(--border-subtle)]" />
        </div>
      )}

      {/* 角色回复精致阅读卡片主体（参考移动端卡片结构 + 头像 + 楼层） */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] sm:px-5 sm:py-4">
        {/* 角色身份锚点顶栏：圆形头像 + 角色名 + 时间 + 楼层/回应中徽标 */}
        <div className="mb-2.5 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-full border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] text-xs font-semibold text-[var(--accent)]">
              {cardAvatarMediaId ? (
                <AuthImage
                  mediaId={cardAvatarMediaId}
                  alt={cardName || '角色'}
                  compact
                  className="h-full w-full"
                  imgClassName="h-full w-full object-cover"
                />
              ) : (
                getInitials(cardName || '角色')
              )}
            </div>
            <span className="truncate text-[14px] font-semibold text-[var(--text-primary)]">
              {cardName || '角色'}
            </span>
            {turn?.created_at ? (
              <span className="shrink-0 text-[11.5px] text-[var(--text-secondary)]/75 tabular-nums">
                {formatTimestamp(turn.created_at, 'time')}
              </span>
            ) : null}
          </div>

          {isLiveStreaming ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)] animate-breathe" />
              <span>回应中</span>
            </span>
          ) : turn ? (
            <span
              title={`第 ${turn.turn_index} 轮`}
              className="inline-flex shrink-0 items-center rounded-full bg-[var(--bg-sidebar)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--text-secondary)] tabular-nums"
            >
              #{turn.turn_index}
            </span>
          ) : null}
        </div>

        {/* 2) 阶段指示器（phase） */}
        {phaseIndicator && (
          <div className="mb-2.5 inline-flex items-center gap-2 rounded-full bg-[var(--accent-soft)]/70 px-3 py-1.5 text-xs font-medium text-[var(--accent)]">
            {phaseIndicator.icon === 'sparkles' ? (
              <Sparkles className="h-3.5 w-3.5 shrink-0 animate-breathe" />
            ) : (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            )}
            <span className="animate-breathe">{phaseIndicator.text}</span>
            {phaseIndicator.icon === 'tool' && (
              <Wrench className="h-3 w-3 shrink-0 opacity-75" />
            )}
          </div>
        )}

        {/* 后台运行中但本地尚未捕获流式帧的过渡兜底提示 */}
        {!isLiveStreaming && turn?.status === 'running' && !displayText && (
          <div className="mb-2.5 inline-flex items-center gap-2 rounded-full bg-[var(--bg-surface-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)]">
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent)] animate-breathe" />
            <span className="animate-breathe">角色正在回应中…</span>
          </div>
        )}

        {/* 3) 稳定挂载的可折叠思考块（流式到落库保持同一位置与实例，绝不强行重置展开态） */}
        {thinkingProps && (
          <ThinkingBlock
            segments={thinkingProps.segments}
            isThinking={thinkingProps.isThinking}
            hasResponseStarted={thinkingProps.hasResponseStarted}
            startedAt={thinkingProps.startedAt}
            baseElapsedMs={thinkingProps.baseElapsedMs}
            durationMs={thinkingProps.durationMs}
            defaultExpanded={thinkingProps.defaultExpanded}
          />
        )}

        {/* 4) 普通工具调用卡片（非生图工具置于正文前） */}
        {nonImageToolItems.length > 0 && (
          <div className="my-2 space-y-2">
            {nonImageToolItems.map((toolItem) => (
              <ToolCallCard key={toolItem.key} item={toolItem} />
            ))}
          </div>
        )}

        {/* 5) 高性能富文本正文 */}
        {displayText ? (
          <MarkdownBlock
            content={displayText}
            isStreaming={isLiveStreaming && !isMainTextSettled}
            className="mt-1.5"
          />
        ) : null}

        {/* 5.2) 应景配图与异步生图卡片（统一置于正文末尾） */}
        {imageToolItems.length > 0 && (
          <div className="mt-3 space-y-2.5">
            {imageToolItems.map((toolItem) => (
              <ToolCallCard key={toolItem.key} item={toolItem} />
            ))}
          </div>
        )}

        {/* 中断 / 异常状态柔和标签（最新轮次支持一键重试） */}
        {!isLiveStreaming && turn?.status === 'aborted' && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2.5 py-1 text-xs text-[var(--text-secondary)]">
              <OctagonX className="h-3.5 w-3.5 text-[var(--warning)]" />
              <span>生成已中断</span>
            </div>
            {canRegenerate && (
              <button
                type="button"
                onClick={() => void onRegenerate?.('main_only')}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--accent)]/35 bg-[var(--accent-soft)]/55 px-2.5 py-1 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent-soft)]"
              >
                <RotateCw className="h-3 w-3" />
                <span>重新生成</span>
              </button>
            )}
          </div>
        )}

        {!isLiveStreaming && turn?.status === 'error' && (
          <div className="mt-3 flex flex-wrap items-start justify-between gap-2.5 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/45 px-3 py-2.5 text-xs text-[var(--danger)]">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 space-y-0.5">
                <div className="font-medium">本轮生成出现异常</div>
                {parsedTurn.errorMessages.length > 0 && (
                  <p className="break-words leading-relaxed text-[var(--text-secondary)]">
                    {parsedTurn.errorMessages.join('；')}
                  </p>
                )}
              </div>
            </div>
            {canRegenerate && (
              <button
                type="button"
                onClick={() => void onRegenerate?.('main_only')}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--danger)] shadow-2xs ring-1 ring-[var(--danger)]/30 transition-colors hover:bg-[var(--danger-bg)]"
              >
                <RotateCw className="h-3 w-3" />
                <span>重试本轮</span>
              </button>
            )}
          </div>
        )}

        {/* 5.5) 状态师降级提醒与结算进度提示（置底显示避免正文位移） */}
        {isSettlingState && (
          <div className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1 text-xs text-[var(--text-secondary)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
            <span>状态师正在结算本轮状态…</span>
          </div>
        )}

        {!isLiveStreaming && isLatestTurn && isRegeneratingState && (
          <div className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1 text-xs text-[var(--text-secondary)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
            <span>状态师正在重新结算本轮状态…</span>
          </div>
        )}

        {!isLiveStreaming &&
          !(isLatestTurn && isRegeneratingState) &&
          parsedTurn.stateErrorMessages.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[color-mix(in_srgb,var(--director-warn)_38%,var(--border-subtle))] bg-[var(--director-warn-bg)]/45 px-3 py-2 text-xs text-[var(--director-warn)]">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span className="break-words leading-relaxed">
                  {parsedTurn.stateErrorMessages.join('；')}
                </span>
              </div>
              {canRegenerate && stateEnabled && (
                <button
                  type="button"
                  onClick={() => void onRegenerate?.('state_only')}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--director-warn)] shadow-2xs ring-1 ring-[var(--director-warn)]/35 transition-colors hover:bg-[var(--director-warn-bg)]"
                >
                  <RotateCw className="h-3 w-3" />
                  <span>重跑状态师</span>
                </button>
              )}
            </div>
          )}

        {/* 6) 本轮状态变动结构化可折叠卡片（参考移动端，默认折叠、展开严格对齐） */}
        {visibleStatePatches.length > 0 && (
          <StateChangesCard
            patches={visibleStatePatches}
            turnIndex={turn?.turn_index}
          />
        )}

        {/* 7) 卡片底部操作栏 + 右侧模型元信息 */}
        {showActionBar && turn && (
          <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)]/70 pt-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {/* 最新轮重生成多版本切换器 < 1 / N > */}
              {showVariantSwitcher && (
                <div
                  title="切换本轮候选版本（同步还原对应工作区与状态快照）"
                  className="inline-flex items-center overflow-hidden rounded-full border border-[var(--accent)]/30 bg-[var(--accent-soft)]/50 text-xs font-medium text-[var(--accent)]"
                >
                  <button
                    type="button"
                    disabled={isBusy || activeVariantIndex <= 0}
                    onClick={() =>
                      void onSelectVariant?.(turn.id, activeVariantIndex - 1)
                    }
                    aria-label="上一个回复版本"
                    className="inline-flex h-6 w-6 items-center justify-center transition-colors hover:bg-[var(--accent-soft)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="inline-flex min-w-[38px] items-center justify-center px-1 font-mono text-[11px] font-semibold tabular-nums">
                    {isSelectingVariant ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      `${activeVariantIndex + 1}/${variantCount}`
                    )}
                  </span>
                  <button
                    type="button"
                    disabled={isBusy || activeVariantIndex >= variantCount - 1}
                    onClick={() =>
                      void onSelectVariant?.(turn.id, activeVariantIndex + 1)
                    }
                    aria-label="下一个回复版本"
                    className="inline-flex h-6 w-6 items-center justify-center transition-colors hover:bg-[var(--accent-soft)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {/* 复制正文 */}
              <button
                type="button"
                onClick={() => void handleCopyText()}
                className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-sidebar)]/80 px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[var(--success)]" />
                    <span className="text-[var(--success)]">已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>复制正文</span>
                  </>
                )}
              </button>

              {/* 直接微调编辑本轮角色回复 */}
              {onRequestEditTurn && turn.status !== 'running' && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => onRequestEditTurn(turn, displayText)}
                  title="直接编辑微调此轮角色回复正文（不触发重新生成）"
                  className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-sidebar)]/80 px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <PencilLine className="h-3.5 w-3.5" />
                  <span>编辑</span>
                </button>
              )}

              {/* 重生成（仅最新一轮且非流式/非忙碌态显示） */}
              {canRegenerate && (
                <div className="inline-flex items-center overflow-hidden rounded-full bg-[var(--bg-sidebar)]/80">
                  <button
                    type="button"
                    onClick={() => void onRegenerate?.('main_only')}
                    title="保留当前导演判定，仅重新生成角色回复"
                    className="inline-flex items-center gap-1.5 py-1 pl-2.5 pr-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                    <span>重生成</span>
                  </button>

                  <DropdownMenu.Root
                    open={regenMenuOpen}
                    onOpenChange={setRegenMenuOpen}
                  >
                    <DropdownMenu.Trigger asChild>
                      <button
                        type="button"
                        aria-label="更多重生成选项"
                        className="inline-flex items-center border-l border-[var(--border-subtle)]/70 py-1 pl-1.5 pr-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus:outline-none"
                      >
                        <ChevronDown className="h-3.5 w-3.5" />
                      </button>
                    </DropdownMenu.Trigger>

                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        align="start"
                        sideOffset={6}
                        className="z-50 min-w-[220px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 shadow-[var(--shadow-floating)]"
                      >
                        <DropdownMenu.Item
                          onSelect={() => void onRegenerate?.('main_only')}
                          className="flex cursor-pointer flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left outline-none transition-colors hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)]"
                        >
                          <span className="text-xs font-medium text-[var(--text-primary)]">
                            仅重生成回复
                          </span>
                          <span className="text-[11px] text-[var(--text-secondary)]">
                            保留本轮导演判定，快速重新演绎回复
                          </span>
                        </DropdownMenu.Item>

                        <DropdownMenu.Item
                          onSelect={handleTriggerFullRegenerate}
                          className="mt-0.5 flex cursor-pointer flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left outline-none transition-colors hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)]"
                        >
                          <span className="text-xs font-medium text-[var(--text-primary)]">
                            连同导演重生成
                          </span>
                          <span className="text-[11px] text-[var(--text-secondary)]">
                            回档本轮导演状态，可附带临时剧情引导
                          </span>
                        </DropdownMenu.Item>

                        {stateEnabled && (
                          <DropdownMenu.Item
                            onSelect={() => void onRegenerate?.('state_only')}
                            className="mt-0.5 flex cursor-pointer flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left outline-none transition-colors hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)]"
                          >
                            <span className="text-xs font-medium text-[var(--text-primary)]">
                              仅重生成状态（状态师）
                            </span>
                            <span className="text-[11px] text-[var(--text-secondary)]">
                              保留当前回复正文，重新核算本轮状态变动
                            </span>
                          </DropdownMenu.Item>
                        )}
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                </div>
              )}

              {/* 回退到此轮 */}
              {canRewind && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleTriggerRewind}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-sidebar)]/80 px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--danger-bg)]/70 hover:text-[var(--danger)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <History className="h-3.5 w-3.5" />
                  <span>回退到此轮</span>
                </button>
              )}

              {/* 导演详情（仅导演调试视角开启且本轮有数据时可见） */}
              {hasDirectorDetails && (
                <button
                  type="button"
                  onClick={() => setDirectorDetailsOpen((prev) => !prev)}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors',
                    directorDetailsOpen
                      ? 'bg-[var(--director-warn-bg)] text-[var(--director-warn)]'
                      : 'bg-[var(--director-warn-bg)]/65 text-[var(--director-warn)] hover:bg-[var(--director-warn-bg)]',
                  )}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  <span>导演详情</span>
                  {directorDetailsOpen ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                </button>
              )}
            </div>

            {footerMetricsText && (
              <span className="font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]/80">
                {footerMetricsText}
              </span>
            )}
          </div>
        )}

        {/* 导演详情折叠区 */}
        {showActionBar && turn && hasDirectorDetails && directorDetailsOpen && (
          <DirectorDetailsPanel
            turn={turn}
            worldRecallSnapshots={parsedTurn.worldRecallSnapshots}
          />
        )}
      </div>
    </article>
  );
});
