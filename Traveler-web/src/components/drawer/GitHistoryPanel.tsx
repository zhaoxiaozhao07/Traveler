import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowLeft,
  EyeOff,
  FileCode2,
  GitCommitHorizontal,
  Loader2,
} from 'lucide-react';
import { getCardGitDiff, listCardGitLog, queryKeys } from '@/api/endpoints';
import { cn, formatTimestamp } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

export interface GitHistoryPanelProps {
  cardId: string;
}

/**
 * 右侧工作区抽屉「Git 历史」页签：
 * 展示角色卡隐式仓库提交时间线，点击任意提交可查看受防剧透隔离保护的文件变更 Diff。
 */
export function GitHistoryPanel({ cardId }: GitHistoryPanelProps) {
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);

  const logQuery = useQuery({
    queryKey: queryKeys.cardGitLog(cardId, directorDebugMode),
    queryFn: () => listCardGitLog(cardId, { limit: 60, debug: directorDebugMode }),
    staleTime: 10_000,
  });

  const diffQuery = useQuery({
    queryKey: ['cards', cardId, 'git', 'diff', selectedSha, directorDebugMode],
    queryFn: () => getCardGitDiff(cardId, selectedSha!, directorDebugMode),
    enabled: Boolean(selectedSha),
    staleTime: 30_000,
  });

  if (selectedSha) {
    const diffData = diffQuery.data;
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2">
          <button
            type="button"
            onClick={() => setSelectedSha(null)}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>返回提交历史</span>
          </button>
          <span className="font-mono text-[11px] text-[var(--text-secondary)]">
            {selectedSha.slice(0, 7)}
          </span>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
          {diffQuery.isLoading ? (
            <div className="flex h-40 items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
              <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
              <span>正在加载提交差异…</span>
            </div>
          ) : diffQuery.error ? (
            <div className="rounded-xl border border-[var(--danger)]/35 bg-[var(--danger-bg)]/50 p-3 text-xs text-[var(--danger)]">
              {diffQuery.error instanceof Error
                ? diffQuery.error.message
                : '读取 Diff 失败'}
            </div>
          ) : diffData ? (
            <div className="space-y-3">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 text-xs">
                <div className="font-semibold text-[var(--text-primary)]">
                  {diffData.message}
                </div>
                <div className="mt-1 font-mono text-[11px] text-[var(--text-secondary)]">
                  {diffData.short_sha} · {formatTimestamp(diffData.timestamp, 'datetime')}
                </div>
              </div>

              {diffData.hidden_files_count > 0 && !directorDebugMode && (
                <div className="flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                  <EyeOff className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                  <span>
                    已隐藏 {diffData.hidden_files_count} 个幕后/状态区文件改动（开启「导演视角」可查看）
                  </span>
                </div>
              )}

              {diffData.files.length === 0 ? (
                <div className="py-8 text-center text-xs text-[var(--text-secondary)]">
                  本次提交在当前视角下无可展示的文件变更
                </div>
              ) : (
                diffData.files.map((file) => (
                  <div
                    key={file.path}
                    className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]"
                  >
                    <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1.5 text-[11px]">
                      <span className="flex min-w-0 items-center gap-1.5 font-mono text-[var(--text-primary)]">
                        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        <span className="truncate">{file.path}</span>
                      </span>
                      <span className="shrink-0 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {file.status}
                      </span>
                    </div>
                    {file.patch ? (
                      <pre className="max-h-72 overflow-auto p-2.5 font-mono text-[11px] leading-relaxed">
                        {file.patch.split('\n').map((line, i) => (
                          <div
                            key={i}
                            className={cn(
                              'whitespace-pre-wrap break-all px-1',
                              line.startsWith('+') && !line.startsWith('+++')
                                ? 'bg-[var(--success-bg)]/55 text-[var(--success)]'
                                : line.startsWith('-') && !line.startsWith('---')
                                  ? 'bg-[var(--danger-bg)]/55 text-[var(--danger)]'
                                  : line.startsWith('@@')
                                    ? 'text-[var(--accent)]'
                                    : 'text-[var(--text-secondary)]',
                            )}
                          >
                            {line}
                          </div>
                        ))}
                      </pre>
                    ) : (
                      <div className="px-3 py-2 text-[11px] italic text-[var(--text-secondary)]">
                        无文本行差异
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  const commits = logQuery.data?.commits ?? [];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">
      {logQuery.isLoading ? (
        <div className="flex h-40 items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
          <span>正在加载 Git 版本历史…</span>
        </div>
      ) : logQuery.error ? (
        <div className="rounded-xl border border-[var(--danger)]/35 bg-[var(--danger-bg)]/50 p-3 text-xs text-[var(--danger)]">
          <div className="flex items-center gap-1.5 font-medium">
            <AlertCircle className="h-3.5 w-3.5" />
            <span>读取版本历史失败</span>
          </div>
          <p className="mt-1">
            {logQuery.error instanceof Error ? logQuery.error.message : '未知错误'}
          </p>
        </div>
      ) : commits.length === 0 ? (
        <div className="py-12 text-center text-xs text-[var(--text-secondary)]">
          暂无 Git 提交快照记录
        </div>
      ) : (
        <div className="space-y-2">
          {commits.map((commit) => (
            <button
              key={commit.sha}
              type="button"
              onClick={() => setSelectedSha(commit.sha)}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 text-left text-xs transition-colors hover:border-[var(--accent)]/45 hover:bg-[var(--bg-hover)]/40"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-start gap-2">
                  <GitCommitHorizontal className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                  <span className="line-clamp-2 font-medium text-[var(--text-primary)]">
                    {commit.message}
                  </span>
                </div>
                <span className="shrink-0 rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                  {commit.short_sha}
                </span>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 pl-5.5 text-[11px] text-[var(--text-secondary)]">
                <span>{formatTimestamp(commit.timestamp, 'datetime')}</span>
                <span>
                  {commit.files.length} 个可见文件
                  {commit.hidden_files_count > 0 && !directorDebugMode
                    ? ` · +${commit.hidden_files_count} 幕后`
                    : ''}
                </span>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
