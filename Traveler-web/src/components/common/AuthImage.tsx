import { ImageOff, RefreshCw, ZoomIn } from 'lucide-react';
import { useAuthImage } from '@/hooks/useAuthImage';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

export interface AuthImageProps {
  /** 后端媒体资源 ID（自动请求 /api/v1/media/{mediaId}） */
  mediaId?: string | null;
  /** 可选直接图片地址 */
  src?: string | null;
  alt?: string;
  caption?: string;
  className?: string;
  imgClassName?: string;
  /** 是否禁用自动加载 */
  disabled?: boolean;
  /** 开启后点击图片打开全屏灯箱预览 */
  zoomable?: boolean;
  /** 按图像真实宽高比完整展示，不进行裁切（适用于对话配图与单图消息） */
  preserveAspect?: boolean;
  /** 紧凑模式（用于头像等小尺寸容器，不显示重试文字按钮） */
  compact?: boolean;
  onClick?: () => void;
}

const LOCAL_MEDIA_PATH_RE = /^\/api\/v1\/media\/([^/?#]+)$/;

function extractMediaIdFromSrc(src?: string | null): string | undefined {
  if (!src) {
    return undefined;
  }
  const directMatch = LOCAL_MEDIA_PATH_RE.exec(src);
  if (directMatch) {
    try {
      return decodeURIComponent(directMatch[1]);
    } catch {
      return directMatch[1];
    }
  }
  return undefined;
}

/**
 * 带 Bearer 鉴权的图片组件，内置加载骨架、失败兜底与点击灯箱放大能力。
 */
export function AuthImage({
  mediaId,
  src: rawSrc,
  alt = '媒体图片',
  caption,
  className,
  imgClassName,
  disabled = false,
  zoomable = false,
  preserveAspect = false,
  compact = false,
  onClick,
}: AuthImageProps) {
  const openLightbox = useUIStore((s) => s.openLightbox);
  const { src, isLoading, error, reload } = useAuthImage({
    mediaId,
    src: rawSrc,
    disabled,
  });

  if (isLoading) {
    return (
      <div
        aria-label="图片加载中"
        className={cn(
          'animate-pulse bg-[var(--bg-surface-subtle)]',
          !compact && 'min-h-[120px] rounded-xl border border-[var(--border-subtle)]',
          className,
        )}
      />
    );
  }

  if (error || !src) {
    if (compact) {
      return (
        <div
          className={cn(
            'flex items-center justify-center bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
            className,
          )}
          title={error ?? '图片加载失败'}
        >
          <ImageOff className="h-3.5 w-3.5" />
        </div>
      );
    }

    return (
      <div
        className={cn(
          'flex min-h-[120px] flex-col items-center justify-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-4 text-center text-xs text-[var(--text-secondary)]',
          className,
        )}
      >
        <ImageOff className="h-5 w-5 opacity-75" />
        <span className="max-w-[220px] truncate">
          {error || '图片暂时无法显示'}
        </span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            reload();
          }}
          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
        >
          <RefreshCw className="h-3 w-3" />
          重新加载
        </button>
      </div>
    );
  }

  const handleClick = () => {
    if (onClick) {
      onClick();
      return;
    }
    if (zoomable) {
      const resolvedMediaId = mediaId ?? extractMediaIdFromSrc(rawSrc);
      openLightbox({
        src,
        alt,
        caption,
        mediaId: resolvedMediaId,
      });
    }
  };

  if (zoomable || onClick) {
    return (
      <button
        type="button"
        onClick={handleClick}
        className={cn(
          'group/img relative block overflow-hidden text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]',
          className,
        )}
      >
        <img
          src={src}
          alt={alt}
          loading="lazy"
          className={cn(
            preserveAspect
              ? 'block h-auto w-auto max-w-full object-contain'
              : 'h-full w-full object-cover',
            imgClassName,
          )}
        />
        {zoomable && !compact && (
          <span className="pointer-events-none absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-black/55 text-white opacity-0 transition-opacity group-hover/img:opacity-100">
            <ZoomIn className="h-3.5 w-3.5" />
          </span>
        )}
      </button>
    );
  }

  return (
    <div className={cn('overflow-hidden', className)}>
      <img
        src={src}
        alt={alt}
        loading="lazy"
        className={cn(
          preserveAspect
            ? 'block h-auto w-auto max-w-full object-contain'
            : 'h-full w-full object-cover',
          imgClassName,
        )}
      />
    </div>
  );
}
