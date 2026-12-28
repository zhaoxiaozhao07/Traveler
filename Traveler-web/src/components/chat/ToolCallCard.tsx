import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  RotateCw,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import { ApiError, apiFetchBlob } from '@/api/client';
import {
  getMediaUrl,
  listMedia,
  queryKeys,
  regenerateTurnMedia,
} from '@/api/endpoints';
import type {
  AgentToolTraceEntry,
  MediaAssetWithUrl,
  MediaRefContentBlock,
  MediaStatus,
  MediaVariantItem,
} from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { toast } from '@/components/common/Toast';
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

export interface NormalizedMediaVariant {
  mediaId: string;
  initialStatus?: MediaStatus;
  mediaError?: string | null;
}

export interface NormalizedToolCallItem {
  key: string;
  cardId?: string;
  turnId?: string | null;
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
  variants?: NormalizedMediaVariant[];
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

interface ResolvedMediaVariant {
  mediaId: string;
  status: MediaStatus;
  error: string | null;
  promptUsed: string | null;
}

function AsyncImageCard({ item, className }: AsyncImageCardProps) {
  const queryClient = useQueryClient();
  const mediaStatusMap = useStreamStore((s) => s.mediaStatusMap);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [optimisticVariants, setOptimisticVariants] = useState<
    MediaVariantItem[] | null
  >(null);
  const [selectedMediaId, setSelectedMediaId] = useState<string | null>(null);
  const [dismissedFailedId, setDismissedFailedId] = useState<string | null>(
    null,
  );

  // 合并持久化版本列表、本地触发重绘返回的版本列表与全局实时 mediaStatusMap
  const resolvedVariants = useMemo<ResolvedMediaVariant[]>(() => {
    const baseList: NormalizedMediaVariant[] =
      item.variants && item.variants.length > 0
        ? item.variants
        : item.mediaId
          ? [
              {
                mediaId: item.mediaId,
                initialStatus: item.initialMediaStatus ?? 'pending',
                mediaError: item.mediaError ?? null,
              },
            ]
          : [];

    const orderedIds: string[] = [];
    const fallbackStatusMap = new Map<string, MediaStatus>();
    const fallbackErrorMap = new Map<string, string | null>();

    const appendCandidate = (
      mid: string,
      status?: MediaStatus,
      err?: string | null,
    ) => {
      const cleaned = mid.trim();
      if (!cleaned) {
        return;
      }
      if (!orderedIds.includes(cleaned)) {
        orderedIds.push(cleaned);
      }
      if (status) {
        fallbackStatusMap.set(cleaned, status);
      }
      if (err !== undefined && err !== null) {
        fallbackErrorMap.set(cleaned, err);
      }
    };

    if (optimisticVariants && optimisticVariants.length > 0) {
      // 当服务端 turns 缓存已经同步到乐观列表中的最新项时，直接以服务端顺序为主，避免覆盖新状态
      const serverIds = new Set(baseList.map((v) => v.mediaId));
      const latestOptId =
        optimisticVariants[optimisticVariants.length - 1]?.media_id;
      if (latestOptId && serverIds.has(latestOptId)) {
        for (const v of baseList) {
          appendCandidate(v.mediaId, v.initialStatus, v.mediaError);
        }
      } else {
        for (const v of optimisticVariants) {
          appendCandidate(v.media_id, v.status ?? 'pending', null);
        }
      }
    } else {
      for (const v of baseList) {
        appendCandidate(v.mediaId, v.initialStatus, v.mediaError);
      }
    }

    return orderedIds.map((mid) => {
      const live = mediaStatusMap[mid];
      const status: MediaStatus =
        live?.status ?? fallbackStatusMap.get(mid) ?? 'pending';
      const error =
        live?.error ??
        fallbackErrorMap.get(mid) ??
        (status === 'failed' ? item.mediaError ?? null : null);
      const promptUsed = live?.promptUsed?.trim() || null;
      return { mediaId: mid, status, error, promptUsed };
    });
  }, [
    item.initialMediaStatus,
    item.mediaError,
    item.mediaId,
    item.variants,
    mediaStatusMap,
    optimisticVariants,
  ]);

  const readyVariants = useMemo(
    () => resolvedVariants.filter((v) => v.status === 'ready'),
    [resolvedVariants],
  );
  const pendingVariant = useMemo(
    () => resolvedVariants.find((v) => v.status === 'pending') ?? null,
    [resolvedVariants],
  );
  const latestFailedVariant = useMemo(() => {
    const last = resolvedVariants[resolvedVariants.length - 1];
    return last && last.status === 'failed' ? last : null;
  }, [resolvedVariants]);

  // 新版本完成落盘加入 readyVariants 时自动平滑切换至最新生成图
  const lastReadyTailRef = useRef<string | null>(
    readyVariants[readyVariants.length - 1]?.mediaId ?? null,
  );
  useEffect(() => {
    const tailId = readyVariants[readyVariants.length - 1]?.mediaId ?? null;
    if (tailId && tailId !== lastReadyTailRef.current) {
      setSelectedMediaId(tailId);
    }
    lastReadyTailRef.current = tailId;
  }, [readyVariants]);

  // 历史 pending 态媒体在挂载时兜底向服务端校验真实状态，消除刷新后永久卡骨架屏的问题
  const pendingMediaId = pendingVariant?.mediaId ?? '';
  useEffect(() => {
    if (!pendingMediaId) {
      return;
    }
    const liveMedia = useStreamStore.getState().mediaStatusMap[pendingMediaId];
    if (liveMedia && Date.now() - liveMedia.updatedAt < 5000) {
      return;
    }
    const lastChecked = checkedPendingMediaMap.get(pendingMediaId) ?? 0;
    if (Date.now() - lastChecked < PENDING_CHECK_COOLDOWN_MS) {
      return;
    }
    checkedPendingMediaMap.set(pendingMediaId, Date.now());

    let cancelled = false;

    void (async () => {
      try {
        const assets = await fetchCardMediaListDeduped(item.cardId);
        if (cancelled) {
          return;
        }
        const matched = assets.find((asset) => asset.id === pendingMediaId);
        if (matched) {
          if (matched.status !== 'pending') {
            useStreamStore.getState().setMediaStatus(pendingMediaId, {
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
          await apiFetchBlob(getMediaUrl(pendingMediaId), {
            skipAuthRedirect: true,
          });
          if (!cancelled) {
            useStreamStore.getState().setMediaStatus(pendingMediaId, {
              cardId: item.cardId ?? null,
              turnId: item.turnId ?? null,
              status: 'ready',
              url: getMediaUrl(pendingMediaId),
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
            useStreamStore.getState().setMediaStatus(pendingMediaId, {
              cardId: item.cardId ?? null,
              turnId: item.turnId ?? null,
              status: 'failed',
              error:
                err.status === 404
                  ? '配图资源不存在或已被清理'
                  : err.message,
            });
          }
        }
      } catch {
        checkedPendingMediaMap.delete(pendingMediaId);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [item.cardId, item.mediaError, item.turnId, pendingMediaId]);

  const promptText =
    resolvedVariants.find((v) => v.promptUsed)?.promptUsed ||
    item.promptSummary?.trim() ||
    extractPromptFromArgs(item.arguments) ||
    null;

  const hasToolDetails = Boolean(
    (item.arguments && Object.keys(item.arguments).length > 0) ||
      item.resultPreview,
  );

  const anchorMediaId =
    readyVariants[readyVariants.length - 1]?.mediaId ??
    resolvedVariants[resolvedVariants.length - 1]?.mediaId ??
    item.mediaId ??
    '';

  const canRegenerate = Boolean(
    item.cardId && item.turnId && anchorMediaId,
  );

  const handleRegenerate = useCallback(async () => {
    if (!item.cardId || !item.turnId || !anchorMediaId) {
      return;
    }
    if (regenerating || pendingVariant) {
      return;
    }
    setRegenerating(true);
    setDismissedFailedId(null);
    try {
      const res = await regenerateTurnMedia(
        item.cardId,
        item.turnId,
        anchorMediaId,
      );
      useStreamStore.getState().setMediaStatus(res.media_id, {
        cardId: item.cardId,
        turnId: item.turnId,
        status: 'pending',
        promptUsed: promptText,
      });
      setOptimisticVariants(res.variants);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.turns(item.cardId),
      });
      void queryClient.invalidateQueries({ queryKey: ['media'] });
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : '重新生成配图失败，请稍后重试',
      );
    } finally {
      setRegenerating(false);
    }
  }, [
    anchorMediaId,
    item.cardId,
    item.turnId,
    pendingVariant,
    promptText,
    queryClient,
    regenerating,
  ]);

  // 形态 1：尚无任何成功图，且正在绘制中 -> 16:10 呼吸微光骨架屏
  if (readyVariants.length === 0 && pendingVariant) {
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

  // 形态 2：尚无任何成功图，且生成失败 -> 清晰错误提示 + 一键重试按钮
  if (readyVariants.length === 0) {
    const errorMessage =
      latestFailedVariant?.error ||
      item.mediaError ||
      item.resultPreview ||
      '配图生成服务暂时不可用';
    return (
      <div
        className={cn(
          'mx-auto my-2.5 flex w-full max-w-[440px] items-start justify-between gap-2.5 rounded-2xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/45 px-3.5 py-3 text-xs',
          className,
        )}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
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
        {canRegenerate && (
          <button
            type="button"
            disabled={regenerating}
            onClick={() => void handleRegenerate()}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--danger)] shadow-2xs ring-1 ring-[var(--danger)]/30 transition-colors hover:bg-[var(--danger-bg)] disabled:opacity-50"
          >
            <RotateCw
              className={cn('h-3 w-3', regenerating && 'animate-spin')}
            />
            <span>{regenerating ? '提交中' : '重试'}</span>
          </button>
        )}
      </div>
    );
  }

  // 形态 3：已有 >= 1 张就绪实图 -> 支持左右切换保留的历史版本，后台绘制新图时不遮挡旧图
  const resolvedIndex = selectedMediaId
    ? readyVariants.findIndex((v) => v.mediaId === selectedMediaId)
    : -1;
  const activeIndex =
    resolvedIndex >= 0 ? resolvedIndex : readyVariants.length - 1;
  const activeVariant = readyVariants[activeIndex];
  const hasMultipleReady = readyVariants.length > 1;
  const showAppendFailedBar = Boolean(
    latestFailedVariant &&
      !pendingVariant &&
      dismissedFailedId !== latestFailedVariant.mediaId,
  );

  const goPrev = () => {
    if (activeIndex > 0) {
      setSelectedMediaId(readyVariants[activeIndex - 1].mediaId);
    }
  };
  const goNext = () => {
    if (activeIndex < readyVariants.length - 1) {
      setSelectedMediaId(readyVariants[activeIndex + 1].mediaId);
    }
  };

  return (
    <div
      className={cn(
        'group mx-auto my-2.5 w-full max-w-[480px] overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] transition-all',
        className,
      )}
    >
      {/* 图片舞台区：按原图真实比例完整展示（零裁切），支持多版本切换与后台新图绘制微标 */}
      <div className="relative w-full bg-[var(--bg-surface-subtle)]/35">
        <AuthImage
          key={activeVariant.mediaId}
          mediaId={activeVariant.mediaId}
          alt={promptText || '角色生成的应景配图'}
          caption={promptText ?? undefined}
          zoomable
          preserveAspect
          className="mx-auto flex w-full items-center justify-center"
          imgClassName="mx-auto max-h-[620px] w-full object-contain"
        />

        {hasMultipleReady && (
          <span className="pointer-events-none absolute left-2.5 top-2.5 z-10 rounded-full bg-black/50 px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-white/95 backdrop-blur-md">
            {activeIndex + 1} / {readyVariants.length}
          </span>
        )}

        {pendingVariant && (
          <span className="pointer-events-none absolute right-2.5 top-2.5 z-10 inline-flex items-center gap-1.5 rounded-full bg-black/58 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-md shadow-xs">
            <Loader2 className="h-3 w-3 animate-spin" />
            <span>新图绘制中…</span>
          </span>
        )}

        {hasMultipleReady && (
          <>
            <button
              type="button"
              aria-label="上一张生成图"
              disabled={activeIndex <= 0}
              onClick={(e) => {
                e.stopPropagation();
                goPrev();
              }}
              className="absolute left-2.5 top-1/2 z-10 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-md transition-all hover:bg-black/68 disabled:pointer-events-none disabled:opacity-20 sm:opacity-75 sm:group-hover:opacity-100"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label="下一张生成图"
              disabled={activeIndex >= readyVariants.length - 1}
              onClick={(e) => {
                e.stopPropagation();
                goNext();
              }}
              className="absolute right-2.5 top-1/2 z-10 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-md transition-all hover:bg-black/68 disabled:pointer-events-none disabled:opacity-20 sm:opacity-75 sm:group-hover:opacity-100"
            >
              <ChevronRight className="h-4 w-4" />
            </button>

            <div className="pointer-events-auto absolute bottom-2.5 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-black/35 px-2 py-1 backdrop-blur-md">
              {readyVariants.map((v, idx) => {
                const isCurrent = idx === activeIndex;
                return (
                  <button
                    key={v.mediaId}
                    type="button"
                    aria-label={`切换到第 ${idx + 1} 张配图`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedMediaId(v.mediaId);
                    }}
                    className={cn(
                      'h-1.5 rounded-full transition-all',
                      isCurrent
                        ? 'w-4 bg-white'
                        : 'w-1.5 bg-white/55 hover:bg-white/85',
                    )}
                  />
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* 追加版本失败时的温和单行提醒（保留上方历史好图不被遮挡） */}
      {showAppendFailedBar && latestFailedVariant && (
        <div className="flex items-center justify-between gap-2 border-t border-[color-mix(in_srgb,var(--danger)_25%,var(--border-subtle))] bg-[var(--danger-bg)]/35 px-3 py-1.5 text-[11px]">
          <span className="flex min-w-0 items-center gap-1.5 text-[var(--danger)]">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              新图生成失败：{latestFailedVariant.error || '请稍后重试'}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {canRegenerate && (
              <button
                type="button"
                disabled={regenerating}
                onClick={() => void handleRegenerate()}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface)] px-2 py-0.5 font-medium text-[var(--danger)] ring-1 ring-[var(--danger)]/30 hover:bg-[var(--danger-bg)] disabled:opacity-50"
              >
                <RotateCw
                  className={cn('h-2.5 w-2.5', regenerating && 'animate-spin')}
                />
                <span>重试</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setDismissedFailedId(latestFailedVariant.mediaId)}
              className="rounded-md px-1 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              忽略
            </button>
          </div>
        </div>
      )}

      {/* 底部提示词与操作栏 */}
      {(promptText || hasToolDetails || canRegenerate) && (
        <div className="border-t border-[var(--border-subtle)]/80 bg-[var(--bg-surface-subtle)]/65 px-3 py-2">
          <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
            <span className="flex min-w-0 items-center gap-1.5">
              <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              <span className="truncate">
                {promptText || item.toolName || '应景配图'}
              </span>
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {canRegenerate && (
                <button
                  type="button"
                  disabled={regenerating || Boolean(pendingVariant)}
                  onClick={() => void handleRegenerate()}
                  title="使用同一提示词再生成一张并保留当前图片"
                  className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <RefreshCw
                    className={cn(
                      'h-3 w-3',
                      (regenerating || Boolean(pendingVariant)) &&
                        'animate-spin text-[var(--accent)]',
                    )}
                  />
                  <span>
                    {pendingVariant || regenerating ? '绘制中' : '再画一张'}
                  </span>
                </button>
              )}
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
