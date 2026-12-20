import { memo, useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, ZoomIn } from 'lucide-react';
import type {
  ImageContentBlock,
  MediaRefContentBlock,
  UserContentBlock,
} from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { cn, formatTimestamp } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

const COLLAPSE_MAX_LINES = 12;
const COLLAPSE_MAX_CHARS = 600;

export interface UserBubbleProps {
  /** 用户内容块数组（支持文本、media_ref 鉴权图片与历史 base64 图片） */
  content: UserContentBlock[];
  /** 可选时间戳（秒或毫秒） */
  createdAt?: number;
  /** 是否为尚未落库完成的乐观展示消息 */
  isOptimistic?: boolean;
  className?: string;
}

/**
 * 用户消息气泡：
 * - 靠右胶囊气泡（--bg-user-bubble），渲染文字与图片并支持大图灯箱预览；
 * - 长文超过 12 行或 600 字符时默认自动折叠，提供「展开全文 / 收起」切换按钮。
 */
export const UserBubble = memo(function UserBubble({
  content,
  createdAt,
  isOptimistic = false,
  className,
}: UserBubbleProps) {
  const openLightbox = useUIStore((s) => s.openLightbox);
  const [expanded, setExpanded] = useState(false);

  const { text, mediaRefs, inlineImages } = useMemo(() => {
    const textParts: string[] = [];
    const refs: MediaRefContentBlock[] = [];
    const images: ImageContentBlock[] = [];

    for (const block of content) {
      if (block.type === 'text' && block.text) {
        textParts.push(block.text);
      } else if (block.type === 'media_ref' && block.media_id) {
        refs.push(block);
      } else if (block.type === 'image' && block.data) {
        images.push(block);
      }
    }

    return {
      text: textParts.join('\n'),
      mediaRefs: refs,
      inlineImages: images,
    };
  }, [content]);

  const totalImages = mediaRefs.length + inlineImages.length;

  const isLongText = useMemo(() => {
    if (!text) {
      return false;
    }
    if (text.length > COLLAPSE_MAX_CHARS) {
      return true;
    }
    const lineCount = text.split('\n').length;
    return lineCount > COLLAPSE_MAX_LINES;
  }, [text]);

  if (!text && totalImages === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        'flex w-full flex-col items-end gap-1.5',
        isOptimistic && 'opacity-90',
        className,
      )}
    >
      {/* 图片附件网格 */}
      {totalImages > 0 && (
        <div
          className={cn(
            'grid max-w-[85%] gap-2 sm:max-w-[72%]',
            totalImages === 1
              ? 'grid-cols-1'
              : totalImages === 2
                ? 'grid-cols-2'
                : 'grid-cols-2 sm:grid-cols-3',
          )}
        >
          {mediaRefs.map((ref, idx) => (
            <AuthImage
              key={`user-media-${ref.media_id}-${idx}`}
              mediaId={ref.media_id}
              alt="用户发送的图片"
              zoomable
              className={cn(
                'overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]',
                totalImages === 1 ? 'max-w-[320px]' : 'aspect-square w-32 sm:w-36',
              )}
              imgClassName={
                totalImages === 1
                  ? 'max-h-[300px] w-full object-cover'
                  : 'h-full w-full object-cover'
              }
            />
          ))}

          {inlineImages.map((img, idx) => {
            const dataUrl = `data:${img.mime_type || 'image/png'};base64,${img.data}`;
            return (
              <button
                key={`user-inline-img-${idx}`}
                type="button"
                onClick={() =>
                  openLightbox({
                    src: dataUrl,
                    alt: '用户发送的图片',
                  })
                }
                className={cn(
                  'group/img relative block overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]',
                  totalImages === 1 ? 'max-w-[320px]' : 'aspect-square w-32 sm:w-36',
                )}
              >
                <img
                  src={dataUrl}
                  alt="用户发送的图片"
                  loading="lazy"
                  className={
                    totalImages === 1
                      ? 'max-h-[300px] w-full object-cover'
                      : 'h-full w-full object-cover'
                  }
                />
                <span className="pointer-events-none absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-black/55 text-white opacity-0 transition-opacity group-hover/img:opacity-100">
                  <ZoomIn className="h-3.5 w-3.5" />
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* 文本对话气泡（参考移动端：精致细边框 + 右下角微收圆角强化对话指向感） */}
      {text && (
        <div className="max-w-[85%] rounded-2xl rounded-br-sm border border-[var(--border-subtle)] bg-[var(--bg-user-bubble)] px-4 py-2.5 text-[0.95rem] leading-[1.65] text-[var(--text-primary)] sm:max-w-[76%]">
          <div className="relative">
            <div
              className={cn(
                'whitespace-pre-wrap break-words',
                isLongText && !expanded && 'max-h-[19.5rem] overflow-hidden',
              )}
            >
              {text}
            </div>

            {isLongText && !expanded && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-[var(--bg-user-bubble)] via-[var(--bg-user-bubble)]/80 to-transparent"
              />
            )}
          </div>

          {isLongText && (
            <div className="mt-1.5 flex justify-end">
              <button
                type="button"
                onClick={() => setExpanded((prev) => !prev)}
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--bg-hover)]"
              >
                {expanded ? (
                  <>
                    <span>收起</span>
                    <ChevronUp className="h-3.5 w-3.5" />
                  </>
                ) : (
                  <>
                    <span>展开全文</span>
                    <ChevronDown className="h-3.5 w-3.5" />
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      )}

      {createdAt && createdAt > 0 && (
        <span className="px-1.5 text-[11px] text-[var(--text-secondary)]/70 tabular-nums">
          {formatTimestamp(createdAt, 'datetime')}
        </span>
      )}
    </div>
  );
});
