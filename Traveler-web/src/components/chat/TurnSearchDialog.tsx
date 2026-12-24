import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Loader2, MessageSquare, Search, X } from 'lucide-react';
import { searchCardTurns } from '@/api/endpoints';
import type { TurnSearchHit } from '@/api/types';
import { formatTimestamp } from '@/lib/utils';

export interface TurnSearchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cardId: string;
  cardName: string;
}

/**
 * 角色卡历史对话关键词搜索弹窗：
 * 调用后端全量轮次检索接口，展示命中片段、轮次号与完整前后文预览。
 */
export function TurnSearchDialog({
  open,
  onOpenChange,
  cardId,
  cardName,
}: TurnSearchDialogProps) {
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<TurnSearchHit[] | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setResults(null);
      setError(null);
      setExpandedId(null);
    }
  }, [open, cardId]);

  const handleSearch = async () => {
    const trimmed = query.trim();
    if (!trimmed) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await searchCardTurns(cardId, trimmed, 80);
      setResults(res.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : '搜索历史对话失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[1px]" />
        <Dialog.Content className="fixed left-1/2 top-[12vh] z-[71] flex max-h-[76vh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-floating)] focus:outline-none">
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
            <div className="min-w-0">
              <Dialog.Title className="truncate text-sm font-semibold text-[var(--text-primary)]">
                搜索历史对话 · {cardName}
              </Dialog.Title>
              <Dialog.Description className="text-[11px] text-[var(--text-secondary)]">
                检索该角色卡全部历史轮次中的玩家发言与角色回复
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="关闭搜索弹窗"
                className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSearch();
            }}
            className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-4 py-2.5"
          >
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
              <input
                type="text"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="输入关键词并按回车搜索…"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-2 pl-8 pr-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </div>
            <button
              type="submit"
              disabled={!query.trim() || loading}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-[#131314]"
            >
              {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
              <span>搜索</span>
            </button>
          </form>

          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {error ? (
              <div className="rounded-xl border border-[var(--danger)]/35 bg-[var(--danger-bg)]/50 p-3 text-xs text-[var(--danger)]">
                {error}
              </div>
            ) : results === null ? (
              <div className="flex flex-col items-center justify-center py-12 text-center text-xs text-[var(--text-secondary)]">
                <MessageSquare className="mb-2 h-6 w-6 opacity-45" />
                <p>输入人名、事件或台词片段即可检索全部历史轮次</p>
              </div>
            ) : results.length === 0 ? (
              <div className="py-12 text-center text-xs text-[var(--text-secondary)]">
                未找到包含「{query.trim()}」的历史对话
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="text-[11px] text-[var(--text-secondary)]">
                  共命中 {results.length} 个轮次（按最新优先排列）
                </div>
                {results.map((hit) => {
                  const isExpanded = expandedId === hit.turn_id;
                  return (
                    <article
                      key={hit.turn_id}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 text-xs transition-colors hover:border-[var(--accent)]/40"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--accent)]">
                            第 #{hit.turn_index} 轮
                          </span>
                          <span className="rounded-full bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                            {hit.role === 'user' ? '玩家发言' : '角色回复'}
                          </span>
                        </div>
                        <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                          {formatTimestamp(hit.created_at, 'datetime')}
                        </span>
                      </div>

                      <p className="mt-2 whitespace-pre-wrap leading-relaxed text-[var(--text-primary)]">
                        {hit.snippet}
                      </p>

                      <div className="mt-2 flex items-center justify-between">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedId((prev) =>
                              prev === hit.turn_id ? null : hit.turn_id,
                            )
                          }
                          className="text-[11px] font-medium text-[var(--accent)] hover:underline"
                        >
                          {isExpanded ? '收起前后文' : '查看本轮对话摘要'}
                        </button>
                      </div>

                      {isExpanded && (
                        <div className="mt-2 space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-2.5 text-[11.5px]">
                          {hit.user_preview && (
                            <div>
                              <span className="font-semibold text-[var(--text-primary)]">
                                玩家：
                              </span>
                              <span className="text-[var(--text-secondary)]">
                                {hit.user_preview}
                              </span>
                            </div>
                          )}
                          {hit.assistant_preview && (
                            <div>
                              <span className="font-semibold text-[var(--text-primary)]">
                                角色：
                              </span>
                              <span className="text-[var(--text-secondary)]">
                                {hit.assistant_preview}
                              </span>
                            </div>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
