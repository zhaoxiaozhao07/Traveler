/**
 * 阶段 3 专属「世界书双端解封开关列表」（WorldbookSplitList）。
 * - 展示所有 session.worldbook_entries 的标题、字数、constant 常驻徽标、关键词、摘要预览；
 * - 提供一键切换开关「开局解封到 MainAgentWorkSpace」（调用 updateArchitectFile 切换 worldbook_unlock_to_main）；
 * - 支持搜索过滤、多维状态筛选与点击词条直接打开审阅编辑器。
 */

import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  BookOpen,
  ExternalLink,
  Eye,
  EyeOff,
  Pin,
  Search,
  Tag,
  X,
} from 'lucide-react-native';
import type { ArchitectWorldbookEntryView } from '@/api/types';
import { EmptyState, PillBadge, SurfaceCard } from '@/components/ui';
import { useTheme } from '@/theme';
import { getDraftFileStatusBadge } from './architectUtils';

export interface WorldbookSplitListProps {
  entries: ArchitectWorldbookEntryView[];
  /** 当前正在提交切换的词条 back_path */
  togglingPath: string | null;
  onToggleUnlockToMain: (entry: ArchitectWorldbookEntryView, unlock: boolean) => void;
  onOpenEntryFile: (relPath: string) => void;
}

type WorldbookFilter = 'all' | 'main' | 'back_only' | 'constant' | 'pending';

/**
 * 世界书双端分层列表组件。
 */
