import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { BookOpen, ChevronDown, ChevronUp, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { MarkdownBlock } from './MarkdownBlock';

export interface PlayerBriefCardProps {
  /** 当前角色卡 ID（切卡时自动重置为默认折叠态） */
  cardId: string;
  /** 面向玩家的开局背景简报 Markdown 文本 */
  brief: string;
  /** 是否尚未发送首条用户消息（新开局给柔和视觉提示） */
  isFreshOpening?: boolean;
  className?: string;
}

/**
 * 对话流顶部默认折叠的「前情背景」卡片：
 * - 默认收起，不挤占阅读视野，不干扰沉浸感；
 * - 用户可随时手动点击展开查看当前身份、现实处境、已知关系与开放方向；
 * - 内容仅玩家与幕后导演可见，绝不会注入前台演员。
 */
export function PlayerBriefCard({
  cardId,
  brief,
  isFreshOpening = false,
  className,
}: PlayerBriefCardProps) {
  const [expanded, setExpanded] = useState(false);

  // 切换角色卡时始终回归默认折叠状态
  useEffect(() => {
    setExpanded(false);
  }, [cardId]);

  const trimmed = brief.trim();
  if (!trimmed) {
    return null;
  }

  return (
    <section
      aria-label="前情背景"
      className={cn(
        'mb-4 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-xs transition-colors',
        className,
      )}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]/65"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
            <BookOpen className="h-3.5 w-3.5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                前情背景
              </span>
              {isFreshOpening && !expanded && (
                <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                  开局建议查阅
                </span>
              )}
            </div>
            <p className="truncate text-[11px] text-[var(--text-secondary)]">
              {expanded
                ? '仅你与幕后导演可见，不会剧透给前台角色'
                : '默认折叠 · 点击展开了解当前身份、处境与已知关系'}
            </p>
          </div>
        </div>

        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)]">
          <span>{expanded ? '收起' : '展开'}</span>
          {expanded ? (
            <ChevronUp className="h-3.5 w-3.5" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" />
          )}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-[var(--border-subtle)]/80 bg-[var(--bg-surface-subtle)]/45 px-4 py-3.5">
          <MarkdownBlock
            content={trimmed}
            className="text-[13.5px] leading-relaxed"
          />
        </div>
      )}
    </section>
  );
}

export interface PlayerBriefDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cardName: string;
  brief: string;
}

/**
 * 顶部栏随时唤起的「前情背景」浮层弹窗：
 * 即使对话已进行几十轮，用户也可一键随时核对开局设定与人物关系。
 */
export function PlayerBriefDialog({
  open,
  onOpenChange,
  cardName,
  brief,
}: PlayerBriefDialogProps) {
  const trimmed = brief.trim();
  if (!trimmed) {
    return null;
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px]" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 flex max-h-[82vh] w-[min(92vw,620px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-xl focus:outline-none">
          <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
                <BookOpen className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <Dialog.Title className="truncate text-sm font-semibold text-[var(--text-primary)]">
                  前情背景 · {cardName}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-[var(--text-secondary)]">
                  仅向你与幕后导演展示，前台角色不知晓其中未公开的前提
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="关闭前情背景"
                className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <MarkdownBlock
              content={trimmed}
              className="text-[14px] leading-relaxed"
            />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
