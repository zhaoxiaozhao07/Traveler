import { useEffect, useRef, useState } from 'react';
import { Camera, Loader2 } from 'lucide-react';
import { fetchArchitectAvatarBlob } from '@/api/endpoints';
import { AuthImage } from '@/components/common/AuthImage';
import { cn, getInitials } from '@/lib/utils';

export interface ArchitectAvatarPreviewProps {
  /** 当前会话是否已有候选临时头像 */
  hasAvatar: boolean;
  /** 头像刷新版本号（通常使用 session.updated_at 或自增计数器） */
  avatarVersion: number | string;
  /** 改造模式下可选的现有角色卡 media_id 兜底 */
  fallbackMediaId?: string | null;
  /** 无头像时的首字母展示名 */
  displayName: string;
  /** 是否正在上传头像 */
  uploading?: boolean;
  /** 选中新图片文件回调 */
  onUploadFile?: (file: File) => void;
  size?: 'sm' | 'md';
  className?: string;
}

/**
 * 构建师候选头像安全预览与替换组件：
 * - 通过 fetchArchitectAvatarBlob 带 Bearer 鉴权拉取 /api/v1/architect/avatar；
 * - 严格管理 ObjectURL 生命周期，切换或卸载时自动 revoke 杜绝内存泄漏；
 * - 支持点击头像或相机角标直接选择本地图片上传替换。
 */
export function ArchitectAvatarPreview({
  hasAvatar,
  avatarVersion,
  fallbackMediaId,
  displayName,
  uploading = false,
  onUploadFile,
  size = 'sm',
  className,
}: ArchitectAvatarPreviewProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loadingBlob, setLoadingBlob] = useState(false);

  useEffect(() => {
    if (!hasAvatar) {
      setBlobUrl(null);
      setLoadingBlob(false);
      return;
    }

    const controller = new AbortController();
    let activeObjectUrl: string | null = null;
    setLoadingBlob(true);

    fetchArchitectAvatarBlob(avatarVersion, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) {
          return;
        }
        activeObjectUrl = URL.createObjectURL(blob);
        setBlobUrl(activeObjectUrl);
        setLoadingBlob(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setBlobUrl(null);
          setLoadingBlob(false);
        }
      });

    return () => {
      controller.abort();
      if (activeObjectUrl) {
        URL.revokeObjectURL(activeObjectUrl);
      }
    };
  }, [hasAvatar, avatarVersion]);

  const sizeClass = size === 'md' ? 'h-11 w-11' : 'h-8 w-8';

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && onUploadFile) {
      onUploadFile(file);
    }
  };

  return (
    <div className={cn('relative inline-flex shrink-0 items-center', className)}>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        onChange={handleFileChange}
        className="hidden"
      />
      <button
        type="button"
        disabled={uploading || !onUploadFile}
        onClick={() => inputRef.current?.click()}
        title={onUploadFile ? '点击上传或替换角色候选头像' : '候选头像预览'}
        className={cn(
          'group relative overflow-hidden rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]',
          sizeClass,
          onUploadFile && 'cursor-pointer hover:border-[var(--accent)]/60',
        )}
      >
        {hasAvatar && blobUrl ? (
          <img
            src={blobUrl}
            alt={displayName}
            className="h-full w-full object-cover"
          />
        ) : !hasAvatar && fallbackMediaId ? (
          <AuthImage
            mediaId={fallbackMediaId}
            alt={displayName}
            compact
            className="h-full w-full"
          />
        ) : (
          <span className="flex h-full w-full items-center justify-center bg-[var(--accent-soft)] text-xs font-semibold text-[var(--accent)]">
            {getInitials(displayName)}
          </span>
        )}

        {(uploading || loadingBlob) && (
          <span className="absolute inset-0 flex items-center justify-center bg-black/45 text-white">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          </span>
        )}

        {onUploadFile && !uploading && !loadingBlob && (
          <span className="absolute inset-0 flex items-center justify-center bg-black/45 text-white opacity-0 transition-opacity group-hover:opacity-100">
            <Camera className="h-3.5 w-3.5" />
          </span>
        )}
      </button>
    </div>
  );
}
