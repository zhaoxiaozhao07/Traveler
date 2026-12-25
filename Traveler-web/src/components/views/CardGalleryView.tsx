import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import {
  BookOpen,
  Download,
  Eye,
  FileArchive,
  FileJson2,
  Image as ImageIcon,
  Loader2,
  Search,
  Tag,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import {
  deleteGalleryCard,
  downloadGalleryCardBlob,
  listGalleryCards,
  queryKeys,
  uploadGalleryCard,
} from '@/api/endpoints';
import type { CardRecord, STCardGalleryItem } from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { formatFileSize, formatTimestamp } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

export interface CardGalleryViewProps {
  cards: CardRecord[];
}

const ALLOWED_EXT_RE = /\.(png|json|charx)$/i;

/**
 * 酒馆原始角色卡画廊：
 * 展示所有通过构建师或直接上传归档的酒馆角色卡（PNG/JSON/.charx），
 * 支持封面预览、元信息详情查看、一键下载原始文件与删除管理。
 */
export function CardGalleryView({ cards }: CardGalleryViewProps) {
  const queryClient = useQueryClient();
  const selectCard = useUIStore((s) => s.selectCard);
  const openArchitect = useUIStore((s) => s.openArchitect);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [detailItem, setDetailItem] = useState<STCardGalleryItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<STCardGalleryItem | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [importingId, setImportingId] = useState<string | null>(null);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: queryKeys.galleryCards,
    queryFn: () => listGalleryCards({ limit: 200, offset: 0 }),
    staleTime: 15_000,
  });

  const items = data?.items ?? [];

  const cardNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of cards) {
      map.set(c.id, c.name);
    }
    return map;
  }, [cards]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return items;
    }
    return items.filter(
      (it) =>
        it.card_name.toLowerCase().includes(q) ||
        it.original_filename.toLowerCase().includes(q) ||
        it.creator.toLowerCase().includes(q) ||
        it.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [items, searchQuery]);

  const uploadMutation = useMutation({
    mutationFn: (file: File) => uploadGalleryCard(file),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.galleryCards });
      toast.success(`已将「${created.card_name}」归档至角色卡画廊`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '上传酒馆角色卡失败');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (itemId: string) => deleteGalleryCard(itemId),
    onSuccess: () => {
      setDeleteTarget(null);
      if (detailItem && deleteTarget && detailItem.id === deleteTarget.id) {
        setDetailItem(null);
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.galleryCards });
      toast.success('已从画廊删除该原卡归档');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除画廊原卡失败');
    },
  });

  const handleDownload = async (item: STCardGalleryItem) => {
    if (downloadingId) {
      return;
    }
    setDownloadingId(item.id);
    try {
      const blob = await downloadGalleryCardBlob(item.id);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = item.original_filename || `${item.card_name}.${item.source_format}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast.success(`开始下载「${anchor.download}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '下载原卡失败');
    } finally {
      setDownloadingId(null);
    }
  };

  const handleSendToArchitect = async (item: STCardGalleryItem) => {
    if (importingId) {
      return;
    }
    setImportingId(item.id);
    try {
      const blob = await downloadGalleryCardBlob(item.id);
      const filename =
        item.original_filename || `${item.card_name}.${item.source_format || 'png'}`;
      const mimeType = item.mime_type || blob.type || 'application/octet-stream';
      const file = new File([blob], filename, { type: mimeType });
      setDetailItem(null);
      openArchitect({ mode: 'import_st', importFile: file });
      toast.success(`已将「${item.card_name}」送入构建师导入`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '载入原卡至构建师失败');
    } finally {
      setImportingId(null);
    }
  };

  const handleFileChange = (file: File | undefined) => {
    if (!file) {
      return;
    }
    if (!ALLOWED_EXT_RE.test(file.name)) {
      toast.error('仅支持上传 .png、.json 或 .charx 酒馆角色卡文件');
      return;
    }
    uploadMutation.mutate(file);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* 顶栏操作区 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 sm:px-6">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
            <BookOpen className="h-4 w-4" />
          </div>
          <div>
            <h1 className="text-sm font-semibold text-[var(--text-primary)]">
              酒馆角色卡画廊 ({items.length})
            </h1>
            <p className="text-xs text-[var(--text-secondary)]">
              查看与下载所有上传过的原始酒馆角色卡（PNG / JSON / .charx）
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索卡名、作者或标签…"
              className="w-48 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] py-1.5 pl-8 pr-3 text-xs text-[var(--text-primary)] outline-none transition-colors focus:border-[var(--accent)] sm:w-56"
            />
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".png,.json,.charx,image/png,application/json"
            onChange={(e) => {
              handleFileChange(e.target.files?.[0]);
              e.target.value = '';
            }}
            className="hidden"
          />
          <button
            type="button"
            disabled={uploadMutation.isPending}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-[#131314]"
          >
            {uploadMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
            <span>上传酒馆原卡</span>
          </button>
        </div>
      </div>

      {/* 主画廊网格 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
        {isLoading ? (
          <div className="flex flex-col items-center justify-center gap-2.5 py-20 text-xs text-[var(--text-secondary)]">
            <Loader2 className="h-5 w-5 animate-spin text-[var(--accent)]" />
            <span>正在加载角色卡画廊…</span>
          </div>
        ) : isError ? (
          <div className="flex flex-col items-center justify-center gap-3 py-20 text-center">
            <p className="text-xs text-[var(--danger)]">
              {error instanceof Error ? error.message : '加载画廊失败'}
            </p>
            <button
              type="button"
              onClick={() => void refetch()}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              重试
            </button>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 px-6 py-16 text-center">
            <BookOpen className="mb-3 h-8 w-8 text-[var(--text-secondary)]/50" />
            <p className="text-sm font-medium text-[var(--text-primary)]">
              {items.length === 0 ? '画廊暂无已上传的酒馆角色卡' : '未找到匹配的角色卡'}
            </p>
            <p className="mt-1 max-w-md text-xs text-[var(--text-secondary)]">
              在构建师导入酒馆原卡时会自动归档到这里，也可以点击右上角「上传酒馆原卡」直接收藏原卡并随时下载。
            </p>
          </div>
        ) : (
          <div className="mx-auto grid max-w-6xl grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {filteredItems.map((item) => {
              const linkedName = item.card_id ? cardNameMap.get(item.card_id) : null;
              return (
                <article
                  key={item.id}
                  className="group flex flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-xs transition-all hover:border-[var(--accent)]/45"
                >
                  {/* 封面图区 */}
                  <div className="relative aspect-[3/4] w-full overflow-hidden bg-[var(--bg-surface-subtle)]">
                    {item.has_cover_image && item.cover_url ? (
                      <AuthImage
                        src={item.cover_url}
                        alt={item.card_name}
                        zoomable
                        caption={`${item.card_name}（${item.original_filename}）`}
                        className="h-full w-full"
                        imgClassName="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
                      />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-[var(--text-secondary)]">
                        {item.source_format === 'charx' ? (
                          <FileArchive className="h-10 w-10 opacity-50" />
                        ) : (
                          <FileJson2 className="h-10 w-10 opacity-50" />
                        )}
                        <span className="text-xs font-mono uppercase">
                          .{item.source_format}
                        </span>
                      </div>
                    )}

                    {/* 左上角格式徽标 */}
                    <span className="pointer-events-none absolute left-2.5 top-2.5 inline-flex items-center gap-1 rounded-full bg-black/65 px-2 py-0.5 text-[10px] font-semibold uppercase text-white backdrop-blur-xs">
                      {item.has_cover_image && <ImageIcon className="h-2.5 w-2.5" />}
                      {item.card_spec || item.source_format}
                    </span>

                    {/* 右上角已关联角色卡徽标 */}
                    {linkedName && item.card_id && (
                      <button
                        type="button"
                        onClick={() => selectCard(item.card_id!)}
                        title={`打开已建角色卡「${linkedName}」`}
                        className="absolute right-2.5 top-2.5 rounded-full bg-[var(--accent)]/90 px-2 py-0.5 text-[10px] font-medium text-white shadow-xs transition-opacity hover:opacity-90 dark:text-[#131314]"
                      >
                        已建卡 · 进入
                      </button>
                    )}
                  </div>

                  {/* 信息区 */}
                  <div className="flex flex-1 flex-col gap-2 p-3.5">
                    <div className="min-w-0">
                      <h2 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                        {item.card_name}
                      </h2>
                      <p className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                        {item.creator ? `作者：${item.creator}` : item.original_filename}
                        {item.character_version ? ` · v${item.character_version}` : ''}
                      </p>
                    </div>

                    <div className="flex flex-wrap gap-1.5 text-[10.5px] text-[var(--text-secondary)]">
                      <span className="rounded-md bg-[var(--bg-surface-subtle)] px-2 py-0.5">
                        开场白 {item.greetings_count}
                      </span>
                      <span className="rounded-md bg-[var(--bg-surface-subtle)] px-2 py-0.5">
                        世界书 {item.worldbook_count}
                      </span>
                      <span className="rounded-md bg-[var(--bg-surface-subtle)] px-2 py-0.5">
                        {formatFileSize(item.file_size)}
                      </span>
                    </div>

                    {item.tags.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {item.tags.slice(0, 4).map((t) => (
                          <span
                            key={t}
                            className="inline-flex items-center gap-0.5 rounded-full border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                          >
                            <Tag className="h-2.5 w-2.5 opacity-60" />
                            {t}
                          </span>
                        ))}
                        {item.tags.length > 4 && (
                          <span className="text-[10px] text-[var(--text-secondary)]">
                            +{item.tags.length - 4}
                          </span>
                        )}
                      </div>
                    )}

                    {/* 操作按钮 */}
                    <div className="mt-auto flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2.5">
                      <button
                        type="button"
                        disabled={importingId === item.id}
                        onClick={() => void handleSendToArchitect(item)}
                        title="直接送入角色卡构建师导入建卡"
                        className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl bg-[var(--accent)] px-2.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-[#131314]"
                      >
                        {importingId === item.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Wand2 className="h-3.5 w-3.5" />
                        )}
                        <span>导入建卡</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setDetailItem(item)}
                        title="查看原卡详情"
                        className="inline-flex items-center justify-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        <span>详情</span>
                      </button>
                      <button
                        type="button"
                        disabled={downloadingId === item.id}
                        onClick={() => void handleDownload(item)}
                        title="下载原始文件"
                        aria-label="下载原始文件"
                        className="rounded-xl border border-[var(--border-subtle)] p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
                        {downloadingId === item.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Download className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(item)}
                        title="删除画廊归档"
                        aria-label="删除画廊归档"
                        className="rounded-xl border border-[var(--border-subtle)] p-1.5 text-[var(--text-secondary)] transition-colors hover:border-[var(--danger)]/40 hover:bg-[var(--danger-bg)] hover:text-[var(--danger)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* 详情弹窗 */}
      <Dialog.Root
        open={Boolean(detailItem)}
        onOpenChange={(open) => {
          if (!open) {
            setDetailItem(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/50 backdrop-blur-[1px]" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-[71] flex max-h-[86vh] w-[min(92vw,760px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-xl">
            {detailItem && (
              <>
                <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
                  <div className="min-w-0">
                    <Dialog.Title className="truncate text-base font-semibold text-[var(--text-primary)]">
                      {detailItem.card_name}
                    </Dialog.Title>
                    <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">
                      原文件：{detailItem.original_filename} · {formatFileSize(detailItem.file_size)} · 上传于{' '}
                      {formatTimestamp(detailItem.created_at)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      disabled={importingId === detailItem.id}
                      onClick={() => void handleSendToArchitect(detailItem)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50 dark:text-[#131314]"
                    >
                      {importingId === detailItem.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Wand2 className="h-3.5 w-3.5" />
                      )}
                      <span>导入建卡</span>
                    </button>
                    <button
                      type="button"
                      disabled={downloadingId === detailItem.id}
                      onClick={() => void handleDownload(detailItem)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>下载原卡</span>
                    </button>
                    <Dialog.Close asChild>
                      <button
                        type="button"
                        aria-label="关闭详情"
                        className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </Dialog.Close>
                  </div>
                </div>

                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5 text-xs">
                  <div className="flex flex-col gap-4 sm:flex-row">
                    {detailItem.has_cover_image && detailItem.cover_url && (
                      <div className="w-full shrink-0 sm:w-44">
                        <AuthImage
                          src={detailItem.cover_url}
                          alt={detailItem.card_name}
                          zoomable
                          className="aspect-[3/4] w-full overflow-hidden rounded-xl border border-[var(--border-subtle)]"
                          imgClassName="h-full w-full object-cover"
                        />
                      </div>
                    )}
                    <div className="min-w-0 flex-1 space-y-2.5">
                      <div className="grid grid-cols-2 gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-3">
                        <div>
                          <span className="text-[var(--text-secondary)]">作者：</span>
                          <span className="font-medium text-[var(--text-primary)]">
                            {detailItem.creator || '未标注'}
                          </span>
                        </div>
                        <div>
                          <span className="text-[var(--text-secondary)]">版本/规格：</span>
                          <span className="font-mono text-[var(--text-primary)]">
                            {detailItem.character_version || '-'} / {detailItem.card_spec || detailItem.source_format}
                          </span>
                        </div>
                        <div>
                          <span className="text-[var(--text-secondary)]">开场白数：</span>
                          <span className="font-mono text-[var(--text-primary)]">
                            {detailItem.greetings_count}
                          </span>
                        </div>
                        <div>
                          <span className="text-[var(--text-secondary)]">世界书词条：</span>
                          <span className="font-mono text-[var(--text-primary)]">
                            {detailItem.worldbook_count}
                          </span>
                        </div>
                      </div>

                      {detailItem.scenario && (
                        <div className="space-y-1">
                          <div className="font-semibold text-[var(--text-primary)]">背景场景</div>
                          <p className="whitespace-pre-wrap leading-relaxed text-[var(--text-secondary)]">
                            {detailItem.scenario}
                          </p>
                        </div>
                      )}

                      {detailItem.tags.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {detailItem.tags.map((tag) => (
                            <span
                              key={tag}
                              className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-0.5 text-[11px] text-[var(--text-primary)]"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {detailItem.metadata?.greetings_preview &&
                    detailItem.metadata.greetings_preview.length > 0 && (
                      <div className="space-y-2">
                        <div className="font-semibold text-[var(--text-primary)]">
                          原卡开场白预览 ({detailItem.metadata.greetings_preview.length})
                        </div>
                        <div className="space-y-2">
                          {detailItem.metadata.greetings_preview.map((g) => (
                            <div
                              key={g.index}
                              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-3"
                            >
                              <div className="mb-1 font-medium text-[var(--text-primary)]">
                                #{g.index + 1} · {g.label}
                              </div>
                              <p className="line-clamp-4 whitespace-pre-wrap leading-relaxed text-[var(--text-secondary)]">
                                {g.preview}
                              </p>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                  {detailItem.metadata?.worldbook_titles &&
                    detailItem.metadata.worldbook_titles.length > 0 && (
                      <div className="space-y-2">
                        <div className="font-semibold text-[var(--text-primary)]">
                          世界书条目目录 ({detailItem.metadata.worldbook_titles.length})
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {detailItem.metadata.worldbook_titles.map((title, i) => (
                            <span
                              key={`${title}-${i}`}
                              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]"
                            >
                              {title}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 删除二次确认 */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
          }
        }}
        title="删除画廊原卡归档"
        description={`确认删除「${deleteTarget?.card_name ?? ''}」的原始酒馆文件归档吗？该操作不会删除已落盘运行的 Traveler 角色卡。`}
        confirmText="确认删除"
        variant="danger"
        loading={deleteMutation.isPending}
        onConfirm={() => {
          if (deleteTarget) {
            deleteMutation.mutate(deleteTarget.id);
          }
        }}
      />
    </div>
  );
}