export function WorldbookSplitList({
  entries,
  togglingPath,
  onToggleUnlockToMain,
  onOpenEntryFile,
}: WorldbookSplitListProps) {
  const { colors, radii, spacing } = useTheme();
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

  if (entries.length === 0) {
    return (
      <EmptyState
        testID="architect-worldbook-empty"
        icon={<BookOpen size={24} color={colors.foregroundMuted} />}
        title="当前草稿尚未包含世界书词条"
        description="导入含 character_book 的酒馆卡将自动 1:1 预转写至此处；从零建卡模式可在阶段 3 让构建师按需生成。"
      />
    );
  }

  const filterTabs: Array<{ key: WorldbookFilter; label: string }> = [
    { key: 'all', label: `全部 (${stats.total})` },
    { key: 'main', label: `已解封 (${stats.mainCount})` },
    { key: 'back_only', label: `仅幕后 (${stats.backOnlyCount})` },
    { key: 'constant', label: `常驻 (${stats.constantCount})` },
    { key: 'pending', label: `待审 (${stats.pendingCount})` },
  ];

  return (
    <View testID="architect-worldbook-list" style={{ gap: spacing.md }}>
      {/* 汇总统计条 */}
      <View style={styles.summaryRow}>
        <PillBadge
          label={`共 ${stats.total} 条`}
          tone="neutral"
          icon={<BookOpen size={12} color={colors.accent} />}
        />
        <PillBadge
          label={`台前已解封 ${stats.mainCount}`}
          tone="online"
          icon={<Eye size={12} color={colors.statusDotOnline} />}
        />
        <PillBadge
          label={`仅幕后 ${stats.backOnlyCount}`}
          tone="neutral"
          icon={<EyeOff size={12} color={colors.foregroundMuted} />}
        />
        {stats.constantCount > 0 ? (
          <PillBadge
            label={`常驻 ${stats.constantCount}`}
            tone="running"
            icon={<Pin size={12} color={colors.statusDotRunning} />}
          />
        ) : null}
      </View>

      {/* 搜索输入框 */}
      <View
        style={[
          styles.searchBox,
          {
            backgroundColor: colors.background,
            borderColor: colors.border,
            borderRadius: radii.md,
          },
        ]}
      >
        <Search size={15} color={colors.foregroundMuted} />
        <TextInput
          testID="architect-worldbook-search"
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder="搜索词条标题、关键词或摘要..."
          placeholderTextColor={colors.foregroundExtraMuted}
          style={[styles.searchInput, { color: colors.foreground }]}
        />
        {searchQuery ? (
          <Pressable
            onPress={() => setSearchQuery('')}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="清空世界书搜索"
          >
            <X size={15} color={colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

      {/* 快速筛选胶囊条 */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filterRow}
      >
        {filterTabs.map((tab) => {
          const active = filter === tab.key;
          return (
            <Pressable
              key={tab.key}
              onPress={() => setFilter(tab.key)}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              style={[
                styles.filterChip,
                {
                  backgroundColor: active ? colors.accentSoft : colors.sidebar,
                  borderColor: active ? colors.accent : colors.borderSubtle,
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
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {/* 词条卡片清单 */}
      {filteredEntries.length === 0 ? (
        <View style={styles.noMatchBox}>
          <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>
            当前筛选条件下无匹配的世界书词条
          </Text>
        </View>
      ) : (
        <View style={{ gap: spacing.sm }}>
          {filteredEntries.map((entry) => {
            const badge = getDraftFileStatusBadge(
              entry.source_type,
              entry.review_status,
              false,
            );
            const isToggling = togglingPath === entry.back_path;
            const targetPath = entry.main_path || entry.back_path;

            return (
              <SurfaceCard
                key={entry.slug}
                variant={entry.in_main ? 'background' : 'card'}
                style={[
                  styles.entryCard,
                  entry.in_main && { borderColor: colors.statusDotOnline },
                ]}
              >
                {/* 词条可点击查看区域 */}
                <Pressable
                  onPress={() => onOpenEntryFile(targetPath)}
                  accessibilityRole="button"
                  accessibilityLabel={`查看世界书词条 ${entry.title || entry.slug}`}
                  style={({ pressed }) => [
                    styles.entryMain,
                    pressed && { opacity: 0.78 },
                  ]}
                >
                  <View style={styles.titleRow}>
                    <Text
                      numberOfLines={1}
                      style={[styles.entryTitle, { color: colors.foreground }]}
                    >
                      {entry.title || entry.slug}
                    </Text>
                    <ExternalLink size={14} color={colors.foregroundMuted} />
                  </View>

                  <View style={styles.metaBadgeRow}>
                    {entry.constant ? (
                      <PillBadge
                        label="常驻"
                        tone="running"
                        icon={<Pin size={10} color={colors.statusDotRunning} />}
                      />
                    ) : null}
                    <PillBadge label={badge.label} tone={badge.tone} />
                    <Text
                      style={[
                        styles.charCountText,
                        { color: colors.foregroundExtraMuted },
                      ]}
                    >
                      {entry.char_count} 字
                    </Text>
                  </View>

                  {entry.keywords.length > 0 ? (
                    <View style={styles.keywordsRow}>
                      <Tag size={12} color={colors.foregroundExtraMuted} />
                      {entry.keywords.slice(0, 6).map((kw) => (
                        <View
                          key={kw}
                          style={[
                            styles.kwChip,
                            {
                              backgroundColor: colors.sidebar,
                              borderColor: colors.borderSubtle,
                              borderRadius: radii.sm,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[styles.kwText, { color: colors.foregroundMuted }]}
                          >
                            {kw}
                          </Text>
                        </View>
                      ))}
                      {entry.keywords.length > 6 ? (
                        <Text
                          style={[
                            styles.kwMore,
                            { color: colors.foregroundExtraMuted },
                          ]}
                        >
                          +{entry.keywords.length - 6}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}

                  {entry.preview ? (
                    <Text
                      numberOfLines={2}
                      style={[styles.previewText, { color: colors.foregroundMuted }]}
                    >
                      {entry.preview}
                    </Text>
                  ) : null}
                </Pressable>

                {/* 底部解封开关行 */}
                <View
                  style={[
                    styles.toggleFooter,
                    { borderTopColor: colors.borderSubtle },
                  ]}
                >
                  <View style={styles.toggleLabelCol}>
                    <Text
                      style={[
                        styles.toggleTitle,
                        {
                          color: entry.in_main
                            ? colors.statusDotOnline
                            : colors.foreground,
                        },
                      ]}
                    >
                      开局解封到 MainAgentWorkSpace
                    </Text>
                    <Text
                      style={[styles.toggleDesc, { color: colors.foregroundMuted }]}
                    >
                      {entry.in_main
                        ? '已解封：开局台前即可被动检索此词条'
                        : '仅幕后：默认仅导演可见，防止早期剧透'}
                    </Text>
                  </View>

                  <View style={styles.switchSlot}>
                    {isToggling ? (
                      <ActivityIndicator size="small" color={colors.accent} />
                    ) : null}
                    <Switch
                      testID={`architect-wb-toggle-${entry.slug}`}
                      accessibilityLabel={`开局解封 ${entry.title || entry.slug} 到台前工作区`}
                      value={entry.in_main}
                      disabled={isToggling}
                      onValueChange={(nextVal) => {
                        void Haptics.selectionAsync().catch(() => {});
                        onToggleUnlockToMain(entry, nextVal);
                      }}
                      trackColor={{
                        false: colors.surfaceActive,
                        true: colors.statusDotOnline,
                      }}
                      thumbColor={colors.background}
                    />
                  </View>
                </View>
              </SurfaceCard>
            );
          })}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  summaryRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    height: 40,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontSize: 13.5,
    paddingVertical: 0,
  },
  filterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  filterChip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderWidth: 1,
  },
  noMatchBox: {
    alignItems: 'center',
    paddingVertical: 28,
  },
  entryCard: {
    gap: 10,
  },
  entryMain: {
    gap: 6,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  entryTitle: {
    flex: 1,
    fontSize: 14.5,
    fontWeight: '600',
  },
  metaBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  charCountText: {
    fontFamily: 'monospace',
    fontSize: 11.5,
  },
  keywordsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 5,
  },
  kwChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderWidth: 1,
    maxWidth: 130,
  },
  kwText: {
    fontSize: 11,
  },
  kwMore: {
    fontSize: 11,
    fontWeight: '500',
  },
  previewText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  toggleFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
  toggleLabelCol: {
    flex: 1,
    gap: 2,
  },
  toggleTitle: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  toggleDesc: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  switchSlot: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
});
