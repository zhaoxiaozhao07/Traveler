import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, GitCommitHorizontal } from 'lucide-react-native';
import { getCardGitDiff, listCardGitLog, queryKeys } from '@/api/endpoints';
import { LoadingSpinner } from '@/components/common';
import { EmptyState, PillBadge, SurfaceCard } from '@/components/ui';
import { formatTimestamp } from '@/lib/utils';
import { useUIStore } from '@/stores';
import { useTheme } from '@/theme';

export interface GitHistoryTabProps {
  cardId: string;
}

/**
 * 移动端工作区「历史（Git）」页签：
 * 展示角色卡隐式 Git 提交时间线与受防剧透隔离保护的文件变更 Diff。
 */
export function GitHistoryTab({ cardId }: GitHistoryTabProps) {
  const { colors, radii } = useTheme();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);

  const logQuery = useQuery({
    queryKey: queryKeys.cardGitLog(cardId, directorDebugMode),
    queryFn: () => listCardGitLog(cardId, { limit: 60, debug: directorDebugMode }),
    enabled: Boolean(cardId),
    staleTime: 10_000,
  });

  const diffQuery = useQuery({
    queryKey: ['cards', cardId, 'git', 'diff', selectedSha, directorDebugMode],
    queryFn: () => getCardGitDiff(cardId, selectedSha!, directorDebugMode),
    enabled: Boolean(cardId && selectedSha),
    staleTime: 30_000,
  });

  if (selectedSha) {
    const diffData = diffQuery.data;
    return (
      <View style={styles.flex}>
        <View
          style={[
            styles.subHeader,
            {
              borderBottomColor: colors.borderSubtle,
              backgroundColor: colors.card,
            },
          ]}
        >
          <Pressable
            onPress={() => setSelectedSha(null)}
            style={styles.backRow}
          >
            <ArrowLeft size={16} color={colors.accent} />
            <Text style={{ fontSize: 13, fontWeight: '600', color: colors.accent }}>
              返回历史列表
            </Text>
          </Pressable>
          <PillBadge label={selectedSha.slice(0, 7)} tone="neutral" />
        </View>

        <ScrollView
          style={styles.flex}
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
        >
          {diffQuery.isLoading ? (
            <LoadingSpinner label="正在读取提交差异..." />
          ) : diffQuery.error ? (
            <EmptyState
              title="读取差异失败"
              description={
                diffQuery.error instanceof Error
                  ? diffQuery.error.message
                  : '未知错误'
              }
            />
          ) : diffData ? (
            <>
              <SurfaceCard variant="card" style={{ gap: 4 }}>
                <Text
                  style={{
                    fontSize: 13.5,
                    fontWeight: '600',
                    color: colors.foreground,
                  }}
                >
                  {diffData.message}
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    fontFamily: 'monospace',
                    color: colors.foregroundMuted,
                  }}
                >
                  {diffData.short_sha} · {formatTimestamp(diffData.timestamp, 'datetime')}
                </Text>
              </SurfaceCard>

              {diffData.hidden_files_count > 0 && !directorDebugMode ? (
                <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                  已隐藏 {diffData.hidden_files_count} 个幕后/状态区改动（开启导演视角可查看）
                </Text>
              ) : null}

              {diffData.files.length === 0 ? (
                <EmptyState title="当前视角无可展示的文件改动" />
              ) : (
                diffData.files.map((file) => (
                  <SurfaceCard key={file.path} variant="card" style={{ gap: 8 }}>
                    <View style={styles.fileHeader}>
                      <Text
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          fontSize: 12,
                          fontFamily: 'monospace',
                          fontWeight: '600',
                          color: colors.foreground,
                        }}
                      >
                        {file.path}
                      </Text>
                      <PillBadge label={file.status} tone="neutral" />
                    </View>
                    {file.patch ? (
                      <ScrollView horizontal>
                        <Text
                          selectable
                          style={{
                            fontSize: 11,
                            lineHeight: 16,
                            fontFamily: 'monospace',
                            color: colors.foregroundMuted,
                          }}
                        >
                          {file.patch}
                        </Text>
                      </ScrollView>
                    ) : (
                      <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                        无文本差异
                      </Text>
                    )}
                  </SurfaceCard>
                ))
              )}
            </>
          ) : null}
        </ScrollView>
      </View>
    );
  }

  const commits = logQuery.data?.commits ?? [];

  return (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
    >
      {logQuery.isLoading ? (
        <LoadingSpinner label="正在加载 Git 历史..." />
      ) : logQuery.error ? (
        <EmptyState
          title="加载版本历史失败"
          description={
            logQuery.error instanceof Error ? logQuery.error.message : '未知错误'
          }
          actionLabel="重试"
          onAction={() => void logQuery.refetch()}
        />
      ) : commits.length === 0 ? (
        <EmptyState title="暂无 Git 提交快照" />
      ) : (
        commits.map((commit) => (
          <Pressable
            key={commit.sha}
            onPress={() => setSelectedSha(commit.sha)}
            style={({ pressed }) => [
              styles.commitCard,
              {
                backgroundColor: pressed ? colors.surfaceActive : colors.card,
                borderColor: colors.border,
                borderRadius: radii.card,
              },
            ]}
          >
            <View style={styles.commitHeader}>
              <GitCommitHorizontal size={15} color={colors.accent} />
              <Text
                numberOfLines={2}
                style={{
                  flex: 1,
                  fontSize: 13,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                {commit.message}
              </Text>
              <PillBadge label={commit.short_sha} tone="neutral" />
            </View>
            <View style={styles.commitMeta}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                {formatTimestamp(commit.timestamp, 'datetime')}
              </Text>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                {commit.files.length} 个可见文件
                {commit.hidden_files_count > 0 && !directorDebugMode
                  ? ` · +${commit.hidden_files_count} 幕后`
                  : ''}
              </Text>
            </View>
          </Pressable>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: 14, paddingBottom: 32, gap: 10 },
  subHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  backRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  fileHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  commitCard: {
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  commitHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  commitMeta: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingLeft: 23,
  },
});
