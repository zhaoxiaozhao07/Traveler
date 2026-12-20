import { memo, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronUp,
  EyeOff,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import type { FormattedPatchInfo } from '@/lib/stateFormat';
import { cn } from '@/lib/utils';

export interface StateChangesCardProps {
  /** 本轮可见的状态变动列表 */
  patches: FormattedPatchInfo[];
  /** 轮次编号，用于无障碍标签与测试定位 */
  turnIndex?: number;
  /** 是否默认展开，默认折叠以保持对话阅读区清爽 */
  defaultExpanded?: boolean;
  className?: string;
}

/** 超过该字符长度视为长文本类变动（如心声/长描述），自动切换为双行左竖线引用排版 */
const LONG_DELTA_THRESHOLD = 14;

/**
 * 获取变动胶囊与语义圆点的色彩样式。
 */
function getPatchToneStyles(tone: FormattedPatchInfo['tone'], hidden: boolean) {
  if (hidden) {
    return {
      dot: 'bg-[var(--director-warn)]',
      pill: 'bg-[var(--director-warn-bg)] text-[var(--director-warn)] border-[color-mix(in_srgb,var(--director-warn)_35%,transparent)]',
      quoteBorder: 'border-l-[var(--director-warn)]',
      quoteBg: 'bg-[color-mix(in_srgb,var(--director-warn-bg)_55%,transparent)]',
      label: 'text-[var(--director-warn)]',
      reason: 'text-[var(--director-warn)]/85',
    };
  }
  if (tone === 'positive') {
    return {
      dot: 'bg-[var(--success)]',
      pill: 'bg-[var(--success-bg)] text-[var(--success)] border-[color-mix(in_srgb,var(--success)_28%,transparent)]',
      quoteBorder: 'border-l-[var(--success)]',
      quoteBg: 'bg-[color-mix(in_srgb,var(--success-bg)_50%,transparent)]',
      label: 'text-[var(--text-primary)]',
      reason: 'text-[var(--text-secondary)]',
    };
  }
  if (tone === 'negative') {
    return {
      dot: 'bg-[var(--danger)]',
      pill: 'bg-[var(--danger-bg)] text-[var(--danger)] border-[color-mix(in_srgb,var(--danger)_28%,transparent)]',
      quoteBorder: 'border-l-[var(--danger)]',
      quoteBg: 'bg-[color-mix(in_srgb,var(--danger-bg)_50%,transparent)]',
      label: 'text-[var(--text-primary)]',
      reason: 'text-[var(--text-secondary)]',
    };
  }
  return {
    dot: 'bg-[var(--accent)]',
    pill: 'bg-[var(--accent-soft)] text-[var(--accent)] border-[color-mix(in_srgb,var(--accent)_28%,transparent)]',
    quoteBorder: 'border-l-[var(--accent)]',
    quoteBg: 'bg-[color-mix(in_srgb,var(--accent-soft)_40%,transparent)]',
    label: 'text-[var(--text-primary)]',
    reason: 'text-[var(--text-secondary)]',
  };
}

/**
 * 本轮状态变动结构化可折叠卡片（与移动端 StateChangesCard 视觉对齐）：
 * - 默认折叠为紧凑单行顶栏，点击即可展开/收起全部变动明细；
 * - 数值增减（+2 / -3）与短状态流转（→ 16:45）使用右侧语义色胶囊严格左右对齐；
 * - 长文本变动（如角色心声）自动采用双行左竖线柔底引用块展示，杜绝杂乱折行；
 * - 变动原因统一左对齐排列于条目底部，清晰易读。
 */
export const StateChangesCard = memo(function StateChangesCard({
  patches,
  turnIndex,
  defaultExpanded = false,
  className,
}: StateChangesCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (patches.length === 0) {
    return null;
  }

  const hasHidden = patches.some((p) => p.hidden);

  return (
    <div
      data-turn-state-changes={turnIndex}
      aria-label="本轮状态变动"
      className={cn(
        'mt-3 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] transition-colors',
        className,
      )}
    >
      {/* 卡片顶栏：点击展开/收起 */}
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        aria-label={
          expanded
            ? `本轮状态变动，共 ${patches.length} 项，点击收起`
            : `本轮状态变动，共 ${patches.length} 项，点击展开`
        }
        className={cn(
          'flex w-full items-center justify-between gap-2 bg-[var(--bg-sidebar)]/65 px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]/65 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]',
          expanded && 'border-b border-[var(--border-subtle)]/80',
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md bg-[var(--accent-soft)] text-[var(--accent)]">
            <Activity className="h-3.5 w-3.5" />
          </span>
          <span className="truncate text-xs font-semibold tracking-[0.01em] text-[var(--text-primary)]">
            本轮状态变动
          </span>
          {hasHidden && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--director-warn-bg)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--director-warn)]">
              <EyeOff className="h-2.5 w-2.5" />
              含隐藏
            </span>
          )}
        </span>

        <span className="flex shrink-0 items-center gap-2">
          <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] font-semibold text-[var(--text-secondary)] tabular-nums">
            {patches.length} 项
          </span>
          <span className="inline-flex items-center gap-0.5 text-[11.5px] text-[var(--text-secondary)]">
            <span>{expanded ? '收起' : '展开'}</span>
            {expanded ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </span>
        </span>
      </button>

      {/* 展开态：严格对齐的结构化变动条目 */}
      {expanded && (
        <div className="divide-y divide-[var(--border-subtle)]/75 px-3.5 py-0.5">
          {patches.map((item, idx) => {
            const isPositive = item.tone === 'positive';
            const isNegative = item.tone === 'negative';
            const styles = getPatchToneStyles(item.tone, item.hidden);

            const cleanDelta = item.deltaText.replace(/^→\s*/, '').trim();
            const isLongValue = cleanDelta.length > LONG_DELTA_THRESHOLD;
            const isNumericDelta = /^[+-]\d+(?:\.\d+)?$/.test(cleanDelta);
            const displayDeltaText = isNumericDelta
              ? item.deltaText
              : item.deltaText.replace(/^([+-])([^\s\d])/, '$1 $2');

            return (
              <div key={`${item.key}-${idx}`} className="space-y-1.5 py-2.5">
                {/* 第一行：严格左右对齐（左侧语义圆点 + 字段名，右侧语义胶囊） */}
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={cn(
                        'h-1.5 w-1.5 shrink-0 rounded-full',
                        styles.dot,
                      )}
                    />
                    <span
                      className={cn(
                        'truncate text-[13px] font-semibold',
                        styles.label,
                      )}
                    >
                      {item.label}
                    </span>
                    {item.hidden && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[var(--director-warn-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--director-warn)]">
                        <EyeOff className="h-2.5 w-2.5" />
                        隐藏
                      </span>
                    )}
                  </div>

                  {!isLongValue ? (
                    <span
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-bold leading-snug',
                        isNumericDelta && 'font-mono tabular-nums',
                        styles.pill,
                      )}
                    >
                      {isNumericDelta && isPositive && (
                        <TrendingUp className="h-3 w-3 shrink-0" />
                      )}
                      {isNumericDelta && isNegative && (
                        <TrendingDown className="h-3 w-3 shrink-0" />
                      )}
                      <span className="max-w-[220px] truncate">
                        {displayDeltaText}
                      </span>
                    </span>
                  ) : (
                    <span
                      className={cn(
                        'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10.5px] font-semibold leading-snug',
                        styles.pill,
                      )}
                    >
                      已更新
                    </span>
                  )}
                </div>

                {/* 长文本变动内容区（如心声、详细描述）：左竖线柔底引用块 */}
                {isLongValue && (
                  <div
                    className={cn(
                      'ml-3.5 rounded-r-lg border-l-[2.5px] py-1.5 pl-3 pr-2.5 text-[13px] leading-relaxed break-words',
                      styles.quoteBorder,
                      styles.quoteBg,
                      item.hidden
                        ? 'text-[var(--director-warn)]'
                        : 'text-[var(--text-primary)]',
                    )}
                  >
                    {cleanDelta}
                  </div>
                )}

                {/* 变动原因说明：规整左对齐排布 */}
                {item.reason && (
                  <p
                    className={cn(
                      'ml-3.5 text-xs leading-relaxed break-words',
                      styles.reason,
                    )}
                  >
                    {item.reason}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
