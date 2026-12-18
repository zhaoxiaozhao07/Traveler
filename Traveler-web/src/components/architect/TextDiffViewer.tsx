import { memo, useMemo, useState } from 'react';
import { CheckCircle2, ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import { computeLineDiff, type DiffLine } from '@/lib/textDiff';
import { cn } from '@/lib/utils';

export interface TextDiffViewerProps {
  /** 基准旧文本 */
  baseText: string | null | undefined;
  /** 新草稿文本 */
  nextText: string | null | undefined;
  /** 可选头部标题（例如文件名或“开场白清洗前后对比”） */
  title?: string;
  /** 基准侧标签说明 */
  baseLabel?: string;
  /** 新文本侧标签说明 */
  nextLabel?: string;
  /** 未改动行保留的上下文行数，默认 2 行 */
  contextLines?: number;
  className?: string;
}

const DiffRow = memo(function DiffRow({ line }: { line: DiffLine }) {
  const isAdded = line.kind === 'added';
  const isRemoved = line.kind === 'removed';

  return (
    <div
      className={cn(
        'flex min-w-0 font-mono text-[12.5px] leading-[1.6]',
        isAdded &&
          'bg-emerald-500/12 text-[var(--text-primary)] dark:bg-emerald-500/16',
        isRemoved &&
          'bg-rose-500/12 text-[var(--text-primary)] dark:bg-rose-500/18',
        !isAdded && !isRemoved && 'text-[var(--text-secondary)]',
      )}
    >
      {/* 旧行号槽 */}
      <span
        className={cn(
          'w-10 shrink-0 select-none border-r border-[var(--border-subtle)]/60 px-1.5 text-right text-[11px] tabular-nums',
          isAdded
            ? 'bg-emerald-500/10 text-emerald-700/70 dark:text-emerald-300/70'
            : isRemoved
              ? 'bg-rose-500/10 text-rose-700/80 dark:text-rose-300/80'
              : 'text-[var(--text-secondary)]/60',
        )}
      >
        {line.oldLineNumber ?? ''}
      </span>

      {/* 新行号槽 */}
      <span
        className={cn(
          'w-10 shrink-0 select-none border-r border-[var(--border-subtle)]/60 px-1.5 text-right text-[11px] tabular-nums',
          isAdded
            ? 'bg-emerald-500/10 text-emerald-700/80 dark:text-emerald-300/80'
            : isRemoved
              ? 'bg-rose-500/10 text-rose-700/70 dark:text-rose-300/70'
              : 'text-[var(--text-secondary)]/60',
        )}
      >
        {line.newLineNumber ?? ''}
      </span>

      {/* 符号槽 */}
      <span
        className={cn(
          'w-6 shrink-0 select-none text-center font-semibold',
          isAdded && 'text-emerald-700 dark:text-emerald-300',
          isRemoved && 'text-rose-700 dark:text-rose-300',
          !isAdded && !isRemoved && 'text-[var(--text-secondary)]/45',
        )}
      >
        {isAdded ? '+' : isRemoved ? '-' : ' '}
      </span>

      {/* 文本内容 */}
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words pr-3">
        {line.text || '\u00A0'}
      </span>
    </div>
  );
});

/**
 * 纯前端红绿行级 Diff 对比视图：
 * - 展示新增/删除行数徽标；
 * - 未改动行默认保留变更前后 2 行上下文，其余折叠为可点击展开条；
 * - 支持一键展开全部或恢复上下文折叠，全面兼容浅色与深色双主题。
 */
export const TextDiffViewer = memo(function TextDiffViewer({
  baseText,
  nextText,
  title,
  baseLabel,
  nextLabel,
  contextLines = 2,
  className,
}: TextDiffViewerProps) {
  const diff = useMemo(
    () => computeLineDiff(baseText, nextText, contextLines),
    [baseText, nextText, contextLines],
  );

  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [expandAll, setExpandAll] = useState(false);

  const collapsedBlockCount = useMemo(
    () => diff.blocks.filter((b) => b.type === 'collapsed').length,
    [diff.blocks],
  );

  const handleToggleExpandAll = () => {
    setExpandAll((prev) => {
      const next = !prev;
      if (!next) {
        setExpandedIds({});
      }
      return next;
    });
  };

  return (
    <div
      className={cn(
        'flex flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]',
        className,
      )}
    >
      {/* 顶部统计与控制栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {title && (
            <span className="truncate font-mono text-[12px] font-medium text-[var(--text-primary)]">
              {title}
            </span>
          )}
          {baseLabel && nextLabel && (
            <span className="text-[11px] text-[var(--text-secondary)]">
              {baseLabel} → {nextLabel}
            </span>
          )}
          <div className="flex items-center gap-1.5">
            <span className="inline-flex items-center rounded-md bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 tabular-nums dark:bg-emerald-500/20 dark:text-emerald-300">
              +{diff.addedCount}
            </span>
            <span className="inline-flex items-center rounded-md bg-rose-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-rose-700 tabular-nums dark:bg-rose-500/20 dark:text-rose-300">
              -{diff.removedCount}
            </span>
          </div>
        </div>

        {collapsedBlockCount > 0 && (
          <button
            type="button"
            onClick={handleToggleExpandAll}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {expandAll ? (
              <>
                <ChevronsDownUp className="h-3.5 w-3.5" />
                <span>折叠未改动区</span>
              </>
            ) : (
              <>
                <ChevronsUpDown className="h-3.5 w-3.5" />
                <span>展开全部</span>
              </>
            )}
          </button>
        )}
      </div>

      {/* 差异内容主体 */}
      {!diff.hasChanges ? (
        <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-xs text-[var(--text-secondary)]">
          <CheckCircle2 className="h-6 w-6 text-[var(--success)]" />
          <p className="font-medium text-[var(--text-primary)]">
            当前内容与基准版本完全一致
          </p>
          <p className="text-[11px] text-[var(--text-secondary)]">
            已自动忽略换行符（CRLF/LF）与末尾空行差异
          </p>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto py-1">
          {diff.blocks.map((block) => {
            if (block.type === 'line') {
              return <DiffRow key={block.id} line={block.line} />;
            }

            const isExpanded = expandAll || Boolean(expandedIds[block.id]);
            if (isExpanded) {
              return (
                <div key={block.id}>
                  {block.lines.map((line, idx) => (
                    <DiffRow
                      key={`${block.id}-expanded-${idx}`}
                      line={line}
                    />
                  ))}
                </div>
              );
            }

            return (
              <button
                key={block.id}
                type="button"
                onClick={() =>
                  setExpandedIds((prev) => ({
                    ...prev,
                    [block.id]: true,
                  }))
                }
                className="my-0.5 flex w-full items-center justify-center gap-1.5 border-y border-[var(--border-subtle)]/70 bg-[var(--bg-surface-subtle)] px-3 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ChevronsUpDown className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>展开 {block.hiddenCount} 行未改动内容</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
});
