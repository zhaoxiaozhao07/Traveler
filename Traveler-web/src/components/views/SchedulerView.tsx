import { useEffect, useMemo, useState } from 'react';
import {
  useIsFetching,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  Activity,
  AlertCircle,
  BellOff,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  HeartPulse,
  Layers,
  Loader2,
  MoonStar,
  Play,
  RefreshCw,
  RotateCw,
  Settings2,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  cancelJob,
  clearJobsHistory,
  getRuntimeSettings,
  listJobs,
  queryKeys,
  retryFailedJobs,
  retryJob,
  triggerCompact,
  triggerDream,
  triggerHeartbeat,
} from '@/api/endpoints';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import type {
  CardRecord,
  DreamRunResponse,
  HeartbeatTriggerResponse,
  JobErrorHistoryEntry,
  JobStatus,
  JobType,
  ScheduledJobRecord,
} from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { toast } from '@/components/common/Toast';
import {
  cn,
  cronToTime,
  formatCountdown,
  formatTimestamp,
  getInitials,
} from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

export interface SchedulerViewProps {
  cards: CardRecord[];
}

const JOB_TYPE_LABELS: Record<JobType, string> = {
  heartbeat: '主动心跳',
  dream: '夜间做梦',
  memory_extract: '记忆提取',
  compact: '上下文压缩',
};

const JOB_STATUS_META: Record<
  JobStatus,
  { label: string; badgeClass: string }
> = {
  pending: {
    label: '待执行',
    badgeClass: 'bg-[var(--accent-soft)] text-[var(--accent)]',
  },
  running: {
    label: '运行中',
    badgeClass: 'bg-[var(--warning-bg)] text-[var(--warning)]',
  },
  done: {
    label: '已完成',
    badgeClass: 'bg-[var(--success-bg)] text-[var(--success)]',
  },
  cancelled: {
    label: '已取消',
    badgeClass: 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
  },
  failed: {
    label: '失败',
    badgeClass: 'bg-[var(--danger-bg)] text-[var(--danger)]',
  },
};

const DAILY_CRON_RE = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;

function describeCronReadable(expr: string): string {
  const m = DAILY_CRON_RE.exec(expr.trim());
  if (m) {
    return `每日 ${cronToTime(expr)}`;
  }
  return expr;
}

/**
 * 查找指定角色卡及任务类型下最近一条待执行或运行中的调度任务。
 */
function findNextActiveJob(
  jobs: ScheduledJobRecord[],
  cardId: string,
  jobType: JobType,
): ScheduledJobRecord | null {
  const active = jobs.filter(
    (j) =>
      j.card_id === cardId &&
      j.job_type === jobType &&
      (j.status === 'pending' || j.status === 'running'),
  );
  if (active.length === 0) {
    return null;
  }
  active.sort((a, b) => a.run_at - b.run_at);
  return active[0];
}

/**
 * 任务与心跳总览视图：
 * - 自动每 30 秒刷新队列与全局配置，本地每秒跳动倒计时；
 * - 展示每张角色卡的主动心跳状态、做梦开关与排期，支持一键触发心跳/做梦与直达单卡设置；
 * - 底部提供可按类型与状态筛选的后台任务明细表。
 */
function extractErrorHistory(
  payload: Record<string, unknown>,
): JobErrorHistoryEntry[] {
  const raw = payload.error_history;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      attempt: typeof item.attempt === 'number' ? item.attempt : 1,
      at: typeof item.at === 'number' ? item.at : 0,
      error_type: typeof item.error_type === 'string' ? item.error_type : 'Error',
      message: typeof item.message === 'string' ? item.message : '',
    }));
}

