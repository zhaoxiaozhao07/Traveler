import { memo, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Image as ImageIcon,
  Loader2,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import { ApiError, apiFetchBlob } from '@/api/client';
import { getMediaUrl, listMedia } from '@/api/endpoints';
import type {
  AgentToolTraceEntry,
  MediaAssetWithUrl,
  MediaRefContentBlock,
  MediaStatus,
} from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { cn, safeJsonStringify } from '@/lib/utils';
import { useStreamStore, type StreamToolItem } from '@/stores/useStreamStore';

// 历史 pending 态媒体状态兜底校验去重表（避免同卡多图重复刷接口）
const checkedPendingMediaMap = new Map<string, number>();
const inFlightCardMediaChecks = new Map<string, Promise<MediaAssetWithUrl[]>>();
const PENDING_CHECK_COOLDOWN_MS = 10_000;

function fetchCardMediaListDeduped(cardId?: string): Promise<MediaAssetWithUrl[]> {
  const key = cardId || '__all__';
  const existing = inFlightCardMediaChecks.get(key);
  if (existing) {
    return existing;
  }
  const req = listMedia({
    card_id: cardId || undefined,
    limit: 200,
  }).finally(() => {
    if (inFlightCardMediaChecks.get(key) === req) {
      inFlightCardMediaChecks.delete(key);
    }
  });
  inFlightCardMediaChecks.set(key, req);
  return req;
}

// =============================================================================
// 工具与生图归一化数据模型
// =============================================================================

export interface NormalizedToolCallItem {
  key: string;
  cardId?: string;
  toolName: string;
  agent: 'main' | 'back';
  status: 'running' | 'done' | 'error';
  arguments?: Record<string, unknown>;
  resultPreview?: string;
  isImageTool: boolean;
  mediaId?: string | null;
  initialMediaStatus?: MediaStatus;
  mediaError?: string | null;
  promptSummary?: string | null;
}

export interface ToolCallCardProps {
  /** 实时流式工具项 */
  streamTool?: StreamToolItem;
  /** 历史落库工具轨迹条目 */
  traceEntry?: AgentToolTraceEntry;
  /** 独立的媒体引用块（如主动消息配图或独立 media_ref） */
  mediaRef?: MediaRefContentBlock;
  /** 已归一化的数据对象（用于 AssistantTurn 去重合并后传入） */
  item?: NormalizedToolCallItem;
  /** 可选附加的已知就绪状态（例如根据 media_backfill 推断） */
  resolvedMediaStatus?: MediaStatus;
  className?: string;
}

const BUILTIN_TOOL_LABELS: Record<string, string> = {
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  list_dir: '浏览目录',
  read_skill: '读取技能',
  run_skill_script: '执行技能脚本',
  search_world: '检索世界书',
};

/**
 * 从工具入参对象中提取可能的生图提示词摘要。
 */
export function extractPromptFromArgs(
  args?: Record<string, unknown>,
): string | null {
  if (!args) {
    return null;
  }
  const candidateKeys = [
    'prompt',
    'image_prompt',
    'description',
    'caption',
    'query',
    'text',
  ];
  for (const key of candidateKeys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function parseMediaStatus(raw?: string | null): MediaStatus | undefined {
  if (raw === 'ready' || raw === 'failed' || raw === 'pending') {
    return raw;
  }
  if (raw === 'queued') {
    return 'pending';
  }
  return undefined;
}

function normalizePropsToItem(
  props: ToolCallCardProps,
): NormalizedToolCallItem | null {
  if (props.item) {
    return props.item;
  }

  if (props.streamTool) {
    const t = props.streamTool;
    return {
      key: t.id,
      toolName: t.toolName,
      agent: t.agent,
      status: t.status,
      arguments: t.arguments,
      resultPreview: t.resultPreview,
      isImageTool: Boolean(t.isImageTool),
      mediaId: t.mediaId ?? null,
      initialMediaStatus:
        props.resolvedMediaStatus ?? parseMediaStatus(t.mediaStatus),
      promptSummary: extractPromptFromArgs(t.arguments),
    };
  }

  if (props.traceEntry) {
    const t = props.traceEntry;
    return {
      key: t.tool_call_id || `${t.agent}-${t.tool_name}`,
      toolName: t.tool_name,
      agent: t.agent,
      status: t.is_error ? 'error' : 'done',
      arguments: t.arguments,
      resultPreview: t.result_preview,
      isImageTool: Boolean(t.is_image_tool),
      mediaId: t.media_id ?? null,
      initialMediaStatus:
        props.resolvedMediaStatus ?? parseMediaStatus(t.media_status),
      promptSummary: extractPromptFromArgs(t.arguments),
    };
  }

  if (props.mediaRef) {
    return {
      key: `media-ref-${props.mediaRef.media_id}`,
      toolName: '应景配图',
      agent: 'main',
      status: 'done',
      isImageTool: true,
      mediaId: props.mediaRef.media_id,
      initialMediaStatus:
        props.resolvedMediaStatus ?? props.mediaRef.status ?? 'pending',
    };
  }

  return null;
}

// =============================================================================
// 异步生图卡片（pending 16:10 骨架屏 -> ready 实图 / failed 轻提示）
// =============================================================================

interface AsyncImageCardProps {
  item: NormalizedToolCallItem;
  className?: string;
}

function AsyncImageCard({ item, className }: AsyncImageCardProps) {
  const mediaId = item.mediaId ?? '';
  const liveMedia = useStreamStore((s) =>
    mediaId ? s.mediaStatusMap[mediaId] : undefined,
  );
  const [detailsOpen, setDetailsOpen] = useState(false);

  const effectiveStatus: MediaStatus =
    liveMedia?.status ?? item.initialMediaStatus ?? 'pending';

  // 历史 pending 态媒体在挂载时兜底向服务端校验真实状态，消除刷新后永久卡骨架屏的问题
  useEffect(() => {
    if (effectiveStatus !== 'pending' || !mediaId) {
      return;
    }
    if (liveMedia && Date.now() - liveMedia.updatedAt < 5000) {
      return;
    }
    const lastChecked = checkedPendingMediaMap.get(mediaId) ?? 0;
    if (Date.now() - lastChecked < PENDING_CHECK_COOLDOWN_MS) {
      return;
    }
    checkedPendingMediaMap.set(mediaId, Date.now());

    let cancelled = false;

    void (async () => {
      try {
        const assets = await fetchCardMediaListDeduped(item.cardId);
        if (cancelled) {
          return;
        }
        const matched = assets.find((asset) => asset.id === mediaId);
        if (matched) {
          if (matched.status !== 'pending') {
            useStreamStore.getState().setMediaStatus(mediaId, {
              cardId: matched.card_id,
              turnId: matched.turn_id,
              status: matched.status,
              promptUsed: matched.prompt_used,
              mimeType: matched.mime_type,
              url: matched.url,
              error:
                matched.status === 'failed'
                  ? item.mediaError || '配图生成失败，请稍后重试'
                  : undefined,
            });
          }
          return;
        }

        // 若该媒体不在最近一页列表中，直接探测媒体下载接口确认终态
        try {
          await apiFetchBlob(getMediaUrl(mediaId), { skipAuthRedirect: true });
          if (!cancelled) {
            useStreamStore.getState().setMediaStatus(mediaId, {
              cardId: item.cardId ?? null,
              turnId: null,
              status: 'ready',
              url: getMediaUrl(mediaId),
            });
          }
        } catch (err) {
          if (cancelled || !(err instanceof ApiError)) {
            return;
          }
          if (
            err.status === 404 ||
            (err.status === 409 && /failed/i.test(err.message))
          ) {
            useStreamStore.getState().setMediaStatus(mediaId, {
              cardId: item.cardId ?? null,
              turnId: null,
              status: 'failed',
              error:
                err.status === 404
                  ? '配图资源不存在或已被清理'
                  : err.message,
            });
          }
        }
      } catch {
        // 网络抖动时清除冷却标记，允许后续再次校验
        checkedPendingMediaMap.delete(mediaId);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [effectiveStatus, item.cardId, item.mediaError, liveMedia, mediaId]);

  const promptText =
    liveMedia?.promptUsed?.trim() ||
    item.promptSummary?.trim() ||
    extractPromptFromArgs(item.arguments) ||
    null;

  const hasToolDetails = Boolean(
    (item.arguments && Object.keys(item.arguments).length > 0) ||
      item.resultPreview,
  );

  if (effectiveStatus === 'pending') {
    return (
      <div
        className={cn(
          'mx-auto my-2.5 w-full max-w-[440px] overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)]',
          className,
        )}
      >
        <div className="relative flex aspect-[16/10] w-full flex-col items-center justify-center overflow-hidden bg-gradient-to-br from-[var(--bg-surface-subtle)] via-[var(--bg-card)] to-[var(--accent-soft)]/35 p-5 text-center">
          <div className="pointer-events-none absolute inset-0 animate-pulse bg-gradient-to-r from-transparent via-[var(--bg-surface)]/30 to-transparent" />

          <span className="absolute right-3 top-3 inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] backdrop-blur-xs">
            <Sparkles className="h-3 w-3 text-[var(--accent)] animate-breathe" />
            异步绘制中
          </span>

          <div className="relative z-10 flex flex-col items-center gap-2.5">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 text-[var(--accent)] shadow-xs">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-medium text-[var(--text-primary)] animate-breathe">
                应景配图绘制中…
              </p>
              {promptText && (
                <p className="line-clamp-2 max-w-[320px] text-xs leading-relaxed text-[var(--text-secondary)]">
                  {promptText}
                </p>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (effectiveStatus === 'failed') {
    const errorMessage =
      liveMedia?.error ||
      item.mediaError ||
      item.resultPreview ||
      '配图生成服务暂时不可用';
    return (
      <div
        className={cn(
          'mx-auto my-2.5 flex w-full max-w-[440px] items-start gap-2.5 rounded-2xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/45 px-3.5 py-3 text-xs',
          className,
        )}
      >
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--danger)]" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="font-medium text-[var(--text-primary)]">
            配图生成失败
          </div>
          <p className="break-words leading-relaxed text-[var(--text-secondary)]">
            {errorMessage}
          </p>
          {promptText && (
            <p className="line-clamp-2 text-[11px] text-[var(--text-secondary)]/80">
              提示词：{promptText}
            </p>
          )}
        </div>
      </div>
    );
  }

  // ready 态：平滑展示 AuthImage 实图并支持点击进入大图灯箱（整体水平居中）
  return (
    <div
      className={cn(
        'mx-auto my-2.5 w-full max-w-[460px] overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] transition-all',
        className,
      )}
    >
      <AuthImage
        mediaId={mediaId}
        alt={promptText || '角色生成的应景配图'}
        caption={promptText ?? undefined}
        zoomable
        className="mx-auto flex w-full items-center justify-center"
        imgClassName="mx-auto block max-h-[420px] w-full object-cover"
      />
      {(promptText || hasToolDetails) && (
        <div className="border-t border-[var(--border-subtle)]/80 bg-[var(--bg-surface-subtle)]/65 px-3 py-2">
          <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
            <span className="flex min-w-0 items-center gap-1.5">
              <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              <span className="truncate">
                {promptText || item.toolName || '应景配图'}
              </span>
            </span>
            {hasToolDetails && (
              <button
                type="button"
                onClick={() => setDetailsOpen((v) => !v)}
                className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span>参数</span>
                {detailsOpen ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
              </button>
            )}
          </div>
          {detailsOpen && hasToolDetails && (
            <div className="mt-2 space-y-2 border-t border-[var(--border-subtle)]/70 pt-2">
              {item.arguments && Object.keys(item.arguments).length > 0 && (
                <pre className="max-h-40 overflow-auto rounded-lg bg-[var(--bg-card)] p-2 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {safeJsonStringify(item.arguments, 2)}
                </pre>
              )}
              {item.resultPreview && (
                <pre className="max-h-32 overflow-auto rounded-lg bg-[var(--bg-card)] p-2 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {item.resultPreview}
                </pre>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// =============================================================================
// 普通 Skill / MCP 工具执行状态卡
// =============================================================================

/**
 * Skill / MCP 工具执行状态卡与异步生图占位卡：
 * - 兼容实时流式 StreamToolItem、历史持久化 AgentToolTraceEntry 与 MediaRefContentBlock；
 * - 生图任务实时订阅 useStreamStore.mediaStatusMap 自动完成 pending -> ready / failed 切换。
 */
export const ToolCallCard = memo(function ToolCallCard(props: ToolCallCardProps) {
  const [expanded, setExpanded] = useState(false);

  const item = useMemo(() => normalizePropsToItem(props), [
    props.item,
    props.streamTool,
    props.traceEntry,
    props.mediaRef,
    props.resolvedMediaStatus,
  ]);

  if (!item) {
    return null;
  }

  // 当确认为生图任务且拥有 mediaId 时，渲染异步生图占位 / 实图卡
  if (item.isImageTool && item.mediaId) {
    return <AsyncImageCard item={item} className={props.className} />;
  }

  const friendlyLabel = BUILTIN_TOOL_LABELS[item.toolName];
  const isDirector = item.agent === 'back';
  const hasArguments = Boolean(
    item.arguments && Object.keys(item.arguments).length > 0,
  );
  const hasResult = Boolean(item.resultPreview && item.resultPreview.trim());
  const canExpand = hasArguments || hasResult;

  const statusMeta = {
    running: {
      icon: Loader2,
      iconClass: 'animate-spin text-[var(--accent)]',
      label: '执行中',
    },
    done: {
      icon: CheckCircle2,
      iconClass: 'text-[var(--success)]',
      label: '已完成',
    },
    error: {
      icon: XCircle,
      iconClass: 'text-[var(--danger)]',
      label: '执行失败',
    },
  }[item.status];

  const StatusIcon = statusMeta.icon;

  return (
    <div
      className={cn(
        'my-1.5 overflow-hidden rounded-xl border bg-[var(--bg-card)] transition-colors',
        item.status === 'error'
          ? 'border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))]'
          : isDirector
            ? 'border-[color-mix(in_srgb,var(--director-warn)_35%,var(--border-subtle))]'
            : 'border-[var(--border-subtle)]',
        props.className,
      )}
    >
      <button
        type="button"
        onClick={() => {
          if (canExpand) {
            setExpanded((prev) => !prev);
          }
        }}
        disabled={!canExpand}
        aria-expanded={canExpand ? expanded : undefined}
        className={cn(
          'flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs',
          canExpand && 'cursor-pointer transition-colors hover:bg-[var(--bg-hover)]/55',
          !canExpand && 'cursor-default',
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <StatusIcon className={cn('h-3.5 w-3.5 shrink-0', statusMeta.iconClass)} />
          <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]/80" />
          <span className="truncate font-mono text-[12px] font-medium text-[var(--text-primary)]">
            {item.toolName}
          </span>
          {friendlyLabel && (
            <span className="hidden shrink-0 text-[11px] text-[var(--text-secondary)] sm:inline">
              {friendlyLabel}
            </span>
          )}
          <span
            className={cn(
              'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
              isDirector
                ? 'bg-[var(--director-warn-bg)] text-[var(--director-warn)]'
                : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
            )}
          >
            {isDirector ? '导演' : '演员'}
          </span>
        </span>

        <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
          <span>{statusMeta.label}</span>
          {canExpand &&
            (expanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            ))}
        </span>
      </button>

      {expanded && canExpand && (
        <div className="space-y-2.5 border-t border-[var(--border-subtle)]/80 bg-[var(--bg-surface-subtle)]/45 px-3 py-2.5 text-xs">
          {hasArguments && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">
                调用入参
              </div>
              <pre className="max-h-52 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                {safeJsonStringify(item.arguments, 2)}
              </pre>
            </div>
          )}

          {hasResult && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">
                返回值摘要
              </div>
              <pre
                className={cn(
                  'max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-lg border p-2.5 font-mono text-[11px] leading-relaxed',
                  item.status === 'error'
                    ? 'border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/40 text-[var(--danger)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-secondary)]',
                )}
              >
                {item.resultPreview}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
