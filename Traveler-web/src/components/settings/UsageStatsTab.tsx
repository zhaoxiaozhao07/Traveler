import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  BarChart3,
  Coins,
  Cpu,
  Layers,
  Loader2,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { getUsageStats, queryKeys } from '@/api/endpoints';
import { cn, formatCostUsd, formatTokenCount } from '@/lib/utils';

const DAY_RANGE_OPTIONS: ReadonlyArray<{ days: number; label: string }> = [
  { days: 7, label: '近 7 天' },
  { days: 30, label: '近 30 天' },
  { days: 90, label: '近 90 天' },
  { days: 0, label: '全部时间' },
];

/**
 * 全局设置 -> 用量统计看板：
 * 展示所选时间范围内的总轮次、输入/输出/缓存命中 Token 与估算 USD 费用，
 * 以及按日期、角色卡和模型维度的明细排行。
 */
export function UsageStatsTab() {
  const [days, setDays] = useState<number>(30);

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: queryKeys.usageStats({ days }),
    queryFn: () => getUsageStats({ days }),
    staleTime: 20_000,
  });

  const summary = data?.summary;
  const byDay = data?.by_day ?? [];
  const byCard = data?.by_card ?? [];
  const byModel = data?.by_model ?? [];
  const maxDayTokens = byDay.reduce((m, d) => Math.max(m, d.total_tokens), 1);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-[var(--text-primary)]">
            Token 用量与费用统计
          </h3>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            基于已完成对话轮次统计的真实输入、输出、缓存命中与估算费用汇总。
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-0.5">
            {DAY_RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.days}
                type="button"
                onClick={() => setDays(opt.days)}
                className={cn(
                  'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors',
                  days === opt.days
                    ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-2xs'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={isFetching}
            onClick={() => void refetch()}
            aria-label="刷新统计数据"
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} />
          </button>
        </div>
      </div>

      {error ? (
        <div className="rounded-xl border border-[var(--danger)]/35 bg-[var(--danger-bg)]/50 p-4 text-xs text-[var(--danger)]">
          加载用量统计失败：{error instanceof Error ? error.message : '未知错误'}
        </div>
      ) : isLoading || !summary ? (
        <div className="flex h-44 items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
          <span>正在聚合统计数据…</span>
        </div>
      ) : (
        <>
          {/* 核心指标摘要卡片 */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5">
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>已完成轮次</span>
              </div>
              <div className="mt-1.5 font-mono text-lg font-semibold text-[var(--text-primary)]">
                {summary.total_turns}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                推理 {formatTokenCount(summary.reasoning_tokens)}
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5">
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                <BarChart3 className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>总消耗 Token</span>
              </div>
              <div className="mt-1.5 font-mono text-lg font-semibold text-[var(--text-primary)]">
                {formatTokenCount(summary.total_tokens)}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                入 {formatTokenCount(summary.input_tokens)} · 出{' '}
                {formatTokenCount(summary.output_tokens)}
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5">
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                <Sparkles className="h-3.5 w-3.5 text-[var(--success)]" />
                <span>前缀缓存命中</span>
              </div>
              <div className="mt-1.5 font-mono text-lg font-semibold text-[var(--success)]">
                {Math.round(summary.cache_hit_rate * 100)}%
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                命中 {formatTokenCount(summary.cache_read_tokens)}
              </div>
            </div>

            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5">
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                <Coins className="h-3.5 w-3.5 text-[var(--director-warn)]" />
                <span>估算总费用</span>
              </div>
              <div className="mt-1.5 font-mono text-lg font-semibold text-[var(--director-warn)]">
                {formatCostUsd(summary.total_cost_usd)}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                按模型配置单价估算
              </div>
            </div>
          </div>

          {/* 按日趋势分布 */}
          {byDay.length > 0 && (
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
              <h4 className="mb-3 text-xs font-semibold text-[var(--text-primary)]">
                每日 Token 趋势（最近 {byDay.length} 个活跃日）
              </h4>
              <div className="space-y-2">
                {byDay.slice(-14).map((d) => {
                  const pct = Math.max(4, Math.round((d.total_tokens / maxDayTokens) * 100));
                  return (
                    <div key={d.date} className="flex items-center gap-3 text-xs">
                      <span className="w-20 shrink-0 font-mono text-[11px] text-[var(--text-secondary)]">
                        {d.date}
                      </span>
                      <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-[var(--bg-surface-subtle)]">
                        <div
                          className="h-full rounded-full bg-[var(--accent)] transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="w-24 shrink-0 text-right font-mono text-[11px] text-[var(--text-primary)]">
                        {formatTokenCount(d.total_tokens)}
                      </span>
                      <span className="hidden w-16 shrink-0 text-right font-mono text-[11px] text-[var(--text-secondary)] sm:inline">
                        {formatCostUsd(d.total_cost_usd)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* 按角色卡与按模型明细 */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
              <h4 className="mb-2.5 text-xs font-semibold text-[var(--text-primary)]">
                按角色卡消耗排行 ({byCard.length})
              </h4>
              {byCard.length === 0 ? (
                <p className="py-6 text-center text-xs text-[var(--text-secondary)]">
                  暂无角色卡用量记录
                </p>
              ) : (
                <div className="divide-y divide-[var(--border-subtle)]/70">
                  {byCard.map((row) => (
                    <div
                      key={row.card_id}
                      className="flex items-center justify-between gap-2 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--text-primary)]">
                          {row.card_name}
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {row.turns} 轮 · 缓存 {formatTokenCount(row.cache_read_tokens)}
                        </div>
                      </div>
                      <div className="shrink-0 text-right font-mono">
                        <div className="text-[var(--text-primary)]">
                          {formatTokenCount(row.total_tokens)}
                        </div>
                        <div className="text-[11px] text-[var(--director-warn)]">
                          {formatCostUsd(row.total_cost_usd)}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
              <h4 className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>按模型消耗分布 ({byModel.length})</span>
              </h4>
              {byModel.length === 0 ? (
                <p className="py-6 text-center text-xs text-[var(--text-secondary)]">
                  暂无模型用量记录
                </p>
              ) : (
                <div className="divide-y divide-[var(--border-subtle)]/70">
                  {byModel.map((row) => (
                    <div
                      key={row.model_id}
                      className="flex items-center justify-between gap-2 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                          {row.model_id}
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)]">
                          {row.turns} 次调用
                        </div>
                      </div>
                      <div className="shrink-0 text-right font-mono">
                        <div className="text-[var(--text-primary)]">
                          {formatTokenCount(row.total_tokens)}
                        </div>
                        <div className="text-[11px] text-[var(--director-warn)]">
                          {formatCostUsd(row.total_cost_usd)}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
