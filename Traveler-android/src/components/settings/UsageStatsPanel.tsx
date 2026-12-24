import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react-native';
import { getUsageStats, queryKeys } from '@/api/endpoints';
import { LoadingSpinner } from '@/components/common';
import { EmptyState, SurfaceCard } from '@/components/ui';
import { formatCostUsd, formatTokenCount } from '@/lib/utils';
import { useTheme } from '@/theme';

const DAY_OPTIONS = [
  { days: 7, label: '近 7 天' },
  { days: 30, label: '近 30 天' },
  { days: 90, label: '近 90 天' },
  { days: 0, label: '全部' },
] as const;

/**
 * 移动端全局设置 -> 用量统计页签：
 * 展示已完成轮次的 Token 消耗、缓存命中率、估算费用与多维排行。
 */
export function UsageStatsPanel() {
  const { colors, radii } = useTheme();
  const [days, setDays] = useState<number>(30);

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: queryKeys.usageStats({ days }),
    queryFn: () => getUsageStats({ days }),
    staleTime: 20_000,
  });

  const summary = data?.summary;
  const byCard = data?.by_card ?? [];
  const byModel = data?.by_model ?? [];
  const byDay = data?.by_day ?? [];
  const maxDayTokens = byDay.reduce((m, d) => Math.max(m, d.total_tokens), 1);

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.headerRow}>
        <View style={styles.rangeGroup}>
          {DAY_OPTIONS.map((opt) => {
            const active = days === opt.days;
            return (
              <Pressable
                key={opt.days}
                onPress={() => setDays(opt.days)}
                style={[
                  styles.rangePill,
                  {
                    backgroundColor: active ? colors.accentSoft : colors.card,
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
        </View>
        <Pressable
          disabled={isFetching}
          onPress={() => void refetch()}
          style={[
            styles.refreshBtn,
            { borderColor: colors.border, borderRadius: radii.md },
          ]}
        >
          <RefreshCw size={15} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      {error ? (
        <EmptyState
          title="加载用量统计失败"
          description={error instanceof Error ? error.message : '未知错误'}
          actionLabel="重试"
          onAction={() => void refetch()}
        />
      ) : isLoading || !summary ? (
        <LoadingSpinner label="正在统计 Token 用量..." />
      ) : (
        <>
          <View style={styles.grid}>
            <SurfaceCard variant="card" style={styles.statCard}>
              <Text style={[styles.statLabel, { color: colors.foregroundMuted }]}>
                已完成轮次
              </Text>
              <Text style={[styles.statVal, { color: colors.foreground }]}>
                {summary.total_turns}
              </Text>
              <Text style={[styles.statSub, { color: colors.foregroundMuted }]}>
                推理 {formatTokenCount(summary.reasoning_tokens)}
              </Text>
            </SurfaceCard>

            <SurfaceCard variant="card" style={styles.statCard}>
              <Text style={[styles.statLabel, { color: colors.foregroundMuted }]}>
                总消耗 Token
              </Text>
              <Text style={[styles.statVal, { color: colors.foreground }]}>
                {formatTokenCount(summary.total_tokens)}
              </Text>
              <Text style={[styles.statSub, { color: colors.foregroundMuted }]}>
                入 {formatTokenCount(summary.input_tokens)} · 出{' '}
                {formatTokenCount(summary.output_tokens)}
              </Text>
            </SurfaceCard>

            <SurfaceCard variant="card" style={styles.statCard}>
              <Text style={[styles.statLabel, { color: colors.foregroundMuted }]}>
                前缀缓存命中
              </Text>
              <Text style={[styles.statVal, { color: colors.statusDotOnline }]}>
                {Math.round(summary.cache_hit_rate * 100)}%
              </Text>
              <Text style={[styles.statSub, { color: colors.foregroundMuted }]}>
                命中 {formatTokenCount(summary.cache_read_tokens)}
              </Text>
            </SurfaceCard>

            <SurfaceCard variant="card" style={styles.statCard}>
              <Text style={[styles.statLabel, { color: colors.foregroundMuted }]}>
                估算总费用
              </Text>
              <Text style={[styles.statVal, { color: colors.directorWarn }]}>
                {formatCostUsd(summary.total_cost_usd)}
              </Text>
              <Text style={[styles.statSub, { color: colors.foregroundMuted }]}>
                按模型配置单价
              </Text>
            </SurfaceCard>
          </View>

          {byDay.length > 0 ? (
            <SurfaceCard variant="card" style={{ gap: 8 }}>
              <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
                每日 Token 趋势（最近 {Math.min(10, byDay.length)} 日）
              </Text>
              {byDay.slice(-10).map((d) => {
                const pct = Math.max(
                  4,
                  Math.round((d.total_tokens / maxDayTokens) * 100),
                );
                return (
                  <View key={d.date} style={styles.dayRow}>
                    <Text
                      style={{
                        width: 78,
                        fontSize: 11,
                        fontFamily: 'monospace',
                        color: colors.foregroundMuted,
                      }}
                    >
                      {d.date}
                    </Text>
                    <View
                      style={[
                        styles.barTrack,
                        { backgroundColor: colors.sidebar },
                      ]}
                    >
                      <View
                        style={[
                          styles.barFill,
                          {
                            width: `${pct}%`,
                            backgroundColor: colors.accent,
                          },
                        ]}
                      />
                    </View>
                    <Text
                      style={{
                        width: 60,
                        textAlign: 'right',
                        fontSize: 11,
                        fontFamily: 'monospace',
                        color: colors.foreground,
                      }}
                    >
                      {formatTokenCount(d.total_tokens)}
                    </Text>
                  </View>
                );
              })}
            </SurfaceCard>
          ) : null}

          <SurfaceCard variant="card" style={{ gap: 8 }}>
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
              按角色卡消耗排行（{byCard.length}）
            </Text>
            {byCard.length === 0 ? (
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                暂无角色卡用量记录
              </Text>
            ) : (
              byCard.map((row) => (
                <View
                  key={row.card_id}
                  style={[
                    styles.rankRow,
                    { borderTopColor: colors.borderSubtle },
                  ]}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 13,
                        fontWeight: '600',
                        color: colors.foreground,
                      }}
                    >
                      {row.card_name}
                    </Text>
                    <Text
                      style={{ fontSize: 11, color: colors.foregroundMuted }}
                    >
                      {row.turns} 轮 · 缓存 {formatTokenCount(row.cache_read_tokens)}
                    </Text>
                  </View>
                  <View style={{ alignItems: 'flex-end' }}>
                    <Text
                      style={{
                        fontSize: 12.5,
                        fontFamily: 'monospace',
                        color: colors.foreground,
                      }}
                    >
                      {formatTokenCount(row.total_tokens)}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        fontFamily: 'monospace',
                        color: colors.directorWarn,
                      }}
                    >
                      {formatCostUsd(row.total_cost_usd)}
                    </Text>
                  </View>
                </View>
              ))
            )}
          </SurfaceCard>

          <SurfaceCard variant="card" style={{ gap: 8 }}>
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
              按模型消耗分布（{byModel.length}）
            </Text>
            {byModel.length === 0 ? (
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                暂无模型用量记录
              </Text>
            ) : (
              byModel.map((row) => (
                <View
                  key={row.model_id}
                  style={[
                    styles.rankRow,
                    { borderTopColor: colors.borderSubtle },
                  ]}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 12,
                        fontFamily: 'monospace',
                        fontWeight: '600',
                        color: colors.foreground,
                      }}
                    >
                      {row.model_id}
                    </Text>
                    <Text
                      style={{ fontSize: 11, color: colors.foregroundMuted }}
                    >
                      {row.turns} 次调用
                    </Text>
                  </View>
                  <View style={{ alignItems: 'flex-end' }}>
                    <Text
                      style={{
                        fontSize: 12.5,
                        fontFamily: 'monospace',
                        color: colors.foreground,
                      }}
                    >
                      {formatTokenCount(row.total_tokens)}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        fontFamily: 'monospace',
                        color: colors.directorWarn,
                      }}
                    >
                      {formatCostUsd(row.total_cost_usd)}
                    </Text>
                  </View>
                </View>
              ))
            )}
          </SurfaceCard>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  content: { padding: 16, paddingBottom: 36, gap: 14 },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  rangeGroup: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, flex: 1 },
  rangePill: {
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  refreshBtn: {
    width: 34,
    height: 34,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  statCard: {
    width: '48.2%',
    gap: 4,
  },
  statLabel: { fontSize: 11.5 },
  statVal: { fontSize: 18, fontWeight: '700', fontFamily: 'monospace' },
  statSub: { fontSize: 11 },
  sectionTitle: { fontSize: 14, fontWeight: '600' },
  dayRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  barTrack: { flex: 1, height: 8, borderRadius: 4, overflow: 'hidden' },
  barFill: { height: '100%', borderRadius: 4 },
  rankRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
  },
});
