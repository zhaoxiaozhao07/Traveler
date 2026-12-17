import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  Clock,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Sparkles,
  Upload,
} from 'lucide-react';
import { listMedia, queryKeys } from '@/api/endpoints';
import type {
  CardRecord,
  MediaAssetWithUrl,
  MediaStatus,
} from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { cn, formatTimestamp } from '@/lib/utils';
import { useStreamStore } from '@/stores/useStreamStore';
import { useUIStore } from '@/stores/useUIStore';

export interface MediaGalleryViewProps {
  cards: CardRecord[];
}

type MediaFilterKind = 'all' | 'ai' | 'upload' | 'pending';

const FILTER_OPTIONS: ReadonlyArray<{
  id: MediaFilterKind;
  label: string;
}> = [
  { id: 'all', label: '全部' },
  { id: 'ai', label: 'AI 生成' },
  { id: 'upload', label: '用户上传' },
  { id: 'pending', label: '待生成中' },
];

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
 * - 支持按角色卡与来源/状态筛选，点击任意已就绪图片进入全局大图灯箱预览。
 */
export function MediaGalleryView({ cards }: MediaGalleryViewProps) {
  const [selectedCardId, setSelectedCardId] = useState<string>('');
  const [filterKind, setFilterKind] = useState<MediaFilterKind>('all');

  const mediaStatusMap = useStreamStore((s) => s.mediaStatusMap);
  const openLightbox = useUIStore((s) => s.openLightbox);

  const queryParams = useMemo(
    () => ({
      card_id: selectedCardId || undefined,
      status: filterKind === 'pending' ? ('pending' as MediaStatus) : undefined,
      limit: 200,
    }),
    [selectedCardId, filterKind],
  );

  const {
    data: assets = [],
    isLoading,
    isFetching,
    error,
    refetch,
  } = useQuery({
    queryKey: queryKeys.media(queryParams),
    queryFn: () => listMedia(queryParams),
    staleTime: 15_000,
  });

  const cardNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of cards) {
      map.set(c.id, c.name);
    }
    return map;
  }, [cards]);

  // 合并 WebSocket 实时媒体状态并执行来源筛选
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
              共 {displayedAssets.length} 项媒体
            </span>
            <button
              type="button"
              onClick={() => void refetch()}
              disabled={isFetching}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')}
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
                          onClick={() =>
                            openLightbox({
                              src: item.url,
                              alt: `${cardName} · ${typeLabel}`,
                              caption: item.prompt_used ?? undefined,
                              mediaId: item.id,
                              filename: `${cardName}-${item.id.slice(0, 8)}.png`,
                            })
                          }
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
                        <span
                          className="truncate rounded-md bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)]"
                          title={cardName}
                        >
                          {cardName}
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--text-secondary)]">
                          <Clock className="h-3 w-3" />
                          {formatTimestamp(item.created_at, 'datetime')}
                        </span>
                      </div>

                      {item.prompt_used ? (
                        <p
                          title={item.prompt_used}
                          className="line-clamp-2 text-[11px] leading-relaxed text-[var(--text-secondary)]"
                        >
                          {item.prompt_used}
                        </p>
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
        </div>
      </div>
    </div>
  );
}
