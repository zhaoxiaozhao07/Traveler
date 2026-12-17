import { useCallback, useMemo, useState, type MouseEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  History,
  Loader2,
  OctagonX,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AgentToolTraceEntry,
  DirectorTier,
  MediaRefContentBlock,
  MediaStatus,
  ThinkingContentBlock,
  ToolTraceEntry,
  TurnRecord,
  TurnUsage,
  UsageDetail,
} from '@/api/types';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import {
  cn,
  formatCostUsd,
  formatTimestamp,
  formatTokenCount,
} from '@/lib/utils';
import type { CardStreamState } from '@/stores/useStreamStore';
import { useUIStore } from '@/stores/useUIStore';
import { MarkdownBlock } from './MarkdownBlock';
import { ThinkingBlock } from './ThinkingBlock';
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
  return hasUsageStats(turnUsage.main) || hasUsageStats(turnUsage.back);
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
  const cacheHitRate =
    detail.input && detail.cache_read
      ? Math.min(
          100,
          Math.round((detail.cache_read / (detail.input + detail.cache_read)) * 100),
        )
      : null;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-secondary)]">
      <span className="font-medium text-[var(--text-primary)]">{label}</span>
      <span>输入 {formatTokenCount(detail.input)}</span>
      <span>输出 {formatTokenCount(detail.output)}</span>
      {Boolean(detail.cache_read) && (
        <span className="text-[var(--success)]">
          缓存命中 {formatTokenCount(detail.cache_read)}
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
  const hasMainBackBreakdown = Boolean(usage?.main || usage?.back);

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
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 px-2.5 py-1 text-[11px] text-[var(--text-secondary)]">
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
          {hasMainBackBreakdown ? (
            <>
              {usage.main && hasUsageStats(usage.main) && (
                <UsageMetricsRow label="演员用量" detail={usage.main} />
              )}
              {usage.back && hasUsageStats(usage.back) && (
                <UsageMetricsRow label="导演用量" detail={usage.back} />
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
  /** 已持久化的轮次记录（纯实时态尚未落库时可为空） */
  turn?: TurnRecord;
  /** 关联的实时流式状态（流式进行中传入） */
  stream?: CardStreamState;
  /** 是否为当前对话最新一轮（决定是否显示重生成按钮） */
  isLatestTurn?: boolean;
  /** 当前角色卡是否正处于生成/重生成/回退忙碌态 */
  isBusy?: boolean;
  /** 触发重生成回调 */
  onRegenerate?: (
    mode: 'main_only' | 'full_turn',
    hint?: string | null,
  ) => Promise<void> | void;
  /** 触发时空回退回调 */
  onRewind?: (turnIndex: number) => Promise<void> | void;
  className?: string;
}

/**
 * 角色完整回复轮次组件，严格遵循手册 4.2 节渲染顺序：
 * 1. 主动消息标识（origin === 'proactive'）
 * 2. 阶段指示器（director_thinking / tool_running）
 * 3. 可折叠流式思考块（ThinkingBlock）
 * 4. 工具调用与异步生图卡片（ToolCallCard）
 * 5. 高性能富文本正文（MarkdownBlock）与中断/错误状态标签
 * 6. 消息操作栏（复制正文、重生成与连同导演重生成、回退到此轮、导演详情）
 */
export function AssistantTurn({
  cardName,
  turn,
  stream,
  isLatestTurn = false,
  isBusy = false,
  onRegenerate,
  onRewind,
  className,
}: AssistantTurnProps) {
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);

  const [copied, setCopied] = useState(false);
  const [actionBarPinned, setActionBarPinned] = useState(false);
  const [regenMenuOpen, setRegenMenuOpen] = useState(false);
  const [fullRegenDialogOpen, setFullRegenDialogOpen] = useState(false);
  const [directorHint, setDirectorHint] = useState('');
  const [rewindDialogOpen, setRewindDialogOpen] = useState(false);
  const [isRewinding, setIsRewinding] = useState(false);
  const [directorDetailsOpen, setDirectorDetailsOpen] = useState(false);

  const isLiveStreaming = Boolean(stream?.isStreaming);

  // 1. 提取持久化记录中的思考块、正文文本、媒体引用、工具调用与错误说明
  const parsedTurn = useMemo(() => {
    const thinkingBlocks: ThinkingContentBlock[] = [];
    const textParts: string[] = [];
    const mediaRefs: MediaRefContentBlock[] = [];
    const agentTools: AgentToolTraceEntry[] = [];
    const backfilledMediaIds = new Set<string>();
    const proactiveMedias: Array<{ media_id: string; status?: MediaStatus }> = [];
    const worldRecallSnapshots: string[] = [];
    const errorMessages: string[] = [];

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
        } else if (isProactiveMediaTrace(entry)) {
          proactiveMedias.push(entry);
        } else if (isWorldRecallTrace(entry)) {
          if (entry.content.trim()) {
            worldRecallSnapshots.push(entry.content.trim());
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
      proactiveMedias,
      worldRecallSnapshots,
      errorMessages,
    };
  }, [turn]);

  // 2. 合并最终正文文本（流式态优先流式文本，历史态使用持久化文本）
  const displayText = isLiveStreaming
    ? stream?.responseText ?? ''
    : parsedTurn.responseText || stream?.responseText || '';

  // 3. 合并并按 media_id 去重工具调用与异步生图卡片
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

    // 历史持久化模式：先聚合 media_ref 的状态映射
    const mediaRefStatusMap = new Map<string, MediaStatus>();
    for (const ref of parsedTurn.mediaRefs) {
      if (ref.status) {
        mediaRefStatusMap.set(ref.media_id, ref.status);
      }
    }
    for (const pm of parsedTurn.proactiveMedias) {
      if (pm.status && !mediaRefStatusMap.has(pm.media_id)) {
        mediaRefStatusMap.set(pm.media_id, pm.status);
      }
    }

    for (let i = 0; i < parsedTurn.agentTools.length; i += 1) {
      const entry = parsedTurn.agentTools[i];
      const isImg = Boolean(entry.is_image_tool);
      if (!directorDebugMode && entry.agent === 'back' && !isImg) {
        continue;
      }

      const mediaId = entry.media_id ?? null;
      if (isImg && mediaId) {
        if (seenMediaIds.has(mediaId)) {
          continue;
        }
        seenMediaIds.add(mediaId);
      }

      let initialMediaStatus: MediaStatus | undefined;
      if (mediaId) {
        if (parsedTurn.backfilledMediaIds.has(mediaId)) {
          initialMediaStatus = 'ready';
        } else {
          initialMediaStatus =
            mediaRefStatusMap.get(mediaId) ??
            normalizeRawMediaStatus(entry.media_status) ??
            'pending';
        }
      }

      items.push({
        key: entry.tool_call_id || `trace-${i}-${entry.tool_name}`,
        toolName: entry.tool_name,
        agent: entry.agent,
        status: entry.is_error ? 'error' : 'done',
        arguments: entry.arguments,
        resultPreview: entry.result_preview,
        isImageTool: isImg,
        mediaId,
        initialMediaStatus,
        promptSummary: extractPromptFromArgs(entry.arguments),
      });
    }

    // 补充独立存在的 media_ref（如主动消息配图或工具记录未包含的生图）
    for (const ref of parsedTurn.mediaRefs) {
      if (seenMediaIds.has(ref.media_id)) {
        continue;
      }
      seenMediaIds.add(ref.media_id);
      const resolvedStatus: MediaStatus = parsedTurn.backfilledMediaIds.has(
        ref.media_id,
      )
        ? 'ready'
        : ref.status ?? 'pending';
      items.push({
        key: `media-ref-${ref.media_id}`,
        toolName: '应景配图',
        agent: 'main',
        status: 'done',
        isImageTool: true,
        mediaId: ref.media_id,
        initialMediaStatus: resolvedStatus,
      });
    }

    for (const pm of parsedTurn.proactiveMedias) {
      if (seenMediaIds.has(pm.media_id)) {
        continue;
      }
      seenMediaIds.add(pm.media_id);
      const resolvedStatus: MediaStatus = parsedTurn.backfilledMediaIds.has(
        pm.media_id,
      )
        ? 'ready'
        : pm.status ?? 'pending';
      items.push({
        key: `proactive-media-${pm.media_id}`,
        toolName: '主动配图',
        agent: 'main',
        status: 'done',
        isImageTool: true,
        mediaId: pm.media_id,
        initialMediaStatus: resolvedStatus,
      });
    }

    return items;
  }, [directorDebugMode, isLiveStreaming, parsedTurn, stream]);

  // 4. 阶段指示器展示逻辑
  const phaseIndicator = useMemo(() => {
    if (!isLiveStreaming || !stream) {
      return null;
    }

    if (stream.phase === 'director_thinking') {
      return {
        icon: 'sparkles' as const,
        text: '剧情酝酿中…',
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

    // 进入 main_streaming 后，一旦正文开始吐字立即消隐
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

  // 5. 导演调试详情可见条件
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

  // 6. 交互动作
  const handleCopyText = useCallback(async () => {
    const textToCopy = displayText.trim();
    if (!textToCopy) {
      toast.info('当前轮次没有可复制的正文内容');
      return;
    }
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopied(true);
      toast.success('已复制正文内容');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error('复制失败，请检查浏览器剪贴板权限');
    }
  }, [displayText]);

  const handleConfirmFullRegenerate = useCallback(async () => {
    if (!onRegenerate) {
      return;
    }
    const trimmedHint = directorHint.trim();
    setFullRegenDialogOpen(false);
    setDirectorHint('');
    await onRegenerate('full_turn', trimmedHint || null);
  }, [directorHint, onRegenerate]);

  const handleConfirmRewind = useCallback(async () => {
    if (!turn || !onRewind) {
      return;
    }
    setIsRewinding(true);
    try {
      await onRewind(turn.turn_index);
      setRewindDialogOpen(false);
    } finally {
      setIsRewinding(false);
    }
  }, [onRewind, turn]);

  const handleBodyClick = useCallback((e: MouseEvent<HTMLDivElement>) => {
    // 移动端轻点正文区切换操作栏高亮可见；避免干扰文本选区与内部按钮/链接点击
    const selection = window.getSelection()?.toString();
    if (selection) {
      return;
    }
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, pre, input, textarea')) {
      return;
    }
    setActionBarPinned((prev) => !prev);
  }, []);

  const isProactive = turn?.origin === 'proactive';
  const showActionBar = !isLiveStreaming && Boolean(turn) && turn?.status !== 'running';

  return (
    <article
      onClick={handleBodyClick}
      className={cn('group relative w-full min-w-0', className)}
    >
      {/* 1) 主动消息标识 */}
      {isProactive && turn && (
        <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)]">
          <Clock className="h-3 w-3 text-[var(--accent)]" />
          <span>
            {formatTimestamp(turn.created_at, 'time')} ·{' '}
            {cardName ? `${cardName}主动发来消息` : '角色主动发来消息'}
          </span>
        </div>
      )}

      {/* 2) 阶段指示器（phase） */}
      {phaseIndicator && (
        <div className="mb-2 inline-flex items-center gap-2 rounded-full bg-[var(--bg-surface-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)]">
          {phaseIndicator.icon === 'sparkles' ? (
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent)] animate-breathe" />
          ) : (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
          )}
          <span className="animate-breathe">{phaseIndicator.text}</span>
          {phaseIndicator.icon === 'tool' && (
            <Wrench className="h-3 w-3 shrink-0 opacity-70" />
          )}
        </div>
      )}

      {/* 后台运行中但本地尚未捕获流式帧的过渡兜底提示 */}
      {!isLiveStreaming && turn?.status === 'running' && !displayText && (
        <div className="mb-2 inline-flex items-center gap-2 rounded-full bg-[var(--bg-surface-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)]">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent)] animate-breathe" />
          <span className="animate-breathe">角色正在回应中…</span>
        </div>
      )}

      {/* 3) 可折叠流式思考块（同一回合的多步推理统一整合到单个面板中） */}
      {isLiveStreaming && stream && stream.thinkingText ? (
        <ThinkingBlock
          content={stream.thinkingText}
          isThinking={stream.isStreaming && stream.responseText.length === 0}
          hasResponseStarted={stream.responseText.length > 0}
          startedAt={stream.thinkingStartedAt}
          durationMs={stream.thinkingDurationMs}
        />
      ) : (
        parsedTurn.thinkingBlocks.length > 0 && (
          <ThinkingBlock
            key={`thinking-${turn?.id ?? 'live'}`}
            segments={parsedTurn.thinkingBlocks.map((block) => ({
              content: block.thinking,
              redacted: Boolean(block.redacted),
            }))}
            isThinking={false}
            hasResponseStarted
            defaultExpanded={false}
          />
        )
      )}

      {/* 4) 工具调用与异步生图卡片 */}
      {visibleToolItems.length > 0 && (
        <div className="my-1.5 space-y-1.5">
          {visibleToolItems.map((toolItem) => (
            <ToolCallCard key={toolItem.key} item={toolItem} />
          ))}
        </div>
      )}

      {/* 5) 高性能富文本正文 */}
      {displayText ? (
        <MarkdownBlock
          content={displayText}
          isStreaming={isLiveStreaming}
          className="mt-1"
        />
      ) : null}

      {/* 中断 / 异常状态柔和标签 */}
      {!isLiveStreaming && turn?.status === 'aborted' && (
        <div className="mt-2.5 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)]">
          <OctagonX className="h-3.5 w-3.5 text-[var(--warning)]" />
          <span>生成已中断</span>
        </div>
      )}

      {!isLiveStreaming && turn?.status === 'error' && (
        <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/45 px-3 py-2.5 text-xs text-[var(--danger)]">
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
      )}

      {/* 6) 消息操作栏 */}
      {showActionBar && turn && (
        <div
          data-visible={
            actionBarPinned || regenMenuOpen || directorDetailsOpen
              ? 'true'
              : 'false'
          }
          className="message-action-bar mt-2 flex flex-wrap items-center gap-1"
        >
          {/* 复制正文 */}
          <button
            type="button"
            onClick={() => void handleCopyText()}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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

          {/* 重生成（仅最新一轮且非流式/非忙碌态显示） */}
          {isLatestTurn && !isBusy && onRegenerate && (
            <div className="inline-flex items-center overflow-hidden rounded-lg border border-transparent hover:border-[var(--border-subtle)]">
              <button
                type="button"
                onClick={() => void onRegenerate('main_only')}
                title="保留当前导演判定，仅重新生成角色回复"
                className="inline-flex items-center gap-1 px-2 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
                    className="inline-flex items-center px-1.5 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus:outline-none"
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
                      onSelect={() => void onRegenerate('main_only')}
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
                      onSelect={() => {
                        setDirectorHint('');
                        setFullRegenDialogOpen(true);
                      }}
                      className="mt-0.5 flex cursor-pointer flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left outline-none transition-colors hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)]"
                    >
                      <span className="text-xs font-medium text-[var(--text-primary)]">
                        连同导演重生成
                      </span>
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        回档本轮导演状态，可附带临时剧情引导
                      </span>
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>
          )}

          {/* 回退到此轮 */}
          {onRewind && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => setRewindDialogOpen(true)}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--danger)] disabled:cursor-not-allowed disabled:opacity-45"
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
                'inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs transition-colors',
                directorDetailsOpen
                  ? 'bg-[var(--director-warn-bg)] text-[var(--director-warn)]'
                  : 'text-[var(--director-warn)] hover:bg-[var(--director-warn-bg)]/60',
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
      )}

      {/* 导演详情折叠区 */}
      {showActionBar && turn && hasDirectorDetails && directorDetailsOpen && (
        <DirectorDetailsPanel
          turn={turn}
          worldRecallSnapshots={parsedTurn.worldRecallSnapshots}
        />
      )}

      {/* 连同导演重生成（full_turn）临时引导弹窗 */}
      <Dialog.Root
        open={fullRegenDialogOpen}
        onOpenChange={setFullRegenDialogOpen}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[1px]" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-[71] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-floating)] focus:outline-none sm:p-6">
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
                htmlFor={`director-hint-${turn?.id ?? 'latest'}`}
                className="mb-1.5 block text-xs font-medium text-[var(--text-primary)]"
              >
                临时剧情引导（可选）
              </label>
              <textarea
                id={`director-hint-${turn?.id ?? 'latest'}`}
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

      {/* 回退到此轮二次确认弹窗 */}
      {turn && (
        <ConfirmDialog
          open={rewindDialogOpen}
          onOpenChange={setRewindDialogOpen}
          variant="danger"
          title={`确认回退到第 ${turn.turn_index} 轮？`}
          description={`此操作将通过 Git 同步回档该角色卡的工作区记忆与世界书快照至第 ${turn.turn_index} 轮结束时的状态。第 ${turn.turn_index} 轮之后的全部对话记录、失效的上下文压缩与待执行后台任务将被永久清除，无法撤销。`}
          confirmText="确认回退"
          cancelText="取消"
          loading={isRewinding}
          onConfirm={handleConfirmRewind}
        />
      )}
    </article>
  );
}
