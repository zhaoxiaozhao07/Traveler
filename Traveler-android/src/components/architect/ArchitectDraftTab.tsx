/**
 * 角色卡构建师「草稿审核」主视图（ArchitectDraftTab）。
 * - 顶部展示候选头像小卡与状态总览（点击头像呼出 ArchitectAvatarSheet，点击待审徽标直达下一个待审文件）；
 * - 内置三子面板切换：「草稿文件」 | 「世界书分层 (M)」 | 「开场白与状态 (K)」，
 *   阶段 3 自动突出世界书双端解封开关列表，阶段 4 突出开场白清洗对比与 state_enabled 开关；
 * - 按目录分组（MainAgentWorkSpace、BackAgentWorkSpace、State、card.yaml、其他）展示虚拟草稿清单，
 *   完整呈现手册色标与锁定保护一键解锁二次确认弹窗。
 */

import React, { useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileText,
  FolderOpen,
  Lock,
} from 'lucide-react-native';
import type {
  ArchitectDraftFileMeta,
  ArchitectGreetingItem,
  ArchitectSession,
  ArchitectWorldbookEntryView,
  CardRecord,
} from '@/api/types';
import {
  EmptyState,
  PillBadge,
  SegmentedTabs,
  SurfaceCard,
} from '@/components/ui';
import { useArchitectStreamStore } from '@/stores/useArchitectStreamStore';
import { useTheme } from '@/theme';
import { ArchitectAvatarThumbnail } from './ArchitectAvatarSheet';
import { GreetingSelector } from './GreetingSelector';
import { WorldbookSplitList } from './WorldbookSplitList';
import {
  ARCHITECT_MODE_META,
  DRAFT_FILE_GROUPS,
  classifyDraftFileGroup,
  getDraftFileStatusBadge,
  getShortDraftPath,
  isMarkdownPath,
  isPendingAiSupplementedFile,
  isStateSchemaPath,
  resolveSessionDisplayName,
  type ArchitectDraftSubTab,
  type DraftFileGroupKey,
} from './architectUtils';

export interface ArchitectDraftTabProps {
  session: ArchitectSession;
  targetCard: CardRecord | null;
  avatarVersion: string;
  isUploadingAvatar: boolean;
  subTab: ArchitectDraftSubTab;
  togglingWorldbookPath: string | null;
  stateEnabled: boolean;
  isUpdatingSession: boolean;
  onChangeSubTab: (tab: ArchitectDraftSubTab) => void;
  onOpenAvatarSheet: () => void;
  onOpenFileModal: (relPath: string) => void;
  onRequestUnlockFile: (relPath: string) => void;
  onToggleWorldbookUnlock: (
    entry: ArchitectWorldbookEntryView,
    unlock: boolean,
  ) => void;
  onStateEnabledChange: (enabled: boolean) => void;
  onPatchGreetings: (payload: {
    greetings?: ArchitectGreetingItem[];
    selected_greeting: string | null;
    selected_greeting_index: number | null;
  }) => Promise<void>;
}

/**
 * 构建师竖屏草稿审核视图。
 */
