/**
 * 任务与心跳总览视图（src/app/(drawer)/scheduler.tsx）。
 * 100% 对齐 Traveler-web/src/components/views/SchedulerView.tsx 与移动端开发手册 4.6 节：
 * - 上半区：各角色卡心跳与做梦运行态卡片（启用态、距下次触发倒计时、勿扰时段、未读熔断水位），
 *   提供「立即触发心跳 (triggerHeartbeat)」「立即做梦」「立即压缩」快捷操作；
 * - 下半区：scheduled_jobs 持久化任务流水（按任务类型与状态筛选），失败任务高亮展示 last_error 与失败审计历史，
 *   提供单条「立即重试 (retryJob)」及顶部「批量重试全部失败任务 (retryFailedJobs)」。
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { DrawerActions, useNavigation } from '@react-navigation/native';
import { useRouter, type Href } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
  Menu,
  MoonStar,
  Play,
  RefreshCw,
  RotateCw,
  Settings2,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react-native';
import {
  cancelJob,
  clearJobsHistory,
  getRuntimeSettings,
  listCards,
  listJobs,
  queryKeys,
  retryFailedJobs,
  retryJob,
  triggerCompact,
  triggerDream,
  triggerHeartbeat,
} from '@/api/endpoints';
import type {
  DreamRunResponse,
  HeartbeatTriggerResponse,
  JobErrorHistoryEntry,
  JobStatus,
  JobType,
  ScheduledJobRecord,
} from '@/api/types';
import {
  AuthImage,
  ConfirmDialog,
  LoadingSpinner,
  toast,
} from '@/components/common';
import {
  EmptyState,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
  type PillBadgeTone,
} from '@/components/ui';
import {
  cronToTime,
  formatCountdown,
  formatTimestamp,
} from '@/lib/utils';
import * as Haptics from 'expo-haptics';
import { useUIStore } from '@/stores/useUIStore';
import { useTheme } from '@/theme';

const JOB_TYPE_LABELS: Record<JobType, string> = {
  heartbeat: '主动心跳',
  dream: '夜间做梦',
  memory_extract: '记忆提取',
  compact: '上下文压缩',
};

const JOB_STATUS_META: Record<JobStatus, { label: string; tone: PillBadgeTone }> =
  {
    pending: { label: '待执行', tone: 'accent' },
    running: { label: '运行中', tone: 'warn' },
    done: { label: '已完成', tone: 'online' },
    cancelled: { label: '已取消', tone: 'neutral' },
    failed: { label: '失败', tone: 'danger' },
  };

const DAILY_CRON_RE = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;

function describeCronReadable(expr: string): string {
  if (DAILY_CRON_RE.test(expr.trim())) {
    return `每日 ${cronToTime(expr)}`;
  }
  return expr;
}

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

function extractErrorHistory(
  payload: Record<string, unknown>,
): JobErrorHistoryEntry[] {
  const raw = payload.error_history;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter((item): item is Record<string, unknown> =>
      Boolean(item && typeof item === 'object'),
    )
    .map((item) => ({
      attempt: typeof item.attempt === 'number' ? item.attempt : 1,
      at: typeof item.at === 'number' ? item.at : 0,
      error_type: typeof item.error_type === 'string' ? item.error_type : 'Error',
      message: typeof item.message === 'string' ? item.message : '',
    }));
}

export default function SchedulerScreen() {
  const { colors, radii, touchTarget } = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const router = useRouter();
  const queryClient = useQueryClient();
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
  const [busyHeartbeatIds, setBusyHeartbeatIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [busyDreamIds, setBusyDreamIds] = useState<Set<string>>(() => new Set());
  const [busyCompactIds, setBusyCompactIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [busyJobIds, setBusyJobIds] = useState<Set<string>>(() => new Set());
  const [busyCancelIds, setBusyCancelIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [clearHistoryConfirmOpen, setClearHistoryConfirmOpen] = useState(false);
  const [expandedJobIds, setExpandedJobIds] = useState<Set<string>>(
    () => new Set(),
  );

  useEffect(() => {
    const timer = setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const addBusy = (
    setter: React.Dispatch<React.SetStateAction<Set<string>>>,
    id: string,
  ) => {
    setter((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  const removeBusy = (
    setter: React.Dispatch<React.SetStateAction<Set<string>>>,
    id: string,
  ) => {
    setter((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  const {
    data: cards = [],
    isFetching: fetchingCards,
    refetch: refetchCards,
  } = useQuery({
    queryKey: queryKeys.cards,
    queryFn: listCards,
    staleTime: 15_000,
  });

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
      addBusy(setBusyHeartbeatIds, cardId);
      return triggerHeartbeat(cardId);
    },
    onSuccess: (res, cardId) => {
      setHeartbeatResults((prev) => ({ ...prev, [cardId]: res }));
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      const cardName = cardNameMap.get(cardId) ?? cardId;
      if (res.action === 'SEND') {
        toast.success(
          `「${cardName}」已发送主动消息${res.note ? `：${res.note}` : ''}`,
        );
      } else {
        toast.info(
          `「${cardName}」心跳决策为 ${res.action}${res.note ? `：${res.note}` : ''}`,
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '触发主动心跳失败');
    },
    onSettled: (_d, _e, cardId) => {
      removeBusy(setBusyHeartbeatIds, cardId);
    },
  });

  const dreamMutation = useMutation({
    mutationFn: (cardId: string) => {
      addBusy(setBusyDreamIds, cardId);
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
      toast.error(err instanceof Error ? err.message : '触发做梦失败');
    },
    onSettled: (_d, _e, cardId) => {
      removeBusy(setBusyDreamIds, cardId);
    },
  });

  const compactMutation = useMutation({
    mutationFn: (cardId: string) => {
      addBusy(setBusyCompactIds, cardId);
      return triggerCompact(cardId, true);
    },
    onSuccess: (res, cardId) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      const cardName = cardNameMap.get(cardId) ?? cardId;
      if (res.compacted && res.compaction) {
        toast.success(
          `「${cardName}」上下文压缩完成（第 ${res.compaction.from_turn_index}-${res.compaction.to_turn_index} 轮）`,
        );
      } else {
        toast.info(`「${cardName}」当前活跃轮次较少，暂无需压缩`);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '触发上下文压缩失败');
    },
    onSettled: (_d, _e, cardId) => {
      removeBusy(setBusyCompactIds, cardId);
    },
  });

  const retryOneMutation = useMutation({
    mutationFn: (jobId: string) => {
      addBusy(setBusyJobIds, jobId);
      return retryJob(jobId, true);
    },
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      if (
        updated.status === 'done' ||
        (updated.status === 'pending' && !updated.last_error)
      ) {
        toast.success(
          `任务「${JOB_TYPE_LABELS[updated.job_type] ?? updated.job_type}」已补跑完成`,
        );
      } else {
        toast.warn(
          `任务已尝试重跑，当前状态：${JOB_STATUS_META[updated.status]?.label ?? updated.status}`,
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '重试任务失败');
    },
    onSettled: (_d, _e, jobId) => {
      removeBusy(setBusyJobIds, jobId);
    },
  });

  const retryAllFailedMutation = useMutation({
    mutationFn: () => retryFailedJobs(),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      if (res.count === 0) {
        toast.info('当前没有处于失败状态的任务');
      } else {
        toast.success(`已重新入队 ${res.count} 条失败任务，后台调度器正在续跑`);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '批量重试失败任务出错');
    },
  });

  const cancelOneMutation = useMutation({
    mutationFn: (jobId: string) => {
      addBusy(setBusyCancelIds, jobId);
      return cancelJob(jobId);
    },
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast.success(
        `已取消待执行任务「${JOB_TYPE_LABELS[updated.job_type] ?? updated.job_type}」`,
      );
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '取消任务失败');
    },
    onSettled: (_d, _e, jobId) => {
      removeBusy(setBusyCancelIds, jobId);
    },
  });

  const clearHistoryMutation = useMutation({
    mutationFn: () => clearJobsHistory(),
    onSuccess: (res) => {
      setClearHistoryConfirmOpen(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast.success(`已清理 ${res.deleted_count} 条终态历史任务记录`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '清理任务历史失败');
    },
  });

  const failedJobsCount = useMemo(
    () => jobs.filter((j) => j.status === 'failed').length,
    [jobs],
  );
  const finishedJobsCount = useMemo(
    () =>
      jobs.filter(
        (j) =>
          j.status === 'done' ||
          j.status === 'cancelled' ||
          j.status === 'failed',
      ).length,
    [jobs],
  );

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

  const isRefreshing = fetchingJobs || fetchingRuntime || fetchingCards;

  const handleRefreshAll = () => {
    void Promise.all([refetchJobs(), refetchRuntime(), refetchCards()]);
  };

  const handleOpenMenu = () => {
    try {
      navigation.dispatch(DrawerActions.openDrawer());
    } catch {
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/(drawer)' as Href);
      }
    }
  };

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

  return (
    <View
      testID="scheduler-screen"
      style={[styles.screen, { backgroundColor: colors.background }]}
    >
      {/* 顶部安全区标题栏 */}
      <View
        style={[
          styles.topBar,
          {
            paddingTop: insets.top + 8,
            borderBottomColor: colors.borderSubtle,
            backgroundColor: colors.background,
          },
        ]}
      >
        <Pressable
          testID="scheduler-menu-btn"
          accessibilityRole="button"
          accessibilityLabel="打开导航菜单"
          hitSlop={touchTarget.hitSlop}
          onPress={handleOpenMenu}
          style={({ pressed }) => [
            styles.iconBtn,
            {
              backgroundColor: pressed ? colors.surfaceActive : 'transparent',
              borderRadius: radii.pill,
            },
          ]}
        >
          <Menu size={20} color={colors.foreground} />
        </Pressable>

        <View style={styles.titleBox}>
          <Text style={[styles.headerTitle, { color: colors.foreground }]}>
            任务与心跳总览
          </Text>
          <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
            全局默认做梦：{describeCronReadable(defaultDreamCron)}
          </Text>
        </View>

        <Pressable
          testID="scheduler-refresh-btn"
          accessibilityRole="button"
          accessibilityLabel="刷新任务与排期"
          hitSlop={touchTarget.hitSlop}
          disabled={isRefreshing}
          onPress={handleRefreshAll}
          style={({ pressed }) => [
            styles.iconBtn,
            {
              backgroundColor: pressed ? colors.surfaceActive : colors.sidebar,
              borderRadius: radii.pill,
              opacity: isRefreshing ? 0.55 : 1,
            },
          ]}
        >
          {isRefreshing ? (
            <ActivityIndicator size="small" color={colors.accent} />
          ) : (
            <RefreshCw size={16} color={colors.foregroundMuted} />
          )}
        </Pressable>
      </View>

      {/* 顶部批量重试全部失败任务横幅栏 */}
      <View
        style={[
          styles.summaryBar,
          {
            backgroundColor: colors.card,
            borderBottomColor: colors.borderSubtle,
          },
        ]}
      >
        <View style={styles.inlineRow}>
          <Activity size={14} color={colors.accent} />
          <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
            总任务{' '}
            <Text style={{ fontWeight: '700', color: colors.foreground }}>
              {jobs.length}
            </Text>
            {' · '}失败{' '}
            <Text
              style={{
                fontWeight: '700',
                color:
                  failedJobsCount > 0 ? colors.danger : colors.foreground,
              }}
            >
              {failedJobsCount}
            </Text>
          </Text>
        </View>

        <PrimaryButton
          testID="scheduler-retry-all-btn"
          label={
            failedJobsCount > 0
              ? `批量重试失败 (${failedJobsCount})`
              : '批量重试全部失败任务'
          }
          variant={failedJobsCount > 0 ? 'danger' : 'secondary'}
          size="sm"
          loading={retryAllFailedMutation.isPending}
          disabled={failedJobsCount === 0}
          icon={
            <RotateCw
              size={13}
              color={failedJobsCount > 0 ? '#FFFFFF' : colors.foregroundMuted}
            />
          }
          onPress={() => retryAllFailedMutation.mutate()}
        />
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={handleRefreshAll}
            tintColor={colors.accent}
          />
        }
      >
        {/* 上半区：各角色卡心跳与做梦运行态卡片 */}
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            角色卡心跳与做梦运行态（{cards.length}）
          </Text>

          {cards.length === 0 ? (
            <EmptyState
              title="暂无角色卡"
              description="请先在侧边栏扫描或创建角色卡。"
            />
          ) : (
            <View style={{ gap: 12 }}>
              {cards.map((card) => {
                const nextHb = findNextActiveJob(jobs, card.id, 'heartbeat');
                const nextDream = findNextActiveJob(jobs, card.id, 'dream');
                const hbFused =
                  card.unread_proactive_count >= card.heartbeat_config.max_unread;
                const effectiveDreamCron =
                  card.dream_config.cron_expr?.trim() || defaultDreamCron;
                const isDreamOverridden = Boolean(
                  card.dream_config.cron_expr?.trim(),
                );
                const hbRes = heartbeatResults[card.id];
                const dmRes = dreamResults[card.id];

                return (
                  <SurfaceCard
                    key={card.id}
                    testID={`scheduler-card-${card.id}`}
                    variant="card"
                    style={{ gap: 10 }}
                  >
                    {/* 角色头（点击直达角色对话） */}
                    <View style={styles.cardHeader}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`前往与 ${card.name} 对话`}
                        onPress={() => {
                          void Haptics.selectionAsync().catch(() => {});
                          selectCard(card.id);
                          router.navigate('/(drawer)' as Href);
                        }}
                        style={({ pressed }) => [
                          styles.cardIdentity,
                          { opacity: pressed ? 0.72 : 1 },
                        ]}
                      >
                        <AuthImage
                          mediaId={card.avatar_media_id}
                          fallbackText={card.name}
                          borderRadius={18}
                          style={{ width: 36, height: 36 }}
                        />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 14.5,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            {card.name}
                          </Text>
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 11,
                              fontFamily: 'monospace',
                              color: colors.foregroundMuted,
                            }}
                          >
                            {card.id}
                          </Text>
                        </View>
                      </Pressable>

                      <Pressable
                        onPress={() =>
                          router.push(
                            `/(drawer)/card-settings/${card.id}?tab=heartbeat` as Href,
                          )
                        }
                        style={[
                          styles.settingsLinkBtn,
                          {
                            backgroundColor: colors.background,
                            borderColor: colors.border,
                            borderRadius: radii.md,
                          },
                        ]}
                      >
                        <Settings2 size={13} color={colors.accent} />
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: '500',
                            color: colors.foreground,
                          }}
                        >
                          设置
                        </Text>
                      </Pressable>
                    </View>

                    {/* 主动心跳运行态子卡 */}
                    <SurfaceCard variant="background" style={{ gap: 8 }}>
                      <View style={styles.rowBetween}>
                        <View style={styles.inlineRow}>
                          <HeartPulse size={14} color={colors.accent} />
                          <Text
                            style={{
                              fontSize: 13,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            主动消息心跳
                          </Text>
                        </View>
                        <PillBadge
                          label={
                            card.heartbeat_config.enabled ? '已开启' : '未开启'
                          }
                          tone={
                            card.heartbeat_config.enabled ? 'online' : 'neutral'
                          }
                          dot
                        />
                      </View>

                      <View style={styles.kvGrid}>
                        <View style={styles.rowBetween}>
                          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                            下次触发
                          </Text>
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            {nextHb
                              ? nextHb.status === 'running'
                                ? '执行中...'
                                : `${formatCountdown(nextHb.run_at, nowSec)} (${formatTimestamp(nextHb.run_at, 'datetime')})`
                              : card.heartbeat_config.enabled &&
                                  card.last_user_activity_at === 0
                                ? '待首次对话激活'
                                : '未排期'}
                          </Text>
                        </View>

                        <View style={styles.rowBetween}>
                          <View style={styles.inlineRow}>
                            <BellOff size={12} color={colors.foregroundMuted} />
                            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                              勿扰时段
                            </Text>
                          </View>
                          <Text
                            style={{
                              fontSize: 12,
                              fontFamily: 'monospace',
                              color: colors.foreground,
                            }}
                          >
                            {card.heartbeat_config.quiet_start} -{' '}
                            {card.heartbeat_config.quiet_end}
                          </Text>
                        </View>

                        <View style={styles.rowBetween}>
                          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                            未读熔断水位
                          </Text>
                          <Text
                            style={{
                              fontSize: 12,
                              fontFamily: 'monospace',
                              fontWeight: '600',
                              color: hbFused ? colors.danger : colors.foreground,
                            }}
                          >
                            {card.unread_proactive_count} /{' '}
                            {card.heartbeat_config.max_unread}
                            {hbFused ? '（已熔断）' : ''}
                          </Text>
                        </View>
                      </View>

                      <PrimaryButton
                        testID={`scheduler-trigger-hb-${card.id}`}
                        label="立即触发心跳"
                        variant="secondary"
                        size="sm"
                        fullWidth
                        loading={busyHeartbeatIds.has(card.id)}
                        icon={<Play size={13} color={colors.accent} />}
                        onPress={() => heartbeatMutation.mutate(card.id)}
                      />
                    </SurfaceCard>

                    {/* 定时做梦与压缩子卡 */}
                    <SurfaceCard variant="background" style={{ gap: 8 }}>
                      <View style={styles.rowBetween}>
                        <View style={styles.inlineRow}>
                          <MoonStar size={14} color={colors.accent} />
                          <Text
                            style={{
                              fontSize: 13,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            定时记忆做梦
                          </Text>
                        </View>
                        <View style={styles.inlineRow}>
                          <PillBadge
                            label={isDreamOverridden ? '单卡覆写' : '继承全局'}
                            tone={isDreamOverridden ? 'accent' : 'neutral'}
                          />
                          <PillBadge
                            label={card.dream_config.enabled ? '已启用' : '已关闭'}
                            tone={card.dream_config.enabled ? 'online' : 'neutral'}
                          />
                        </View>
                      </View>

                      <View style={styles.kvGrid}>
                        <View style={styles.rowBetween}>
                          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                            生效时间表
                          </Text>
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            {describeCronReadable(effectiveDreamCron)}
                          </Text>
                        </View>

                        <View style={styles.rowBetween}>
                          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                            下次排期
                          </Text>
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            {nextDream
                              ? nextDream.status === 'running'
                                ? '执行中...'
                                : formatCountdown(nextDream.run_at, nowSec)
                              : card.dream_config.enabled
                                ? '未排期'
                                : '已关闭定时'}
                          </Text>
                        </View>
                      </View>

                      <View style={styles.twoColBtns}>
                        <PrimaryButton
                          label="立即做梦"
                          variant="secondary"
                          size="sm"
                          loading={busyDreamIds.has(card.id)}
                          icon={<Sparkles size={13} color={colors.accent} />}
                          onPress={() => dreamMutation.mutate(card.id)}
                          style={{ flex: 1 }}
                        />
                        <PrimaryButton
                          label="立即压缩"
                          variant="secondary"
                          size="sm"
                          loading={busyCompactIds.has(card.id)}
                          icon={<Layers size={13} color={colors.accent} />}
                          onPress={() => compactMutation.mutate(card.id)}
                          style={{ flex: 1 }}
                        />
                      </View>
                    </SurfaceCard>

                    {/* 本次触发反馈 */}
                    {hbRes ? (
                      <View
                        style={[
                          styles.feedbackBox,
                          {
                            backgroundColor: colors.sidebar,
                            borderRadius: radii.md,
                          },
                        ]}
                      >
                        <PillBadge
                          label={`心跳 · ${hbRes.action}`}
                          tone={hbRes.action === 'SEND' ? 'online' : 'neutral'}
                        />
                        <Text
                          style={{
                            flex: 1,
                            fontSize: 12,
                            color: colors.foregroundMuted,
                          }}
                        >
                          {hbRes.note || '已完成一次心跳决策评估'}
                        </Text>
                      </View>
                    ) : null}

                    {dmRes ? (
                      <View
                        style={[
                          styles.feedbackBox,
                          {
                            backgroundColor: colors.sidebar,
                            borderRadius: radii.md,
                          },
                        ]}
                      >
                        <PillBadge
                          label={`做梦 · ${dmRes.status}`}
                          tone="accent"
                          icon={<CheckCircle2 size={10} color={colors.accent} />}
                        />
                        <Text
                          style={{
                            flex: 1,
                            fontSize: 12,
                            color: colors.foregroundMuted,
                          }}
                        >
                          {dmRes.status === 'completed'
                            ? `写入 ${dmRes.written_files?.length ?? 0} 个记忆文件`
                            : dmRes.reason || '做梦任务已返回'}
                        </Text>
                      </View>
                    ) : null}
                  </SurfaceCard>
                );
              })}
            </View>
          )}
        </View>

        {/* 下半区：scheduled_jobs 持久化任务流水 */}
        <View style={styles.sectionBlock}>
          <View style={styles.rowBetween}>
            <View style={styles.inlineRow}>
              <Clock size={15} color={colors.accent} />
              <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
                持久化任务流水（{filteredJobs.length}）
              </Text>
            </View>
            <PrimaryButton
              testID="scheduler-clear-history-btn"
              label="清理历史"
              variant="secondary"
              size="sm"
              disabled={finishedJobsCount === 0}
              loading={clearHistoryMutation.isPending}
              icon={<Trash2 size={13} color={colors.foregroundMuted} />}
              onPress={() => setClearHistoryConfirmOpen(true)}
            />
          </View>

          {/* 按任务类型筛选胶囊 */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterRow}
          >
            {(
              [
                { id: '', label: '全部类型' },
                { id: 'heartbeat', label: '主动心跳' },
                { id: 'dream', label: '夜间做梦' },
                { id: 'memory_extract', label: '记忆提取' },
                { id: 'compact', label: '上下文压缩' },
              ] as Array<{ id: JobType | ''; label: string }>
            ).map((opt) => {
              const active = filterType === opt.id;
              return (
                <Pressable
                  key={opt.id || '__all_type'}
                  onPress={() => setFilterType(opt.id)}
                  style={[
                    styles.filterPill,
                    {
                      backgroundColor: active
                        ? colors.accentSoft
                        : colors.card,
                      borderColor: active ? colors.accent : colors.border,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: active ? '600' : '500',
                      color: active ? colors.accent : colors.foregroundMuted,
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          {/* 按任务状态筛选胶囊 */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterRow}
          >
            {(
              [
                { id: '', label: '全部状态' },
                { id: 'pending', label: '待执行' },
                { id: 'running', label: '运行中' },
                { id: 'failed', label: '失败' },
                { id: 'done', label: '已完成' },
                { id: 'cancelled', label: '已取消' },
              ] as Array<{ id: JobStatus | ''; label: string }>
            ).map((opt) => {
              const active = filterStatus === opt.id;
              return (
                <Pressable
                  key={opt.id || '__all_status'}
                  onPress={() => setFilterStatus(opt.id)}
                  style={[
                    styles.filterPill,
                    {
                      backgroundColor: active
                        ? colors.accentSoft
                        : colors.card,
                      borderColor: active ? colors.accent : colors.border,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: active ? '600' : '500',
                      color: active ? colors.accent : colors.foregroundMuted,
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          {loadingJobs ? (
            <LoadingSpinner label="正在加载后台任务流水..." />
          ) : filteredJobs.length === 0 ? (
            <EmptyState
              title="暂无匹配的后台任务记录"
              description="当前筛选条件下没有持久化调度任务。"
            />
          ) : (
            <View style={{ gap: 10 }}>
              {filteredJobs.map((job) => {
                const statusMeta =
                  JOB_STATUS_META[job.status] ?? JOB_STATUS_META.pending;
                const cardLabel = job.card_id
                  ? cardNameMap.get(job.card_id) ?? job.card_id
                  : '系统全局';
                const errorHistory = extractErrorHistory(job.payload);
                const retryCount =
                  typeof job.payload.retry_count === 'number'
                    ? job.payload.retry_count
                    : 0;
                const isManualRecovery = Boolean(job.payload.manual_recovery);
                const needsCatchup = Boolean(job.payload.needs_catchup);
                const isExpanded = expandedJobIds.has(job.id);
                const canRetry =
                  job.status === 'failed' ||
                  job.status === 'cancelled' ||
                  job.status === 'pending';

                return (
                  <SurfaceCard
                    key={job.id}
                    testID={`scheduler-job-${job.id}`}
                    variant={job.status === 'failed' ? 'danger' : 'card'}
                    style={{ gap: 8 }}
                  >
                    <View style={styles.rowBetween}>
                      <View style={{ flex: 1 }}>
                        <View style={styles.inlineRow}>
                          <Text
                            style={{
                              fontSize: 14,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            {JOB_TYPE_LABELS[job.job_type] ?? job.job_type}
                          </Text>
                          {retryCount > 0 ? (
                            <PillBadge
                              label={`已重试 ${retryCount} 次`}
                              tone="neutral"
                            />
                          ) : null}
                          {isManualRecovery ? (
                            <PillBadge label="补偿续跑" tone="warn" />
                          ) : null}
                          {needsCatchup ? (
                            <PillBadge label="待补跑" tone="accent" />
                          ) : null}
                        </View>
                        <Text
                          style={{
                            marginTop: 2,
                            fontSize: 12,
                            color: colors.foregroundMuted,
                          }}
                        >
                          所属角色：{cardLabel}
                        </Text>
                      </View>
                      <PillBadge
                        label={statusMeta.label}
                        tone={statusMeta.tone}
                        dot
                      />
                    </View>

                    <View
                      style={[
                        styles.jobTimeBox,
                        {
                          backgroundColor: colors.background,
                          borderColor: colors.borderSubtle,
                          borderRadius: radii.md,
                        },
                      ]}
                    >
                      <View style={{ flex: 1 }}>
                        <Text
                          style={{ fontSize: 11, color: colors.foregroundMuted }}
                        >
                          计划执行时间
                        </Text>
                        <Text
                          style={{
                            marginTop: 2,
                            fontSize: 12,
                            fontFamily: 'monospace',
                            color: colors.foreground,
                          }}
                        >
                          {formatTimestamp(job.run_at, 'datetime')}
                        </Text>
                        {job.status === 'pending' ? (
                          <Text
                            style={{
                              marginTop: 2,
                              fontSize: 11.5,
                              color: colors.accent,
                              fontWeight: '600',
                            }}
                          >
                            {formatCountdown(job.run_at, nowSec)}
                          </Text>
                        ) : null}
                      </View>

                      <View style={{ alignItems: 'flex-end' }}>
                        <Text
                          style={{ fontSize: 11, color: colors.foregroundMuted }}
                        >
                          最近更新
                        </Text>
                        <Text
                          style={{
                            marginTop: 2,
                            fontSize: 12,
                            color: colors.foreground,
                          }}
                        >
                          {formatTimestamp(job.updated_at, 'relative')}
                        </Text>
                        <Text
                          style={{
                            marginTop: 2,
                            fontSize: 11,
                            fontFamily: 'monospace',
                            color: colors.foregroundMuted,
                          }}
                        >
                          {job.cron_expr || '单次排期'}
                        </Text>
                      </View>
                    </View>

                    {/* 失败诊断错误展示 */}
                    {job.last_error ? (
                      <View
                        style={[
                          styles.errorDiagBox,
                          {
                            backgroundColor: colors.background,
                            borderColor: colors.danger,
                            borderRadius: radii.sm,
                          },
                        ]}
                      >
                        <AlertCircle size={14} color={colors.danger} />
                        <Text
                          style={{
                            flex: 1,
                            fontSize: 12,
                            fontFamily: 'monospace',
                            lineHeight: 17,
                            color: colors.danger,
                          }}
                        >
                          {job.last_error}
                        </Text>
                      </View>
                    ) : null}

                    {errorHistory.length > 0 ? (
                      <View style={{ gap: 6 }}>
                        <Pressable
                          onPress={() => toggleExpandJob(job.id)}
                          style={styles.inlineRow}
                        >
                          {isExpanded ? (
                            <ChevronDown size={14} color={colors.accent} />
                          ) : (
                            <ChevronRight size={14} color={colors.accent} />
                          )}
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: '600',
                              color: colors.accent,
                            }}
                          >
                            失败审计记录（{errorHistory.length} 次）
                          </Text>
                        </Pressable>

                        {isExpanded ? (
                          <View
                            style={[
                              styles.historyBox,
                              {
                                backgroundColor: colors.background,
                                borderColor: colors.border,
                                borderRadius: radii.sm,
                              },
                            ]}
                          >
                            {errorHistory.map((entry, idx) => (
                              <View key={idx} style={{ gap: 2 }}>
                                <Text
                                  style={{
                                    fontSize: 11,
                                    color: colors.foregroundMuted,
                                  }}
                                >
                                  #{entry.attempt} ·{' '}
                                  {entry.at
                                    ? formatTimestamp(entry.at, 'datetime')
                                    : '-'}
                                </Text>
                                <Text
                                  style={{
                                    fontSize: 11.5,
                                    fontFamily: 'monospace',
                                    color: colors.danger,
                                  }}
                                >
                                  [{entry.error_type}] {entry.message}
                                </Text>
                              </View>
                            ))}
                          </View>
                        ) : null}
                      </View>
                    ) : null}

                    {canRetry ? (
                      <View
                        style={{
                          flexDirection: 'row',
                          justifyContent: 'flex-end',
                          gap: 8,
                        }}
                      >
                        {job.status === 'pending' ? (
                          <PrimaryButton
                            testID={`scheduler-cancel-job-${job.id}`}
                            label="取消"
                            variant="ghost"
                            size="sm"
                            loading={busyCancelIds.has(job.id)}
                            icon={<XCircle size={13} color={colors.danger} />}
                            onPress={() => cancelOneMutation.mutate(job.id)}
                          />
                        ) : null}
                        <PrimaryButton
                          testID={`scheduler-retry-job-${job.id}`}
                          label={job.status === 'failed' ? '立即重试' : '立即执行'}
                          variant={job.status === 'failed' ? 'danger' : 'secondary'}
                          size="sm"
                          loading={busyJobIds.has(job.id)}
                          icon={
                            <RotateCw
                              size={13}
                              color={
                                job.status === 'failed'
                                  ? '#FFFFFF'
                                  : colors.foreground
                              }
                            />
                          }
                          onPress={() => retryOneMutation.mutate(job.id)}
                        />
                      </View>
                    ) : null}
                  </SurfaceCard>
                );
              })}
            </View>
          )}
        </View>
      </ScrollView>

      <ConfirmDialog
        visible={clearHistoryConfirmOpen}
        destructive
        title="确认清理终态历史任务？"
        description={`将永久清除 ${finishedJobsCount} 条已完成、已取消或已失败的任务记录，正在运行与待执行任务不受影响。`}
        confirmLabel="确认清理"
        cancelLabel="取消"
        loading={clearHistoryMutation.isPending}
        onCancel={() => {
          if (!clearHistoryMutation.isPending) {
            setClearHistoryConfirmOpen(false);
          }
        }}
        onConfirm={() => clearHistoryMutation.mutate()}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
    gap: 8,
  },
  iconBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleBox: {
    flex: 1,
    alignItems: 'center',
  },
  headerTitle: {
    fontSize: 16.5,
    fontWeight: '600',
  },
  summaryBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
    gap: 8,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 36,
    gap: 22,
  },
  sectionBlock: {
    gap: 10,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  cardIdentity: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minWidth: 0,
  },
  settingsLinkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  kvGrid: {
    gap: 5,
  },
  twoColBtns: {
    flexDirection: 'row',
    gap: 8,
  },
  feedbackBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  filterRow: {
    gap: 8,
    paddingVertical: 2,
  },
  filterPill: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  jobTimeBox: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    borderWidth: 1,
    padding: 10,
    gap: 10,
  },
  errorDiagBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    borderWidth: 1,
    padding: 8,
    gap: 6,
  },
  historyBox: {
    borderWidth: 1,
    padding: 8,
    gap: 6,
  },
});
