import { useMemo, useState } from 'react';
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import {
  AlertCircle,
  Check,
  Clock,
  Copy,
  Image as ImageIcon,
  Loader2,
  MessageSquare,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { deleteMediaAsset, listMediaPage, queryKeys } from '@/api/endpoints';
import type {
  CardRecord,
  MediaAssetWithUrl,
  MediaSourceFilter,
  MediaStatus,
} from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { copyToClipboard } from '@/lib/clipboard';
import { cn, formatTimestamp } from '@/lib/utils';
import { useStreamStore } from '@/stores/useStreamStore';
import { useUIStore, type LightboxImage } from '@/stores/useUIStore';

export interface MediaGalleryViewProps {
  cards: CardRecord[];
}

type MediaFilterKind = 'all' | 'ai' | 'upload' | 'pending';

/** 单页加载的媒体资产条数（突破原 200 条硬上限，按页增量拉取） */
const MEDIA_PAGE_SIZE = 48;

const FILTER_OPTIONS: ReadonlyArray<{
  id: MediaFilterKind;
  label: string;
}> = [
  { id: 'all', label: '全部' },
  { id: 'ai', label: 'AI 生成' },
  { id: 'upload', label: '用户上传' },
  { id: 'pending', label: '待生成中' },
];

/** 常见图片 MIME 类型到标准文件扩展名的映射表 */
const MIME_TYPE_EXT_MAP: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
};

/**
 * 按媒体资产的 mime_type 推导下载文件扩展名，未知类型时尝试回退路径后缀或默认 .png。
 */
