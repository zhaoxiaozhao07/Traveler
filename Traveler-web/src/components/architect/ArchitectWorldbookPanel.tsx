import { useMemo, useState } from 'react';
import * as Switch from '@radix-ui/react-switch';
import {
  BookOpen,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  Pin,
  Search,
  Tag,
  X,
} from 'lucide-react';
import type { ArchitectWorldbookEntryView } from '@/api/types';
import { cn } from '@/lib/utils';
import { getDraftFileStatusBadge } from './architectUtils';

export interface ArchitectWorldbookPanelProps {
  entries: ArchitectWorldbookEntryView[];
  /** 当前正在执行解封切换的词条 back_path */
  togglingPath: string | null;
  onToggleUnlockToMain: (entry: ArchitectWorldbookEntryView, unlock: boolean) => void;
  onOpenEntryFile: (relPath: string) => void;
}

type WorldbookFilter = 'all' | 'main' | 'back_only' | 'constant' | 'pending';

/**
 * 阶段 3 专属高效率「世界书双端解封勾选视图」：
 * - 汇总全部世界书词条的标题、关键词、蓝灯常驻标、字数与摘要预览；
 * - 一键开关控制是否初始解封至 MainAgentWorkSpace/Worldbook/（台前被动召回）；
 * - 支持关键词搜索、多维状态筛选与一键跳转查看/编辑全文。
 */