export function ArchitectDraftTab({
  session,
  targetCard,
  avatarVersion,
  isUploadingAvatar,
  subTab,
  togglingWorldbookPath,
  stateEnabled,
  isUpdatingSession,
  onChangeSubTab,
  onOpenAvatarSheet,
  onOpenFileModal,
  onRequestUnlockFile,
  onToggleWorldbookUnlock,
  onStateEnabledChange,
  onPatchGreetings,
}: ArchitectDraftTabProps) {
  const { colors, radii, spacing } = useTheme();
  const lastChangedPaths = useArchitectStreamStore((s) => s.lastChangedPaths);

  const [collapsedGroups, setCollapsedGroups] = useState<
    Partial<Record<DraftFileGroupKey, boolean>>
  >({});

  const files = session.files ?? [];
  const worldbookEntries = session.worldbook_entries ?? [];
  const greetingsCount = session.greetings?.length ?? 0;
  const displayName = resolveSessionDisplayName(session, targetCard?.name);
  const modeMeta = ARCHITECT_MODE_META[session.mode];

  const groupedFiles = useMemo(() => {
    const map: Record<DraftFileGroupKey, ArchitectDraftFileMeta[]> = {
      main: [],
      back: [],
      state: [],
      card_meta: [],
      other: [],
    };
    for (const file of files) {
      map[classifyDraftFileGroup(file.rel_path)].push(file);
    }
    for (const key of Object.keys(map) as DraftFileGroupKey[]) {
      map[key].sort((a, b) => a.rel_path.localeCompare(b.rel_path));
    }
    return map;
  }, [files]);

  const pendingAiFiles = useMemo(
    () => files.filter((f) => isPendingAiSupplementedFile(f)),
    [files],
  );

  const hasStateSchemaFile = useMemo(
    () => files.some((f) => isStateSchemaPath(f.rel_path) && !f.is_deleted),
    [files],
  );

  const recentChangedSet = useMemo(
    () => new Set(lastChangedPaths),
    [lastChangedPaths],
  );

  const subTabOptions = useMemo(
    () => [
      { value: 'files' as const, label: '草稿清单', badge: files.length },
      {
        value: 'worldbook' as const,
        label: '世界书',
        badge: worldbookEntries.length,
      },
      {
        value: 'greetings' as const,
        label: '开场白',
        badge: greetingsCount,
      },
    ],
    [files.length, greetingsCount, worldbookEntries.length],
  );

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={{
        padding: spacing.md,
        paddingBottom: spacing.xxxl,
        gap: spacing.md,
      }}
      keyboardShouldPersistTaps="handled"
    >
      {/* 候选头像小卡与状态总览 */}
      <SurfaceCard variant="card" style={styles.overviewCard}>
        <ArchitectAvatarThumbnail
          testID="architect-draft-avatar-btn"
          hasAvatar={session.has_avatar}
          avatarVersion={avatarVersion}
          fallbackMediaId={targetCard?.avatar_media_id}
          displayName={displayName}
          size={48}
          uploading={isUploadingAvatar}
          onPress={onOpenAvatarSheet}
        />

        <View style={styles.overviewInfo}>
          <View style={styles.overviewTitleRow}>
            <Text
              numberOfLines={1}
              style={[styles.overviewName, { color: colors.foreground }]}
            >
              {displayName}
            </Text>
            <PillBadge label={modeMeta.shortLabel} tone="neutral" />
          </View>

          <View style={styles.overviewBadges}>
            <PillBadge
              label={`${files.length} 份文件`}
              tone="neutral"
            />
            {pendingAiFiles.length > 0 ? (
              <PillBadge
                testID="architect-draft-next-pending-btn"
                label={`${pendingAiFiles.length} 项待审（点此查阅）`}
                tone="warn"
                icon={<AlertTriangle size={11} color={colors.directorWarn} />}
                onPress={() => {
                  const firstPending = pendingAiFiles[0];
                  if (firstPending) {
                    onOpenFileModal(firstPending.rel_path);
                  }
                }}
              />
            ) : (
              <PillBadge label="待审项已清零" tone="online" dot />
            )}
          </View>
        </View>
      </SurfaceCard>

      {/* 子视图分段切换器（草稿清单 / 世界书 / 开场白与状态） */}
      <SegmentedTabs<ArchitectDraftSubTab>
        testID="architect-draft-subtabs"
        size="sm"
        options={subTabOptions}
        value={subTab}
        onChange={onChangeSubTab}
      />

      {/* 子视图 A：按目录分组的虚拟草稿清单 */}
      {subTab === 'files' ? (
        files.length === 0 ? (
          <EmptyState
            testID="architect-draft-files-empty"
            icon={<FolderOpen size={24} color={colors.foregroundMuted} />}
            title="尚无虚拟草稿文件"
            description="请先在「构建对话」完成阶段 1 蓝图诊断，或推进至阶段 2 生成角色核心文件与状态模板。"
          />
        ) : (
          <View style={{ gap: spacing.sm }}>
            {DRAFT_FILE_GROUPS.map((group) => {
              const items = groupedFiles[group.key];
              if (items.length === 0) {
                return null;
              }
              const isCollapsed = Boolean(collapsedGroups[group.key]);

              return (
                <SurfaceCard
                  key={group.key}
                  variant="background"
                  padded={false}
                  style={styles.groupCard}
                >
                  <Pressable
                    onPress={() =>
                      setCollapsedGroups((prev) => ({
                        ...prev,
                        [group.key]: !prev[group.key],
                      }))
                    }
                    accessibilityRole="button"
                    accessibilityLabel={`${group.label}，共 ${items.length} 个文件`}
                    style={[
                      styles.groupHeader,
                      {
                        backgroundColor: colors.card,
                        borderBottomColor: isCollapsed
                          ? 'transparent'
                          : colors.borderSubtle,
                      },
                    ]}
                  >
                    <View style={styles.groupHeaderLeft}>
                      {isCollapsed ? (
                        <ChevronRight size={15} color={colors.foregroundMuted} />
                      ) : (
                        <ChevronDown size={15} color={colors.foregroundMuted} />
                      )}
                      <Text
                        style={[styles.groupLabel, { color: colors.foreground }]}
                      >
                        {group.label}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.groupSubtitle,
                          { color: colors.foregroundExtraMuted },
                        ]}
                      >
                        {group.subtitle}
                      </Text>
                    </View>
                    <PillBadge label={String(items.length)} tone="neutral" />
                  </Pressable>

                  {!isCollapsed ? (
                    <View>
                      {items.map((file, idx) => {
                        const badge = getDraftFileStatusBadge(
                          file.source_type,
                          file.review_status,
                          file.is_deleted,
                        );
                        const shortName = getShortDraftPath(file.rel_path);
                        const recentlyUpdated = recentChangedSet.has(
                          file.rel_path,
                        );
                        const isLast = idx === items.length - 1;

                        return (
                          <Pressable
                            key={file.rel_path}
                            testID={`architect-draft-file-${file.rel_path}`}
                            onPress={() => onOpenFileModal(file.rel_path)}
                            accessibilityRole="button"
                            accessibilityLabel={`打开草稿文件 ${file.rel_path}`}
                            style={({ pressed }) => [
                              styles.fileRow,
                              {
                                backgroundColor: pressed
                                  ? colors.surfaceActive
                                  : recentlyUpdated
                                    ? colors.accentSoft
                                    : colors.background,
                                borderBottomWidth: isLast
                                  ? 0
                                  : StyleSheet.hairlineWidth * 2,
                                borderBottomColor: colors.borderSubtle,
                              },
                            ]}
                          >
                            <View style={styles.fileRowTop}>
                              {isMarkdownPath(file.rel_path) ? (
                                <FileText
                                  size={15}
                                  color={colors.foregroundMuted}
                                />
                              ) : (
                                <FileCode2
                                  size={15}
                                  color={colors.foregroundMuted}
                                />
                              )}
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.filePathText,
                                  {
                                    color: colors.foreground,
                                    textDecorationLine: file.is_deleted
                                      ? 'line-through'
                                      : 'none',
                                    opacity: file.is_deleted ? 0.55 : 1,
                                  },
                                ]}
                              >
                                {shortName}
                              </Text>
                              <Text
                                style={[
                                  styles.charCount,
                                  { color: colors.foregroundExtraMuted },
                                ]}
                              >
                                {file.char_count} 字
                              </Text>
                            </View>

                            <View style={styles.fileRowBottom}>
                              <View style={styles.fileBadgesLeft}>
                                <PillBadge
                                  label={badge.label}
                                  tone={badge.tone}
                                />
                                {file.is_modified_from_base &&
                                !file.is_deleted ? (
                                  <PillBadge label="已改动" tone="accent" />
                                ) : null}
                              </View>

                              {file.is_locked ? (
                                <Pressable
                                  testID={`architect-lock-btn-${file.rel_path}`}
                                  onPress={(e) => {
                                    e.stopPropagation();
                                    onRequestUnlockFile(file.rel_path);
                                  }}
                                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                  accessibilityRole="button"
                                  accessibilityLabel={`解锁受保护文件 ${file.rel_path}`}
                                  style={[
                                    styles.lockChip,
                                    {
                                      backgroundColor: colors.warnSoft,
                                      borderColor: colors.directorWarn,
                                      borderRadius: radii.pill,
                                    },
                                  ]}
                                >
                                  <Lock size={11} color={colors.directorWarn} />
                                  <Text
                                    style={{
                                      fontSize: 11,
                                      fontWeight: '600',
                                      color: colors.directorWarn,
                                    }}
                                  >
                                    已锁定 · 点此解锁
                                  </Text>
                                </Pressable>
                              ) : null}
                            </View>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </SurfaceCard>
              );
            })}
          </View>
        )
      ) : null}

      {/* 子视图 B：阶段 3 专属世界书双端解封开关列表 */}
      {subTab === 'worldbook' ? (
        <WorldbookSplitList
          entries={worldbookEntries}
          togglingPath={togglingWorldbookPath}
          onToggleUnlockToMain={onToggleWorldbookUnlock}
          onOpenEntryFile={onOpenFileModal}
        />
      ) : null}

      {/* 子视图 C：阶段 4 专属开场白与结构化状态追踪确认面板 */}
      {subTab === 'greetings' ? (
        <GreetingSelector
          session={session}
          stateEnabled={stateEnabled}
          hasStateSchemaFile={hasStateSchemaFile}
          isSaving={isUpdatingSession}
          onStateEnabledChange={onStateEnabledChange}
          onPatchGreetings={onPatchGreetings}
        />
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  overviewCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  overviewInfo: {
    flex: 1,
    gap: 6,
  },
  overviewTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  overviewName: {
    fontSize: 15.5,
    fontWeight: '700',
    flexShrink: 1,
  },
  overviewBadges: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  groupCard: {
    overflow: 'hidden',
  },
  groupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
    gap: 8,
  },
  groupHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
  },
  groupLabel: {
    fontSize: 13.5,
    fontWeight: '700',
  },
  groupSubtitle: {
    fontFamily: 'monospace',
    fontSize: 11,
    flexShrink: 1,
  },
  fileRow: {
    paddingHorizontal: 12,
    paddingVertical: 11,
    gap: 7,
  },
  fileRowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  filePathText: {
    flex: 1,
    fontFamily: 'monospace',
    fontSize: 13,
    fontWeight: '600',
  },
  charCount: {
    fontFamily: 'monospace',
    fontSize: 11,
  },
  fileRowBottom: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingLeft: 23,
  },
  fileBadgesLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    flex: 1,
  },
  lockChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderWidth: 1,
  },
});