export function SchedulerView({ cards }: SchedulerViewProps) {
  const queryClient = useQueryClient();
  const openCardSettings = useUIStore((s) => s.openCardSettings);
  const selectCard = useUIStore((s) => s.selectCard);

  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [filterType, setFilterType] = useState<JobType | ''>('');
  const [filterStatus, setFilterStatus] = useState<JobStatus | ''>('');
  const [heartbeatResults, setHeartbeatResults] = useState<
    Record<string, HeartbeatTriggerResponse>
  >({});
  const [dreamResults, setDreamResults] = useState<
    Record<string, DreamRunResponse>
  >({});
  const [busyHeartbeatCardIds, setBusyHeartbeatCardIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [busyDreamCardIds, setBusyDreamCardIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [busyCompactCardIds, setBusyCompactCardIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [busyJobIds, setBusyJobIds] = useState<Set<string>>(() => new Set());
  const [expandedJobIds, setExpandedJobIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [clearHistoryOpen, setClearHistoryOpen] = useState(false);

  const cancelJobMutation = useMutation({
    mutationFn: (jobId: string) => {
      addBusyId(setBusyJobIds, jobId);
      return cancelJob(jobId);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast.success('已取消该待执行任务');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '取消任务失败');
    },
    onSettled: (_data, _err, jobId) => {
      removeBusyId(setBusyJobIds, jobId);
    },
  });

  const clearHistoryMutation = useMutation({
    mutationFn: () => clearJobsHistory(),
    onSuccess: (res) => {
      setClearHistoryOpen(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast.success(`已清理 ${res.deleted_count} 条历史任务记录`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '清理历史任务失败');
    },
  });

  const fetchingCardsCount = useIsFetching({ queryKey: queryKeys.cards });

  // 不可变集合增删辅助，确保多卡并发触发时互不覆盖加载状态
  const addBusyId = (
    setter: React.Dispatch<React.SetStateAction<Set<string>>>,
    id: string,
  ) => {
    setter((prev) => {
      if (prev.has(id)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  const removeBusyId = (
    setter: React.Dispatch<React.SetStateAction<Set<string>>>,
    id: string,
  ) => {
    setter((prev) => {
      if (!prev.has(id)) {
        return prev;
      }
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  // 每秒跳动驱动倒计时实时刷新
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  const {
    data: jobs = [],
    isLoading: loadingJobs,
    isFetching: fetchingJobs,
    refetch: refetchJobs,
  } = useQuery({
    queryKey: queryKeys.jobs(),
    queryFn: () => listJobs(),
    refetchInterval: 30_000,
    staleTime: 10_000,
  });

  const {
    data: runtimeSettings,
    isFetching: fetchingRuntime,
    refetch: refetchRuntime,
  } = useQuery({
    queryKey: queryKeys.runtimeSettings,
    queryFn: getRuntimeSettings,
    refetchInterval: 30_000,
    staleTime: 15_000,
  });

  const defaultDreamCron = runtimeSettings?.default_dream_cron ?? '0 2 * * *';

  const cardNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of cards) {
      map.set(c.id, c.name);
    }
    return map;
  }, [cards]);

  const heartbeatMutation = useMutation({
    mutationFn: (cardId: string) => {
      addBusyId(setBusyHeartbeatCardIds, cardId);
      return triggerHeartbeat(cardId);
    },
    onSuccess: (res, cardId) => {
      setHeartbeatResults((prev) => ({ ...prev, [cardId]: res }));
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      const cardName = cardNameMap.get(cardId) ?? cardId;
      if (res.action === 'SEND') {
        toast.success(
          `「${cardName}」已发送一条主动消息${res.note ? `：${res.note}` : ''}`,
        );
      } else {
        toast.info(
          `「${cardName}」心跳决策为跳过（${res.action}）${res.note ? `：${res.note}` : ''}`,
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '触发主动消息心跳失败');
    },
    onSettled: (_data, _error, cardId) => {
      removeBusyId(setBusyHeartbeatCardIds, cardId);
    },
  });

  const dreamMutation = useMutation({
    mutationFn: (cardId: string) => {
      addBusyId(setBusyDreamCardIds, cardId);
      return triggerDream(cardId);
    },
    onSuccess: (res, cardId) => {
      setDreamResults((prev) => ({ ...prev, [cardId]: res }));
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      const cardName = cardNameMap.get(cardId) ?? cardId;
      if (res.rejected) {
        toast.error(res.warnings?.[0] ?? '记忆未通过来源校验，原始日志已保留');
      } else if (res.status === 'completed') {
        toast.success(
          `「${cardName}」做梦完成，写入 ${res.written_files?.length ?? 0} 个文件`,
        );
      } else {
        toast.info(
          `「${cardName}」做梦返回 ${res.status}${res.reason ? `：${res.reason}` : ''}`,
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '触发立即做梦失败');
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
    },
    onSettled: (_data, _error, cardId) => {
      removeBusyId(setBusyDreamCardIds, cardId);
    },
  });

  const compactMutation = useMutation({
    mutationFn: (cardId: string) => {
      addBusyId(setBusyCompactCardIds, cardId);
      return triggerCompact(cardId, true);
    },
    onSuccess: (res, cardId) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      const cardName = cardNameMap.get(cardId) ?? cardId;
      if (res.compacted && res.compaction) {
        toast.success(
          `「${cardName}」已完成上下文压缩（第 ${res.compaction.from_turn_index}-${res.compaction.to_turn_index} 轮）`,
        );
      } else {
        toast.info(`「${cardName}」当前活跃轮次较少，暂无需压缩`);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '触发上下文压缩失败');
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
    },
    onSettled: (_data, _error, cardId) => {
      removeBusyId(setBusyCompactCardIds, cardId);
    },
  });

  const retryOneMutation = useMutation({
    mutationFn: (jobId: string) => {
      addBusyId(setBusyJobIds, jobId);
      return retryJob(jobId, true);
    },
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      if (updated.status === 'done' || (updated.status === 'pending' && !updated.last_error)) {
        toast.success(`任务「${JOB_TYPE_LABELS[updated.job_type]}」已成功补跑完成`);
      } else {
        toast.warning(
          `任务「${JOB_TYPE_LABELS[updated.job_type]}」已尝试重跑，当前状态：${JOB_STATUS_META[updated.status]?.label ?? updated.status}`,
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '重试任务失败');
    },
    onSettled: (_data, _error, jobId) => {
      removeBusyId(setBusyJobIds, jobId);
    },
  });

  const retryAllFailedMutation = useMutation({
    mutationFn: () => retryFailedJobs(),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      if (res.count === 0) {
        toast.info('当前没有处于失败状态的任务');
      } else {
        toast.success(`已重新入队 ${res.count} 条失败任务，后台调度器正在立即续跑`);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '批量重试失败任务出错');
    },
  });

  const failedJobsCount = useMemo(
    () => jobs.filter((j) => j.status === 'failed').length,
    [jobs],
  );

  const toggleExpandJob = (jobId: string) => {
    setExpandedJobIds((prev) => {
      const next = new Set(prev);
      if (next.has(jobId)) {
        next.delete(jobId);
      } else {
        next.add(jobId);
      }
      return next;
    });
  };

  const filteredJobs = useMemo(() => {
    return jobs
      .filter((job) => {
        if (filterType && job.job_type !== filterType) {
          return false;
        }
        if (filterStatus && job.status !== filterStatus) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        // 待执行/运行中置顶，按最近执行时间升序；已完成/历史按更新时间降序
        const aActive = a.status === 'pending' || a.status === 'running';
        const bActive = b.status === 'pending' || b.status === 'running';
        if (aActive !== bActive) {
          return aActive ? -1 : 1;
        }
        if (aActive) {
          return a.run_at - b.run_at;
        }
        return b.updated_at - a.updated_at;
      });
  }, [jobs, filterType, filterStatus]);

  const handleRefresh = () => {
    void Promise.all([
      refetchJobs(),
      refetchRuntime(),
      queryClient.invalidateQueries({ queryKey: queryKeys.cards }),
    ]);
  };

  const isRefreshing = fetchingJobs || fetchingRuntime || fetchingCardsCount > 0;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* 顶栏 */}
      <div className="shrink-0 border-b border-[var(--border-subtle)]/80 px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
            <Activity className="h-4 w-4 text-[var(--accent)]" />
            <span>
              全局默认做梦时间：
              <strong className="ml-1 font-mono text-[var(--text-primary)]">
                {describeCronReadable(defaultDreamCron)}
              </strong>
              <span className="ml-1.5 opacity-75">（每 30 秒自动同步）</span>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {failedJobsCount > 0 && (
              <button
                type="button"
                disabled={retryAllFailedMutation.isPending}
                onClick={() => retryAllFailedMutation.mutate()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--danger)] px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {retryAllFailedMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RotateCw className="h-3.5 w-3.5" />
                )}
                重试全部失败 ({failedJobsCount})
              </button>
            )}

            <button
              type="button"
              onClick={handleRefresh}
              disabled={isRefreshing}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin')}
              />
              刷新排期
            </button>
          </div>
        </div>
      </div>

      {/* 主滚动区 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
        <div className="mx-auto max-w-7xl space-y-6">
          {/* 1. 各角色卡心跳与做梦概览卡片 */}
          <section>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                角色卡调度总览（{cards.length}）
              </h2>
            </div>

            {cards.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/40 px-6 py-10 text-center text-xs text-[var(--text-secondary)]">
                暂无角色卡，请在左侧栏扫描或添加角色卡。
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {cards.map((card) => {
                  const nextHbJob = findNextActiveJob(jobs, card.id, 'heartbeat');
                  const nextDreamJob = findNextActiveJob(jobs, card.id, 'dream');
                  const hbFused =
                    card.unread_proactive_count >= card.heartbeat_config.max_unread;

                  const effectiveDreamCron =
                    card.dream_config.cron_expr?.trim() || defaultDreamCron;
                  const isDreamOverridden = Boolean(
                    card.dream_config.cron_expr?.trim(),
                  );

                  const hbResult = heartbeatResults[card.id];
                  const dmResult = dreamResults[card.id];

                  return (
                    <div
                      key={card.id}
                      className="flex flex-col rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4"
                    >
                      {/* 卡片头部（点击头像/名称直达角色对话） */}
                      <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)]/80 pb-3">
                        <button
                          type="button"
                          onClick={() => selectCard(card.id)}
                          title={`点击前往「${card.name}」对话`}
                          className="group/title flex min-w-0 items-center gap-2.5 rounded-xl text-left transition-colors hover:opacity-90 focus:outline-none"
                        >
                          {card.avatar_media_id ? (
                            <AuthImage
                              mediaId={card.avatar_media_id}
                              alt={card.name}
                              compact
                              className="h-9 w-9 shrink-0 rounded-full border border-[var(--border-subtle)]"
                            />
                          ) : (
                            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-xs font-semibold text-[var(--accent)]">
                              {getInitials(card.name)}
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="truncate text-sm font-semibold text-[var(--text-primary)] group-hover/title:text-[var(--accent)]">
                              {card.name}
                            </div>
                            <div className="truncate font-mono text-[11px] text-[var(--text-secondary)]">
                              {card.id}
                            </div>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => openCardSettings(card.id)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                        >
                          <Settings2 className="h-3.5 w-3.5 text-[var(--accent)]" />
                          调整设置
                        </button>
                      </div>

                      {/* 双子区块：主动消息心跳 + 定时做梦 */}
                      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                        {/* 主动消息心跳 */}
                        <div className="flex flex-col justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                          <div>
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                                <HeartPulse className="h-3.5 w-3.5 text-[var(--accent)]" />
                                主动消息心跳
                              </span>
                              <span
                                className={cn(
                                  'rounded-full px-2 py-0.5 text-[10px] font-medium',
                                  card.heartbeat_config.enabled
                                    ? 'bg-[var(--success-bg)] text-[var(--success)]'
                                    : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                                )}
                              >
                                {card.heartbeat_config.enabled ? '已开启' : '未开启'}
                              </span>
                            </div>

                            <div className="mt-2.5 space-y-1.5 text-[11px] text-[var(--text-secondary)]">
                              <div className="flex items-center justify-between gap-2">
                                <span>下次触发</span>
                                <span className="font-medium text-[var(--text-primary)]">
                                  {nextHbJob
                                    ? nextHbJob.status === 'running'
                                      ? '执行中…'
                                      : formatCountdown(nextHbJob.run_at, nowSec)
                                    : card.heartbeat_config.enabled &&
                                        card.last_user_activity_at === 0
                                      ? '待首次对话激活'
                                      : '未排期'}
                                </span>
                              </div>
                              {nextHbJob && (
                                <div className="flex items-center justify-between gap-2">
                                  <span>计划时刻</span>
                                  <span className="font-mono">
                                    {formatTimestamp(nextHbJob.run_at, 'datetime')}
                                  </span>
                                </div>
                              )}
                              <div className="flex items-center justify-between gap-2">
                                <span>连续未读 / 上限</span>
                                <span
                                  className={cn(
                                    'font-mono font-medium',
                                    hbFused
                                      ? 'text-[var(--danger)]'
                                      : 'text-[var(--text-primary)]',
                                  )}
                                >
                                  {card.unread_proactive_count} /{' '}
                                  {card.heartbeat_config.max_unread}
                                  {hbFused && '（已熔断）'}
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-2">
                                <span className="inline-flex items-center gap-1">
                                  <BellOff className="h-3 w-3" />
                                  勿扰时段
                                </span>
                                <span className="font-mono">
                                  {card.heartbeat_config.quiet_start} -{' '}
                                  {card.heartbeat_config.quiet_end}
                                </span>
                              </div>
                            </div>
                          </div>

                          <button
                            type="button"
                            disabled={busyHeartbeatCardIds.has(card.id)}
                            onClick={() => heartbeatMutation.mutate(card.id)}
                            className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                          >
                            {busyHeartbeatCardIds.has(card.id) ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                            ) : (
                              <Play className="h-3.5 w-3.5 text-[var(--accent)]" />
                            )}
                            立即触发心跳
                          </button>
                        </div>

                        {/* 夜间做梦 */}
                        <div className="flex flex-col justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                          <div>
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                                <MoonStar className="h-3.5 w-3.5 text-[var(--accent)]" />
                                定时记忆做梦
                              </span>
                              <span
                                className={cn(
                                  'rounded-full px-2 py-0.5 text-[10px] font-medium',
                                  card.dream_config.enabled
                                    ? 'bg-[var(--success-bg)] text-[var(--success)]'
                                    : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                                )}
                              >
                                {card.dream_config.enabled ? '已启用' : '已关闭'}
                              </span>
                            </div>

                            <div className="mt-2.5 space-y-1.5 text-[11px] text-[var(--text-secondary)]">
                              <div className="flex items-center justify-between gap-2">
                                <span>生效时间表</span>
                                <span
                                  className="truncate font-medium text-[var(--text-primary)]"
                                  title={effectiveDreamCron}
                                >
                                  {describeCronReadable(effectiveDreamCron)}
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-2">
                                <span>策略来源</span>
                                <span
                                  className={cn(
                                    'rounded px-1.5 py-0.5 text-[10px]',
                                    isDreamOverridden
                                      ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                                      : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                                  )}
                                >
                                  {isDreamOverridden ? '单卡覆写' : '继承全局'}
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-2">
                                <span>下次排期</span>
                                <span className="font-medium text-[var(--text-primary)]">
                                  {nextDreamJob
                                    ? nextDreamJob.status === 'running'
                                      ? '执行中…'
                                      : formatCountdown(nextDreamJob.run_at, nowSec)
                                    : card.dream_config.enabled
                                      ? '未排期'
                                      : '已关闭定时'}
                                </span>
                              </div>
                              {nextDreamJob && (
                                <div className="flex items-center justify-between gap-2">
                                  <span>计划时刻</span>
                                  <span className="font-mono">
                                    {formatTimestamp(nextDreamJob.run_at, 'datetime')}
                                  </span>
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="mt-3 grid grid-cols-2 gap-2">
                            <button
                              type="button"
                              disabled={busyDreamCardIds.has(card.id)}
                              onClick={() => dreamMutation.mutate(card.id)}
                              className="inline-flex items-center justify-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                            >
                              {busyDreamCardIds.has(card.id) ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                              ) : (
                                <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                              )}
                              立即做梦
                            </button>
                            <button
                              type="button"
                              disabled={busyCompactCardIds.has(card.id)}
                              onClick={() => compactMutation.mutate(card.id)}
                              className="inline-flex items-center justify-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                            >
                              {busyCompactCardIds.has(card.id) ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                              ) : (
                                <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
                              )}
                              立即压缩
                            </button>
                          </div>
                        </div>
                      </div>

                      {/* 本次手动触发反馈条 */}
                      {hbResult && (
                        <div className="mt-2.5 flex flex-wrap items-start gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11px]">
                          <span
                            className={cn(
                              'shrink-0 rounded-full px-2 py-0.5 font-mono font-semibold',
                              hbResult.action === 'SEND'
                                ? 'bg-[var(--success-bg)] text-[var(--success)]'
                                : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                            )}
                          >
                            心跳 · {hbResult.action}
                          </span>
                          <span className="min-w-0 flex-1 leading-relaxed text-[var(--text-secondary)]">
                            {hbResult.note || '已完成一次心跳决策评估'}
                            {hbResult.request_image ? '（已附带生图请求）' : ''}
                          </span>
                        </div>
                      )}

                      {dmResult && (
                        <div className="mt-2 flex flex-wrap items-start gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11px]">
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-medium text-[var(--accent)]">
                            <CheckCircle2 className="h-3 w-3" />
                            做梦 · {dmResult.status}
                          </span>
                          <span className="min-w-0 flex-1 leading-relaxed text-[var(--text-secondary)]">
                            {dmResult.status === 'completed'
                              ? `写入 ${dmResult.written_files?.length ?? 0} 个记忆文件${dmResult.commit_sha ? `（Git ${dmResult.commit_sha.slice(0, 7)}）` : ''}`
                              : dmResult.reason || '做梦任务已返回'}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 2. 后台任务队列明细表 */}
          <section>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2">
                <Clock className="h-4 w-4 text-[var(--accent)]" />
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  后台调度任务队列（{filteredJobs.length}）
                </h2>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="按任务类型筛选"
                  value={filterType}
                  onChange={(e) => setFilterType(e.target.value as JobType | '')}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                >
                  <option value="">全部类型</option>
                  {(Object.keys(JOB_TYPE_LABELS) as JobType[]).map((jt) => (
                    <option key={jt} value={jt}>
                      {JOB_TYPE_LABELS[jt]}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="按任务状态筛选"
                  value={filterStatus}
                  onChange={(e) =>
                    setFilterStatus(e.target.value as JobStatus | '')
                  }
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                >
                  <option value="">全部状态</option>
                  {(Object.keys(JOB_STATUS_META) as JobStatus[]).map((st) => (
                    <option key={st} value={st}>
                      {JOB_STATUS_META[st].label}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={() => setClearHistoryOpen(true)}
                  className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--danger)]/40 hover:text-[var(--danger)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>清理历史</span>
                </button>
              </div>
            </div>

            <div className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              {loadingJobs ? (
                <div className="space-y-2 p-4">
                  {[1, 2, 3, 4].map((i) => (
                    <div
                      key={i}
                      className="h-10 animate-pulse rounded-lg bg-[var(--bg-surface-subtle)]"
                    />
                  ))}
                </div>
              ) : filteredJobs.length === 0 ? (
                <div className="px-6 py-12 text-center text-xs text-[var(--text-secondary)]">
                  当前筛选条件下暂无后台任务记录
                </div>
              ) : (
                <>
                  {/* 桌面端（>=768px）：7 列调度明细表 */}
                  <div className="hidden overflow-x-auto md:block">
                    <table className="hidden w-full border-collapse text-left text-xs md:table">
                      <thead>
                        <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]">
                          <th className="px-4 py-2.5 font-medium">任务类型</th>
                          <th className="px-4 py-2.5 font-medium">所属角色</th>
                          <th className="px-4 py-2.5 font-medium">计划执行时间</th>
                          <th className="px-4 py-2.5 font-medium">状态与重试</th>
                          <th className="px-4 py-2.5 font-medium">Cron / 失败记录</th>
                          <th className="px-4 py-2.5 font-medium">最近更新</th>
                          <th className="px-4 py-2.5 text-right font-medium">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subtle)]/70">
                        {filteredJobs.map((job) => {
                          const statusMeta = JOB_STATUS_META[job.status];
                          const cardLabel = job.card_id
                            ? cardNameMap.get(job.card_id) ?? job.card_id
                            : '系统全局';
                          const errorHistory = extractErrorHistory(job.payload);
                          const retryCount =
                            typeof job.payload.retry_count === 'number'
                              ? job.payload.retry_count
                              : 0;
                          const needsCatchup = Boolean(job.payload.needs_catchup);
                          const isManualRecovery = Boolean(
                            job.payload.manual_recovery,
                          );
                          const isExpanded = expandedJobIds.has(job.id);
                          const isBusyJob = busyJobIds.has(job.id);
                          const canRetry =
                            job.status === 'failed' ||
                            job.status === 'cancelled' ||
                            job.status === 'pending';

                          return (
                            <tr
                              key={job.id}
                              className="transition-colors hover:bg-[var(--bg-hover)]/45"
                            >
                              <td className="whitespace-nowrap px-4 py-3 font-medium text-[var(--text-primary)]">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span>
                                    {JOB_TYPE_LABELS[job.job_type] ?? job.job_type}
                                  </span>
                                  {isManualRecovery && (
                                    <span className="rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                                      补偿续跑
                                    </span>
                                  )}
                                  {needsCatchup && (
                                    <span className="rounded bg-[var(--danger-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--danger)]">
                                      待补跑
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="whitespace-nowrap px-4 py-3 text-[var(--text-primary)]">
                                {cardLabel}
                              </td>
                              <td className="whitespace-nowrap px-4 py-3">
                                <div className="font-mono text-[var(--text-primary)]">
                                  {formatTimestamp(job.run_at, 'datetime')}
                                </div>
                                {job.status === 'pending' && (
                                  <div className="text-[11px] text-[var(--accent)]">
                                    {formatCountdown(job.run_at, nowSec)}
                                  </div>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-4 py-3">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className={cn(
                                      'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
                                      statusMeta.badgeClass,
                                    )}
                                  >
                                    {statusMeta.label}
                                  </span>
                                  {retryCount > 0 && (
                                    <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                      已重试 {retryCount} 次
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="max-w-sm px-4 py-3">
                                {job.last_error || errorHistory.length > 0 ? (
                                  <div className="space-y-1.5">
                                    {job.cron_expr && (
                                      <div>
                                        <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                                          {job.cron_expr}
                                        </span>
                                      </div>
                                    )}
                                    {job.last_error && (
                                      <div
                                        title={job.last_error}
                                        className="flex items-start gap-1 text-[var(--danger)]"
                                      >
                                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                        <span className="line-clamp-2 break-words">
                                          {job.last_error}
                                        </span>
                                      </div>
                                    )}
                                    {errorHistory.length > 0 && (
                                      <div>
                                        <button
                                          type="button"
                                          onClick={() => toggleExpandJob(job.id)}
                                          className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent)] hover:underline"
                                        >
                                          {isExpanded ? (
                                            <ChevronDown className="h-3 w-3" />
                                          ) : (
                                            <ChevronRight className="h-3 w-3" />
                                          )}
                                          失败审计记录（{errorHistory.length} 次）
                                        </button>
                                        {isExpanded && (
                                          <div className="mt-1.5 max-h-36 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-2 font-mono text-[10px]">
                                            {errorHistory.map((entry, idx) => (
                                              <div
                                                key={`${job.id}-err-${idx}`}
                                                className="border-b border-[var(--border-subtle)]/50 pb-1 last:border-none last:pb-0"
                                              >
                                                <span className="text-[var(--text-secondary)]">
                                                  #{entry.attempt} ·{' '}
                                                  {entry.at
                                                    ? formatTimestamp(
                                                        entry.at,
                                                        'datetime',
                                                      )
                                                    : '-'}
                                                </span>
                                                <div className="break-all text-[var(--danger)]">
                                                  [{entry.error_type}]{' '}
                                                  {entry.message}
                                                </div>
                                              </div>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                ) : job.cron_expr ? (
                                  <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                                    {job.cron_expr}
                                  </span>
                                ) : (
                                  <span className="text-[var(--text-secondary)]/70">
                                    单次排期
                                  </span>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-4 py-3 font-mono text-[11px] text-[var(--text-secondary)]">
                                {formatTimestamp(job.updated_at, 'relative')}
                              </td>
                              <td className="whitespace-nowrap px-4 py-3 text-right">
                                {canRetry ? (
                                  <div className="inline-flex items-center justify-end gap-1.5">
                                    {job.status === 'pending' && (
                                      <button
                                        type="button"
                                        disabled={isBusyJob}
                                        onClick={() => cancelJobMutation.mutate(job.id)}
                                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--danger)]/45 hover:text-[var(--danger)] disabled:opacity-50"
                                      >
                                        <XCircle className="h-3 w-3" />
                                        取消
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={isBusyJob}
                                      onClick={() => retryOneMutation.mutate(job.id)}
                                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
                                    >
                                      {isBusyJob ? (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      ) : (
                                        <RotateCw className="h-3 w-3" />
                                      )}
                                      {job.status === 'failed'
                                        ? '立即重试'
                                        : '立即执行'}
                                    </button>
                                  </div>
                                ) : (
                                  <span className="text-[11px] text-[var(--text-secondary)]/60">
                                    -
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {/* 移动端（<768px）：降级为响应式任务卡片列表 */}
                  <div className="divide-y divide-[var(--border-subtle)]/70 md:hidden">
                    {filteredJobs.map((job) => {
                      const statusMeta = JOB_STATUS_META[job.status];
                      const cardLabel = job.card_id
                        ? cardNameMap.get(job.card_id) ?? job.card_id
                        : '系统全局';
                      const errorHistory = extractErrorHistory(job.payload);
                      const retryCount =
                        typeof job.payload.retry_count === 'number'
                          ? job.payload.retry_count
                          : 0;
                      const needsCatchup = Boolean(job.payload.needs_catchup);
                      const isManualRecovery = Boolean(
                        job.payload.manual_recovery,
                      );
                      const isExpanded = expandedJobIds.has(job.id);
                      const isBusyJob = busyJobIds.has(job.id);
                      const canRetry =
                        job.status === 'failed' ||
                        job.status === 'cancelled' ||
                        job.status === 'pending';

                      return (
                        <article
                          key={`${job.id}-card`}
                          className="space-y-2.5 p-3.5 text-xs"
                        >
                          {/* 顶部：任务类型、所属角色与状态徽标 */}
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5 font-medium text-[var(--text-primary)]">
                                <span>
                                  {JOB_TYPE_LABELS[job.job_type] ?? job.job_type}
                                </span>
                                {isManualRecovery && (
                                  <span className="rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                                    补偿续跑
                                  </span>
                                )}
                                {needsCatchup && (
                                  <span className="rounded bg-[var(--danger-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--danger)]">
                                    待补跑
                                  </span>
                                )}
                              </div>
                              <div className="truncate text-[11px] text-[var(--text-secondary)]">
                                所属角色：{cardLabel}
                              </div>
                            </div>

                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                              <span
                                className={cn(
                                  'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
                                  statusMeta.badgeClass,
                                )}
                              >
                                {statusMeta.label}
                              </span>
                              {retryCount > 0 && (
                                <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                  已重试 {retryCount} 次
                                </span>
                              )}
                            </div>
                          </div>

                          {/* 时间与排期信息 */}
                          <div className="grid grid-cols-2 gap-2 rounded-xl border border-[var(--border-subtle)]/70 bg-[var(--bg-surface-subtle)]/60 p-2.5 text-[11px]">
                            <div>
                              <div className="text-[var(--text-secondary)]">
                                计划执行时间
                              </div>
                              <div className="mt-0.5 font-mono text-[var(--text-primary)]">
                                {formatTimestamp(job.run_at, 'datetime')}
                              </div>
                              {job.status === 'pending' && (
                                <div className="text-[var(--accent)]">
                                  {formatCountdown(job.run_at, nowSec)}
                                </div>
                              )}
                            </div>
                            <div className="text-right">
                              <div className="text-[var(--text-secondary)]">
                                最近更新
                              </div>
                              <div className="mt-0.5 font-mono text-[var(--text-primary)]">
                                {formatTimestamp(job.updated_at, 'relative')}
                              </div>
                              <div className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                {job.cron_expr ? job.cron_expr : '单次排期'}
                              </div>
                            </div>
                          </div>

                          {/* 错误信息与失败审计记录 */}
                          {(job.last_error || errorHistory.length > 0) && (
                            <div className="space-y-1.5">
                              {job.last_error && (
                                <div
                                  title={job.last_error}
                                  className="flex items-start gap-1 text-[11px] text-[var(--danger)]"
                                >
                                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                  <span className="break-words">
                                    {job.last_error}
                                  </span>
                                </div>
                              )}
                              {errorHistory.length > 0 && (
                                <div>
                                  <button
                                    type="button"
                                    onClick={() => toggleExpandJob(job.id)}
                                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent)] hover:underline"
                                  >
                                    {isExpanded ? (
                                      <ChevronDown className="h-3 w-3" />
                                    ) : (
                                      <ChevronRight className="h-3 w-3" />
                                    )}
                                    失败审计记录（{errorHistory.length} 次）
                                  </button>
                                  {isExpanded && (
                                    <div className="mt-1.5 max-h-36 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-2 font-mono text-[10px]">
                                      {errorHistory.map((entry, idx) => (
                                        <div
                                          key={`${job.id}-card-err-${idx}`}
                                          className="border-b border-[var(--border-subtle)]/50 pb-1 last:border-none last:pb-0"
                                        >
                                          <span className="text-[var(--text-secondary)]">
                                            #{entry.attempt} ·{' '}
                                            {entry.at
                                              ? formatTimestamp(
                                                  entry.at,
                                                  'datetime',
                                                )
                                              : '-'}
                                          </span>
                                          <div className="break-all text-[var(--danger)]">
                                            [{entry.error_type}] {entry.message}
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          )}

                          {/* 操作按钮 */}
                          {canRetry && (
                            <div className="flex justify-end gap-2 pt-0.5">
                              {job.status === 'pending' && (
                                <button
                                  type="button"
                                  disabled={isBusyJob}
                                  onClick={() => cancelJobMutation.mutate(job.id)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--danger)]/45 hover:text-[var(--danger)] disabled:opacity-50"
                                >
                                  <XCircle className="h-3 w-3" />
                                  取消
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={isBusyJob}
                                onClick={() => retryOneMutation.mutate(job.id)}
                                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
                              >
                                {isBusyJob ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <RotateCw className="h-3 w-3" />
                                )}
                                {job.status === 'failed'
                                  ? '立即重试'
                                  : '立即执行'}
                              </button>
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </section>
        </div>
      </div>

      <ConfirmDialog
        open={clearHistoryOpen}
        onOpenChange={(open) => {
          if (!open && !clearHistoryMutation.isPending) {
            setClearHistoryOpen(false);
          }
        }}
        variant="danger"
        title="确认清理历史调度任务？"
        description="将清理所有已完成、已取消和失败的历史调度任务记录，不影响当前待执行（pending）与运行中的任务。"
        confirmText="确认清理"
        cancelText="取消"
        loading={clearHistoryMutation.isPending}
        onConfirm={() => clearHistoryMutation.mutate()}
      />
    </div>
  );
}