function resolveDownloadExtension(
  mimeType?: string | null,
  relPath?: string | null,
): string {
  const normalizedMime = (mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (normalizedMime && MIME_TYPE_EXT_MAP[normalizedMime]) {
    return MIME_TYPE_EXT_MAP[normalizedMime];
  }
  const pathMatch = /\.([a-zA-Z0-9]{2,5})$/.exec((relPath ?? '').trim());
  if (pathMatch) {
    const ext = `.${pathMatch[1].toLowerCase()}`;
    if (ext === '.jpeg') {
      return '.jpg';
    }
    return ext;
  }
  return '.png';
}

/**
 * 判断媒体资产来源：有 prompt_used 或处于 pending/failed 态视为 AI 生成，其余视为用户上传。
 */
function isAiGeneratedAsset(
  asset: MediaAssetWithUrl,
  resolvedStatus: MediaStatus,
): boolean {
  return Boolean(asset.prompt_used?.trim()) || resolvedStatus !== 'ready';
}

/**
 * 媒体库视图：
 * - 集中展示全部角色卡的 AI 配图与用户上传图片；
 * - 对接后端分页接口支持按角色卡、来源与状态筛选以及增量加载更多；
 * - 点击任意已就绪图片进入全局大图灯箱预览并按真实 MIME 类型命名下载。
 */
export function MediaGalleryView({ cards }: MediaGalleryViewProps) {
  const queryClient = useQueryClient();
  const [selectedCardId, setSelectedCardId] = useState<string>('');
  const [filterKind, setFilterKind] = useState<MediaFilterKind>('all');
  const [copiedMediaId, setCopiedMediaId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MediaAssetWithUrl | null>(null);

  const deleteMediaMutation = useMutation({
    mutationFn: (mediaId: string) => deleteMediaAsset(mediaId),
    onSuccess: () => {
      setDeleteTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['media'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success('已删除该媒体文件');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除媒体失败');
    },
  });

  const mediaStatusMap = useStreamStore((s) => s.mediaStatusMap);
  const openLightbox = useUIStore((s) => s.openLightbox);
  const selectCard = useUIStore((s) => s.selectCard);

  const queryParams = useMemo(() => {
    const source: MediaSourceFilter | undefined =
      filterKind === 'ai'
        ? 'generated'
        : filterKind === 'upload'
          ? 'uploaded'
          : undefined;
    const status: MediaStatus | undefined =
      filterKind === 'pending'
        ? 'pending'
        : filterKind === 'upload'
          ? 'ready'
          : undefined;
    return {
      card_id: selectedCardId || undefined,
      status,
      source,
      limit: MEDIA_PAGE_SIZE,
    };
  }, [selectedCardId, filterKind]);

  const {
    data,
    isLoading,
    isFetching,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
    error,
    refetch,
  } = useInfiniteQuery({
    queryKey: queryKeys.media(queryParams),
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      listMediaPage({
        ...queryParams,
        offset: pageParam,
      }),
    getNextPageParam: (lastPage, allPages) => {
      const loadedCount = allPages.reduce(
        (sum, page) => sum + page.items.length,
        0,
      );
      if (lastPage.items.length === 0) {
        return undefined;
      }
      if (typeof lastPage.has_more === 'boolean') {
        return lastPage.has_more ? loadedCount : undefined;
      }
      if (typeof lastPage.total === 'number') {
        return loadedCount < lastPage.total ? loadedCount : undefined;
      }
      return lastPage.items.length >= MEDIA_PAGE_SIZE ? loadedCount : undefined;
    },
    staleTime: 15_000,
  });

  // 展平多页结果并按 ID 去重，防止翻页期间新增媒体导致偏移重复
  const assets = useMemo(() => {
    const seen = new Set<string>();
    const merged: MediaAssetWithUrl[] = [];
    for (const page of data?.pages ?? []) {
      for (const item of page.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
    }
    return merged;
  }, [data]);

  // 后端返回的总数（兼容旧版不返回 total 的接口）
  const totalCount = useMemo(() => {
    const pages = data?.pages ?? [];
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      const total = pages[i]?.total;
      if (typeof total === 'number') {
        return total;
      }
    }
    return undefined;
  }, [data]);

  const cardNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of cards) {
      map.set(c.id, c.name);
    }
    return map;
  }, [cards]);

  // 合并 WebSocket 实时媒体状态并执行兜底来源筛选（兼容旧版未支持 source 参数的后端）
  const displayedAssets = useMemo(() => {
    return assets
      .map((item) => {
        const realtime = mediaStatusMap[item.id];
        const status: MediaStatus = realtime?.status ?? item.status;
        const promptUsed = realtime?.promptUsed ?? item.prompt_used;
        return {
          ...item,
          status,
          prompt_used: promptUsed,
          isAi: isAiGeneratedAsset(
            { ...item, prompt_used: promptUsed },
            status,
          ),
        };
      })
      .filter((item) => {
        if (filterKind === 'all') {
          return true;
        }
        if (filterKind === 'pending') {
          return item.status === 'pending';
        }
        if (filterKind === 'ai') {
          return item.isAi;
        }
        return !item.isAi && item.status === 'ready';
      });
  }, [assets, mediaStatusMap, filterKind]);

  const readyLightboxBundle = useMemo(() => {
    const items: LightboxImage[] = [];
    const indexByMediaId = new Map<string, number>();
    for (const item of displayedAssets) {
      if (item.status !== 'ready') {
        continue;
      }
      const cardName = cardNameMap.get(item.card_id) ?? item.card_id;
      const typeLabel = item.isAi ? 'AI 生成' : '用户上传';
      indexByMediaId.set(item.id, items.length);
      items.push({
        src: item.url,
        alt: `${cardName} · ${typeLabel}`,
        caption: item.prompt_used ?? undefined,
        prompt: item.prompt_used ?? undefined,
        cardId: cardNameMap.has(item.card_id) ? item.card_id : undefined,
        mediaId: item.id,
        filename: `${cardName}-${item.id.slice(0, 8)}${resolveDownloadExtension(item.mime_type, item.rel_path)}`,
      });
    }
    return { items, indexByMediaId };
  }, [displayedAssets, cardNameMap]);

  const handleCopyPrompt = async (mediaId: string, prompt: string) => {
    const ok = await copyToClipboard(prompt);
    if (ok) {
      setCopiedMediaId(mediaId);
      toast.success('已复制生图提示词');
      window.setTimeout(() => {
        setCopiedMediaId((prev) => (prev === mediaId ? null : prev));
      }, 1800);
    } else {
      toast.error('复制失败，请检查剪贴板权限');
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* 顶部筛选控制栏 */}
      <div className="shrink-0 border-b border-[var(--border-subtle)]/80 bg-[var(--bg-canvas)] px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            {/* 角色卡筛选下拉 */}
            <select
              aria-label="按角色卡筛选媒体"
              value={selectedCardId}
              onChange={(e) => setSelectedCardId(e.target.value)}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            >
              <option value="">全部角色卡（{cards.length}）</option>
              {cards.map((card) => (
                <option key={card.id} value={card.id}>
                  {card.name}
                </option>
              ))}
            </select>

            {/* 来源/状态分段筛选 */}
            <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-0.5">
              {FILTER_OPTIONS.map((opt) => {
                const active = filterKind === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setFilterKind(opt.id)}
                    className={cn(
                      'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors',
                      active
                        ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <span className="text-xs text-[var(--text-secondary)]">
              {typeof totalCount === 'number'
                ? `已加载 ${displayedAssets.length} / 共 ${totalCount} 项媒体`
                : `已加载 ${displayedAssets.length} 项媒体`}
            </span>
            <button
              type="button"
              onClick={() => void refetch()}
              disabled={isFetching && !isFetchingNextPage}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <RefreshCw
                className={cn(
                  'h-3.5 w-3.5',
                  isFetching && !isFetchingNextPage && 'animate-spin',
                )}
              />
              刷新
            </button>
          </div>
        </div>
      </div>

      {/* 媒体网格滚动区 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
        <div className="mx-auto max-w-7xl">
          {error ? (
            <div className="rounded-2xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 p-5 text-sm text-[var(--danger)]">
              加载媒体资源失败：{error instanceof Error ? error.message : '未知错误'}
            </div>
          ) : isLoading ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {Array.from({ length: 8 }).map((_, idx) => (
                <div
                  key={idx}
                  className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)]"
                >
                  <div className="aspect-[4/3] w-full animate-pulse bg-[var(--bg-surface-subtle)]" />
                  <div className="space-y-2 p-3">
                    <div className="h-3.5 w-1/2 animate-pulse rounded bg-[var(--bg-surface-subtle)]" />
                    <div className="h-3 w-3/4 animate-pulse rounded bg-[var(--bg-surface-subtle)]" />
                  </div>
                </div>
              ))}
            </div>
          ) : displayedAssets.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/40 px-6 py-16 text-center">
              <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--bg-surface)] text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)]">
                <ImageIcon className="h-5 w-5" />
              </div>
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                暂无符合条件的媒体资源
              </div>
              <p className="mt-1 max-w-sm text-xs leading-relaxed text-[var(--text-secondary)]">
                在对话中上传图片或由角色主动生成配图后，所有媒体资产会自动汇集在此方便回看与下载。
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {displayedAssets.map((item) => {
                const cardName = cardNameMap.get(item.card_id) ?? item.card_id;
                const typeLabel =
                  item.status === 'pending'
                    ? '待生成中'
                    : item.status === 'failed'
                      ? '生成失败'
                      : item.isAi
                        ? 'AI 生成'
                        : '用户上传';

                return (
                  <article
                    key={item.id}
                    className="flex flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] transition-shadow hover:shadow-sm"
                  >
                    {/* 图片主体区 */}
                    <div className="relative aspect-[4/3] w-full overflow-hidden bg-[var(--bg-surface-subtle)]">
                      {item.status === 'pending' ? (
                        <div className="flex h-full w-full animate-pulse flex-col items-center justify-center gap-2 px-4 text-center text-xs text-[var(--text-secondary)]">
                          <Loader2 className="h-6 w-6 animate-spin text-[var(--accent)]" />
                          <span className="font-medium text-[var(--text-primary)]">
                            正在后台绘制配图…
                          </span>
                          <span className="text-[11px] opacity-80">
                            完成后自动刷新呈现
                          </span>
                        </div>
                      ) : item.status === 'failed' ? (
                        <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[var(--danger-bg)]/35 px-4 text-center text-xs text-[var(--danger)]">
                          <AlertCircle className="h-6 w-6 opacity-85" />
                          <span className="font-medium">生图任务失败</span>
                          <span className="text-[11px] opacity-80">
                            请检查 MCP 生图服务状态或日志
                          </span>
                        </div>
                      ) : (
                        <AuthImage
                          mediaId={item.id}
                          alt={`${cardName} · ${typeLabel}`}
                          caption={item.prompt_used ?? undefined}
                          className="h-full w-full"
                          imgClassName="h-full w-full object-cover transition-transform duration-300 group-hover/img:scale-[1.02]"
                          zoomable
                          onClick={() => {
                            const idx = readyLightboxBundle.indexByMediaId.get(item.id) ?? 0;
                            if (readyLightboxBundle.items.length > 0) {
                              openLightbox({
                                items: readyLightboxBundle.items,
                                initialIndex: idx,
                              });
                            }
                          }}
                        />
                      )}

                      {/* 类型左上角角标 */}
                      <span
                        className={cn(
                          'pointer-events-none absolute left-2.5 top-2.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium backdrop-blur-sm',
                          item.status === 'pending'
                            ? 'bg-[var(--accent-soft)]/90 text-[var(--accent)]'
                            : item.status === 'failed'
                              ? 'bg-[var(--danger-bg)]/95 text-[var(--danger)]'
                              : item.isAi
                                ? 'bg-black/60 text-white'
                                : 'bg-[var(--bg-surface)]/90 text-[var(--text-primary)]',
                        )}
                      >
                        {item.isAi ? (
                          <Sparkles className="h-2.5 w-2.5" />
                        ) : (
                          <Upload className="h-2.5 w-2.5" />
                        )}
                        {typeLabel}
                      </span>
                    </div>

                    {/* 底部元信息 */}
                    <div className="flex flex-1 flex-col justify-between gap-2 p-3">
                      <div className="flex items-center justify-between gap-2">
                        {cardNameMap.has(item.card_id) ? (
                          <button
                            type="button"
                            onClick={() => selectCard(item.card_id)}
                            title={`点击前往「${cardName}」对话`}
                            className="inline-flex max-w-[60%] items-center gap-1 truncate rounded-md bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
                          >
                            <MessageSquare className="h-2.5 w-2.5 shrink-0 text-[var(--accent)]" />
                            <span className="truncate">{cardName}</span>
                          </button>
                        ) : (
                          <span
                            className="truncate rounded-md bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)]"
                            title={cardName}
                          >
                            {cardName}
                          </span>
                        )}
                        <div className="flex shrink-0 items-center gap-1">
                          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)]">
                            <Clock className="h-3 w-3" />
                            {formatTimestamp(item.created_at, 'datetime')}
                          </span>
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(item)}
                            title="删除此媒体"
                            aria-label="删除此媒体"
                            className="rounded-md p-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--danger-bg)] hover:text-[var(--danger)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {item.prompt_used ? (
                        <div className="flex items-start justify-between gap-1.5">
                          <p
                            title={item.prompt_used}
                            className="line-clamp-2 flex-1 text-[11px] leading-relaxed text-[var(--text-secondary)]"
                          >
                            {item.prompt_used}
                          </p>
                          <button
                            type="button"
                            onClick={() => void handleCopyPrompt(item.id, item.prompt_used!)}
                            title="复制生图提示词"
                            aria-label="复制生图提示词"
                            className="mt-0.5 shrink-0 rounded-md p-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            {copiedMediaId === item.id ? (
                              <Check className="h-3 w-3 text-[var(--success)]" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                          </button>
                        </div>
                      ) : (
                        <p className="text-[11px] text-[var(--text-secondary)]/70">
                          {item.isAi ? '无附带提示词记录' : '对话上传图片附件'}
                        </p>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {/* 分页加载更多控制区 */}
          {!isLoading && !error && displayedAssets.length > 0 && (
            <div className="mt-6 flex flex-col items-center justify-center gap-2 pb-2">
              {hasNextPage ? (
                <button
                  type="button"
                  disabled={isFetchingNextPage}
                  onClick={() => void fetchNextPage()}
                  className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-55"
                >
                  {isFetchingNextPage && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                  )}
                  {isFetchingNextPage ? '正在加载更多媒体…' : '加载更多'}
                </button>
              ) : (
                <span className="text-[11px] text-[var(--text-secondary)]/75">
                  已展示全部媒体资产
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleteMediaMutation.isPending) {
            setDeleteTarget(null);
          }
        }}
        variant="danger"
        title="确认删除此媒体资产？"
        description="将永久删除该图片文件及其数据库记录；若该图片正被设为角色卡头像，头像将一并清除。"
        confirmText="确认删除"
        cancelText="取消"
        loading={deleteMediaMutation.isPending}
        onConfirm={() => {
          if (deleteTarget) {
            deleteMediaMutation.mutate(deleteTarget.id);
          }
        }}
      />
    </div>
  );
}
