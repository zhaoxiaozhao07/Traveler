import { useEffect, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Loader2,
  MessageSquare,
  X,
} from 'lucide-react';
import { downloadAuthImage, useAuthImage } from '@/hooks/useAuthImage';
import { copyToClipboard } from '@/lib/clipboard';
import { toast } from '@/components/common/Toast';
import { useUIStore } from '@/stores/useUIStore';

export interface ImageLightboxProps {
  /** 可选外部指定媒体 ID（与全局 lightbox 状态协同复用引用计数） */
  mediaId?: string;
}

/**
 * 全局大图灯箱预览组件：
 * - 支持单图及多图序列（←/→ 键与左右按钮切换、页码显示）；
 * - 支持 ESC / 遮罩关闭、原图下载、一键复制生图 Prompt 与直达所属角色对话；
 * - 只要存在 mediaId 即直接通过 useAuthImage 复用 retainEntry/releaseEntry 引用计数。
 */
export function ImageLightbox({ mediaId: propMediaId }: ImageLightboxProps = {}) {
  const lightboxState = useUIStore((s) => s.lightbox);
  const closeLightbox = useUIStore((s) => s.closeLightbox);
  const stepLightbox = useUIStore((s) => s.stepLightbox);
  const selectCard = useUIStore((s) => s.selectCard);

  const [downloading, setDownloading] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const items = lightboxState?.items ?? [];
  const currentIndex = lightboxState?.currentIndex ?? 0;
  const lightbox = items[currentIndex] ?? null;
  const totalCount = items.length;
  const hasMultiple = totalCount > 1;

  const effectiveMediaId = propMediaId ?? lightbox?.mediaId;

  const { src: resolvedSrc, isLoading } = useAuthImage({
    mediaId: effectiveMediaId,
    src: effectiveMediaId ? undefined : lightbox?.src,
    disabled: !lightbox,
  });

  const displaySrc =
    resolvedSrc ||
    (lightbox?.src && lightbox.src.startsWith('blob:') ? lightbox.src : null);

  useEffect(() => {
    setCopiedPrompt(false);
  }, [currentIndex, lightboxState]);

  useEffect(() => {
    if (!lightbox) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeLightbox();
      } else if (hasMultiple && event.key === 'ArrowLeft') {
        event.preventDefault();
        stepLightbox(-1);
      } else if (hasMultiple && event.key === 'ArrowRight') {
        event.preventDefault();
        stepLightbox(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [lightbox, hasMultiple, closeLightbox, stepLightbox]);

  if (!lightbox) {
    return null;
  }

  const promptText = lightbox.prompt?.trim() || '';

  const handleDownload = async () => {
    if (downloading) {
      return;
    }
    setDownloading(true);
    try {
      await downloadAuthImage(
        {
          mediaId: effectiveMediaId,
          src: displaySrc ?? lightbox.src,
        },
        lightbox.filename,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '图片下载失败');
    } finally {
      setDownloading(false);
    }
  };

  const handleCopyPrompt = async () => {
    const text = promptText || lightbox.caption?.trim() || '';
    if (!text) {
      return;
    }
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedPrompt(true);
      toast.success('已复制生图提示词');
      window.setTimeout(() => setCopiedPrompt(false), 1800);
    } else {
      toast.error('复制失败，请检查剪贴板权限');
    }
  };

  const handleGoToCard = () => {
    if (!lightbox.cardId) {
      return;
    }
    const targetCardId = lightbox.cardId;
    closeLightbox();
    selectCard(targetCardId);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={lightbox.alt || '图片大图预览'}
      onClick={closeLightbox}
      className="fixed inset-0 z-[90] flex flex-col bg-black/82 backdrop-blur-sm"
    >
      {/* 顶部操作栏 */}
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex items-center justify-between gap-3 px-4 py-3 text-white/90"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="min-w-0 truncate text-sm font-medium">
            {lightbox.alt || '图片预览'}
          </div>
          {hasMultiple && (
            <span className="shrink-0 rounded-full bg-white/14 px-2 py-0.5 font-mono text-[11px] tabular-nums text-white/85">
              {currentIndex + 1} / {totalCount}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {lightbox.cardId && (
            <button
              type="button"
              onClick={handleGoToCard}
              className="inline-flex items-center gap-1.5 rounded-lg bg-white/12 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white/22"
            >
              <MessageSquare className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">前往对话</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleDownload}
            disabled={downloading}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white/12 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-white/22 disabled:opacity-50"
          >
            {downloading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            <span>下载原图</span>
          </button>
          <button
            type="button"
            onClick={closeLightbox}
            aria-label="关闭大图预览"
            className="rounded-lg bg-white/12 p-1.5 text-white transition-colors hover:bg-white/22"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* 中央图片视口 + 左右切图按钮 */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center p-4 sm:p-8">
        {hasMultiple && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              stepLightbox(-1);
            }}
            aria-label="上一张图片"
            title="上一张（←）"
            className="absolute left-3 top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white/90 ring-1 ring-white/15 backdrop-blur-xs transition-colors hover:bg-black/75 sm:left-5"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
        )}

        {isLoading && !displaySrc ? (
          <div className="flex items-center gap-2 text-sm text-white/80">
            <Loader2 className="h-5 w-5 animate-spin" />
            <span>正在加载原图…</span>
          </div>
        ) : displaySrc ? (
          <img
            src={displaySrc}
            alt={lightbox.alt || '大图预览'}
            onClick={(e) => e.stopPropagation()}
            className="max-h-full max-w-full rounded-lg object-contain shadow-2xl"
          />
        ) : (
          <div className="text-sm text-white/75">图片加载失败或暂不可用</div>
        )}

        {hasMultiple && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              stepLightbox(1);
            }}
            aria-label="下一张图片"
            title="下一张（→）"
            className="absolute right-3 top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white/90 ring-1 ring-white/15 backdrop-blur-xs transition-colors hover:bg-black/75 sm:right-5"
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        )}
      </div>

      {/* 底部说明文字 / Prompt 与复制按钮 */}
      {(lightbox.caption || promptText) && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="mx-auto flex w-full max-w-2xl items-start justify-center gap-2.5 px-4 pb-5 text-xs leading-relaxed text-white/85"
        >
          <p className="max-h-24 flex-1 overflow-y-auto text-center break-words">
            {promptText || lightbox.caption}
          </p>
          {promptText && (
            <button
              type="button"
              onClick={() => void handleCopyPrompt()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-white/14 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-white/24"
            >
              {copiedPrompt ? (
                <>
                  <Check className="h-3 w-3 text-emerald-400" />
                  <span>已复制</span>
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  <span>复制提示词</span>
                </>
              )}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