export function ArchitectWorldbookPanel({
  entries,
  togglingPath,
  onToggleUnlockToMain,
  onOpenEntryFile,
}: ArchitectWorldbookPanelProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<WorldbookFilter>('all');

  const stats = useMemo(() => {
    let mainCount = 0;
    let backOnlyCount = 0;
    let constantCount = 0;
    let pendingCount = 0;

    for (const entry of entries) {
      if (entry.in_main) {
        mainCount += 1;
      } else {
        backOnlyCount += 1;
      }
      if (entry.constant) {
        constantCount += 1;
      }
      if (
        entry.source_type === 'ai_supplemented' &&
        entry.review_status !== 'approved'
      ) {
        pendingCount += 1;
      }
    }

    return {
      total: entries.length,
      mainCount,
      backOnlyCount,
      constantCount,
      pendingCount,
    };
  }, [entries]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (filter === 'main' && !entry.in_main) {
        return false;
      }
      if (filter === 'back_only' && entry.in_main) {
        return false;
      }
      if (filter === 'constant' && !entry.constant) {
        return false;
      }
      if (
        filter === 'pending' &&
        !(
          entry.source_type === 'ai_supplemented' &&
          entry.review_status !== 'approved'
        )
      ) {
        return false;
      }

      if (!q) {
        return true;
      }

      const haystacks = [
        entry.title,
        entry.slug,
        entry.preview,
        ...entry.keywords,
      ];
      return haystacks.some((text) => text.toLowerCase().includes(q));
    });
  }, [entries, filter, searchQuery]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-surface)]">
      {/* 顶部统计与搜索筛选区 */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3.5 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-0.5 font-medium text-[var(--text-primary)]">
              <BookOpen className="h-3 w-3 text-[var(--accent)]" />
              共 {stats.total} 条
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--success-bg)] px-2.5 py-0.5 font-medium text-[var(--success)]">
              <Eye className="h-3 w-3" />
              台前已解封 {stats.mainCount}
            </span>
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-0.5 font-medium text-[var(--text-secondary)]">
              <EyeOff className="h-3 w-3" />
              仅幕后隐藏 {stats.backOnlyCount}
            </span>
            {stats.constantCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2.5 py-0.5 font-medium text-sky-700 dark:text-sky-300">
                <Pin className="h-3 w-3" />
                蓝灯常驻 {stats.constantCount}
              </span>
            )}
          </div>

          <div className="relative w-full sm:w-52">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索词条标题、关键词…"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1 pl-8 pr-7 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="清空搜索"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>

        {/* 快速筛选胶囊 */}
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              { key: 'all', label: `全部 (${stats.total})` },
              { key: 'main', label: `已解封至台前 (${stats.mainCount})` },
              { key: 'back_only', label: `仅幕后 (${stats.backOnlyCount})` },
              { key: 'constant', label: `常驻 (${stats.constantCount})` },
              { key: 'pending', label: `待审 (${stats.pendingCount})` },
            ] as const
          ).map((tab) => {
            const active = filter === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => setFilter(tab.key)}
                className={cn(
                  'rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors',
                  active
                    ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* 词条列表区 */}
      <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
        {entries.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 py-12 text-center text-xs text-[var(--text-secondary)]">
            <BookOpen className="h-7 w-7 opacity-45" />
            <p className="font-medium text-[var(--text-primary)]">
              当前草稿尚未包含世界书词条
            </p>
            <p className="max-w-xs leading-relaxed">
              导入含 character_book 的酒馆卡将自动 1:1 预转写至此处；从零建卡模式可在阶段 3 让构建师按需生成世界书词条。
            </p>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="py-12 text-center text-xs text-[var(--text-secondary)]">
            当前筛选条件下无匹配的世界书词条
          </div>
        ) : (
          <div className="space-y-2.5">
            {filteredEntries.map((entry) => {
              const badge = getDraftFileStatusBadge(
                entry.source_type,
                entry.review_status,
                false,
              );
              const isToggling = togglingPath === entry.back_path;

              return (
                <div
                  key={entry.slug}
                  className={cn(
                    'rounded-2xl border p-3.5 transition-colors',
                    entry.in_main
                      ? 'border-[var(--success)]/35 bg-[var(--bg-card)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
                  )}
                >
                  <div className="flex items-start justify-between gap-3">
                    {/* 左侧信息 */}
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                          {entry.title || entry.slug}
                        </span>
                        {entry.constant && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                            <Pin className="h-2.5 w-2.5" />
                            常驻
                          </span>
                        )}
                        <span
                          className={cn(
                            'rounded-full px-1.5 py-0.5 text-[10px] font-medium',
                            badge.className,
                          )}
                        >
                          {badge.label}
                        </span>
                        <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                          {entry.char_count} 字
                        </span>
                      </div>

                      {/* 关键词标签 */}
                      {entry.keywords.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1">
                          <Tag className="h-3 w-3 shrink-0 text-[var(--text-secondary)]/70" />
                          {entry.keywords.slice(0, 8).map((kw) => (
                            <span
                              key={kw}
                              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                            >
                              {kw}
                            </span>
                          ))}
                          {entry.keywords.length > 8 && (
                            <span className="text-[10.5px] text-[var(--text-secondary)]">
                              +{entry.keywords.length - 8}
                            </span>
                          )}
                        </div>
                      )}

                      {/* 预览摘要 */}
                      {entry.preview && (
                        <p className="line-clamp-2 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                          {entry.preview}
                        </p>
                      )}
                    </div>

                    {/* 右侧开关与查看全文 */}
                    <div className="flex shrink-0 flex-col items-end gap-2">
                      <div className="flex items-center gap-2">
                        {isToggling && (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                        )}
                        <span
                          className={cn(
                            'text-[11px] font-medium',
                            entry.in_main
                              ? 'text-[var(--success)]'
                              : 'text-[var(--text-secondary)]',
                          )}
                        >
                          {entry.in_main ? '初始解封' : '仅幕后'}
                        </span>
                        <Switch.Root
                          checked={entry.in_main}
                          disabled={isToggling}
                          onCheckedChange={(checked) =>
                            onToggleUnlockToMain(entry, checked)
                          }
                          aria-label={`切换词条 ${entry.title || entry.slug} 是否初始解封至台前`}
                          className={cn(
                            'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50',
                            entry.in_main
                              ? 'bg-[var(--success)]'
                              : 'bg-[var(--border-subtle)]',
                          )}
                        >
                          <Switch.Thumb
                            className={cn(
                              'pointer-events-none block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                              entry.in_main ? 'translate-x-4.5' : 'translate-x-0.5',
                            )}
                          />
                        </Switch.Root>
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          onOpenEntryFile(entry.main_path || entry.back_path)
                        }
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <span>查看全文</span>
                        <ExternalLink className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
