import { useEffect, useState } from 'react';
import { Download, Loader2, X } from 'lucide-react';
import { downloadAuthImage, useAuthImage } from '@/hooks/useAuthImage';
import { toast } from '@/components/common/Toast';
import { useUIStore } from '@/stores/useUIStore';

export interface ImageLightboxProps {
  /** 可选外部指定媒体 ID（与全局 lightbox 状态协同复用引用计数） */
  mediaId?: string;
}

/**
 * 全局大图灯箱预览组件：支持 ESC 关闭、点击遮罩关闭与原图下载。
 * 只要存在 mediaId 即直接通过 useAuthImage 复用 retainEntry/releaseEntry 引用计数，
 * 防止背景列表卸载 30s 后原 Blob URL 被回收导致灯箱图片失效。
 */
export function ImageLightbox({ mediaId: propMediaId }: ImageLightboxProps = {}) {
  const lightbox = useUIStore((s) => s.lightbox);
  const closeLightbox = useUIStore((s) => s.closeLightbox);
  const [downloading, setDownloading] = useState(false);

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
    if (!lightbox) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeLightbox();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [lightbox, closeLightbox]);

  if (!lightbox) {
    return null;
  }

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
        <div className="min-w-0 truncate text-sm font-medium">
          {lightbox.alt || '图片预览'}
        </div>
        <div className="flex shrink-0 items-center gap-2">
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
            下载原图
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

      {/* 中央图片视口 */}
      <div className="flex min-h-0 flex-1 items-center justify-center p-4 sm:p-8">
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
      </div>

      {/* 底部说明文字 */}
      {lightbox.caption && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="mx-auto max-w-2xl px-4 pb-5 text-center text-xs leading-relaxed text-white/80"
        >
          {lightbox.caption}
        </div>
      )}
    </div>
  );
}
