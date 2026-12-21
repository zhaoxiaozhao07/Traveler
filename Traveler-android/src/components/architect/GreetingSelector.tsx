/**
 * 阶段 4 专属「开场白与结构化状态追踪确认面板」（GreetingSelector）。
 * - 开关控制该卡是否启用结构化状态追踪（state_enabled）；
 * - 单选切换全部候选开场白（selected_greeting_index）或设为无开场白；
 * - 展示清洗剥离说明（strip_notes）、清洗后预览、手工编辑保存与清洗前后红绿 Diff 对比。
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  CheckCircle2,
  Circle,
  MessageSquareOff,
  MessageSquareQuote,
  Plus,
  Save,
  Sparkles,
} from 'lucide-react-native';
import type { ArchitectGreetingItem, ArchitectSession } from '@/api/types';
import {
  EmptyState,
  PillBadge,
  PrimaryButton,
  SegmentedTabs,
  SurfaceCard,
  SwitchRow,
} from '@/components/ui';
import { MarkdownBlock } from '@/components/chat';
import { useTheme } from '@/theme';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';

export interface GreetingSelectorProps {
  session: ArchitectSession;
  stateEnabled: boolean;
  hasStateSchemaFile: boolean;
  isSaving: boolean;
  onStateEnabledChange: (enabled: boolean) => void;
  onPatchGreetings: (payload: {
    greetings?: ArchitectGreetingItem[];
    selected_greeting: string | null;
    selected_greeting_index: number | null;
  }) => Promise<void>;
}

type GreetingViewMode = 'preview' | 'edit' | 'diff';

const GREETING_VIEW_OPTIONS = [
  { value: 'preview' as const, label: '清洗后预览' },
  { value: 'edit' as const, label: '手工编辑' },
  { value: 'diff' as const, label: '清洗对比' },
];

/**
 * 候选开场白选择器与状态追踪开关组件。
 */
export function GreetingSelector({
  session,
  stateEnabled,
  hasStateSchemaFile,
  isSaving,
  onStateEnabledChange,
  onPatchGreetings,
}: GreetingSelectorProps) {
  const { colors, radii, spacing } = useTheme();
  const greetings = session.greetings ?? [];

  const [activeIndex, setActiveIndex] = useState<number>(() => {
    if (
      session.selected_greeting_index !== null &&
      session.selected_greeting_index !== undefined &&
      greetings.some((g) => g.index === session.selected_greeting_index)
    ) {
      return session.selected_greeting_index;
    }
    return greetings[0]?.index ?? 0;
  });

  const [viewMode, setViewMode] = useState<GreetingViewMode>('preview');
  const [editBuffer, setEditBuffer] = useState<string>('');
  const [editDirty, setEditDirty] = useState<boolean>(false);
  const [editRevision, setEditRevision] = useState(session.revision);
  const stale = editDirty && editRevision !== session.revision;

  const activeItem = useMemo(
    () => greetings.find((item) => item.index === activeIndex) ?? greetings[0] ?? null,
    [activeIndex, greetings],
  );

  // 切换条目或远端更新且本地无未保存改动时同步缓冲文本
  useEffect(() => {
    if (!activeItem) {
      setEditBuffer('');
      setEditDirty(false);
      return;
    }
    if (!editDirty) {
      setEditBuffer(activeItem.cleaned_text);
      setEditRevision(session.revision);
    }
  }, [activeItem, editDirty, session.revision]);

  // 当前活动项失效时自动回落至首项
  useEffect(() => {
    if (
      greetings.length > 0 &&
      !greetings.some((item) => item.index === activeIndex)
    ) {
      setActiveIndex(greetings[0].index);
      setEditDirty(false);
    }
  }, [activeIndex, greetings]);

  const isSelectedEmpty =
    session.selected_greeting === null &&
    session.selected_greeting_index === null;

  const handleSelectDefault = async (item: ArchitectGreetingItem) => {
    void Haptics.selectionAsync().catch(() => {});
    await onPatchGreetings({
      selected_greeting: item.cleaned_text,
      selected_greeting_index: item.index,
    });
  };

  const handleClearDefault = async () => {
    void Haptics.selectionAsync().catch(() => {});
    await onPatchGreetings({
      selected_greeting: null,
      selected_greeting_index: null,
    });
  };

  const handleSaveEdit = async () => {
    if (!activeItem) {
      return;
    }
    const nextGreetings = greetings.map((item) =>
      item.index === activeItem.index
        ? {
            ...item,
            cleaned_text: editBuffer,
            was_cleaned: item.raw_text !== editBuffer,
          }
        : item,
    );
    const isCurrentDefault = session.selected_greeting_index === activeItem.index;
    await onPatchGreetings({
      greetings: nextGreetings,
      selected_greeting: isCurrentDefault ? editBuffer : session.selected_greeting,
      selected_greeting_index: session.selected_greeting_index,
    });
    setEditDirty(false);
  };

  const handleAddGreeting = async () => {
    const nextIdx =
      greetings.length > 0
        ? Math.max(...greetings.map((g) => g.index)) + 1
        : 0;
    const newItem: ArchitectGreetingItem = {
      index: nextIdx,
      label: nextIdx === 0 ? '主开场白' : `备用开场白 #${nextIdx}`,
      raw_text: '',
      cleaned_text: '',
      was_cleaned: false,
      strip_notes: [],
    };
    const nextList = [...greetings, newItem];
    await onPatchGreetings({
      greetings: nextList,
      selected_greeting:
        session.selected_greeting_index === null
          ? newItem.cleaned_text
          : session.selected_greeting,
      selected_greeting_index:
        session.selected_greeting_index === null
          ? newItem.index
          : session.selected_greeting_index,
    });
    setActiveIndex(nextIdx);
    setEditBuffer('');
    setEditDirty(false);
    setViewMode('edit');
  };

  return (
    <View testID="architect-greeting-selector" style={{ gap: spacing.md }}>
      {/* 结构化状态追踪开关卡片 */}
      <SurfaceCard variant="card">
        <SwitchRow
          testID="architect-state-enabled-switch"
          title="启用结构化状态追踪 (state_enabled)"
          description={
            hasStateSchemaFile
              ? '已检测到 State/schema.json，落盘后自动按三视角状态模板追踪数值与标签变动。'
              : '草稿中尚未生成 State/schema.json，可在阶段 2 让构建师补充状态模板后再开启。'
          }
          badge={
            <PillBadge
              label={hasStateSchemaFile ? '已配模板' : '未配模板'}
              tone={hasStateSchemaFile ? 'online' : 'neutral'}
            />
          }
          value={stateEnabled}
          disabled={isSaving}
          onValueChange={onStateEnabledChange}
          style={{ paddingVertical: 2 }}
        />
      </SurfaceCard>

      {/* 候选开场白主卡片 */}
      <SurfaceCard variant="background" style={{ gap: spacing.md }}>
        <View style={styles.sectionHeader}>
          <View style={styles.sectionTitleRow}>
            <MessageSquareQuote size={16} color={colors.accent} />
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
              候选开场白（共 {greetings.length} 条）
            </Text>
          </View>

          <View style={styles.headerBtnRow}>
            <Pressable
              testID="architect-greeting-clear-btn"
              disabled={isSaving}
              onPress={() => void handleClearDefault()}
              accessibilityRole="button"
              accessibilityLabel="不设默认开场白"
              style={({ pressed }) => [
                styles.miniBtn,
                {
                  backgroundColor: isSelectedEmpty
                    ? colors.accentSoft
                    : pressed
                      ? colors.surfaceActive
                      : colors.sidebar,
                  borderColor: isSelectedEmpty ? colors.accent : colors.border,
                  borderRadius: radii.md,
                  opacity: isSaving ? 0.5 : 1,
                },
              ]}
            >
              <MessageSquareOff
                size={13}
                color={isSelectedEmpty ? colors.accent : colors.foregroundMuted}
              />
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: '600',
                  color: isSelectedEmpty ? colors.accent : colors.foregroundMuted,
                }}
              >
                无开场白
              </Text>
            </Pressable>

            <Pressable
              testID="architect-greeting-add-btn"
              disabled={isSaving}
              onPress={() => void handleAddGreeting()}
              accessibilityRole="button"
              accessibilityLabel="新增候选开场白"
              style={({ pressed }) => [
                styles.miniBtn,
                {
                  backgroundColor: pressed ? colors.surfaceActive : colors.sidebar,
                  borderColor: colors.border,
                  borderRadius: radii.md,
                  opacity: isSaving ? 0.5 : 1,
                },
              ]}
            >
              <Plus size={13} color={colors.foreground} />
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                新增
              </Text>
            </Pressable>
          </View>
        </View>

        <Text style={[styles.helperText, { color: colors.foregroundMuted }]}>
          点击圆圈单选一条作为新卡首轮默认开场白，或选择「无开场白」留空等待用户先开口。
        </Text>

        {greetings.length === 0 ? (
          <EmptyState
            icon={<MessageSquareQuote size={22} color={colors.foregroundMuted} />}
            title="暂无候选开场白"
            description="可在阶段 2 让构建师生成并净化开场白，或点击上方「新增」手工编写。"
            style={{ paddingVertical: 20 }}
          />
        ) : (
          <>
            {/* 候选开场白横向切换胶囊 */}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.greetingStrip}
            >
              {greetings.map((item) => {
                const isViewing = activeItem?.index === item.index;
                const isDefault = session.selected_greeting_index === item.index;

                return (
                  <View
                    key={item.index}
                    style={[
                      styles.greetingTab,
                      {
                        backgroundColor: isViewing
                          ? colors.accentSoft
                          : colors.card,
                        borderColor: isViewing ? colors.accent : colors.border,
                        borderRadius: radii.md,
                      },
                    ]}
                  >
                    <Pressable
                      testID={`architect-greeting-select-${item.index}`}
                      disabled={isSaving}
                      onPress={() => void handleSelectDefault(item)}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 6 }}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: isDefault }}
                      accessibilityLabel={`选择 ${item.label || `开场白 #${item.index + 1}`} 为默认开场白`}
                    >
                      {isDefault ? (
                        <CheckCircle2 size={16} color={colors.statusDotOnline} />
                      ) : (
                        <Circle size={16} color={colors.foregroundExtraMuted} />
                      )}
                    </Pressable>

                    <Pressable
                      onPress={() => {
                        setActiveIndex(item.index);
                        setEditBuffer(item.cleaned_text);
                        setEditDirty(false);
                      }}
                      style={styles.greetingTabTextBtn}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 12.5,
                          fontWeight: isViewing ? '700' : '500',
                          color: colors.foreground,
                        }}
                      >
                        {item.label || `开场白 #${item.index + 1}`}
                      </Text>
                      {item.was_cleaned ? (
                        <PillBadge label="已清洗" tone="running" />
                      ) : null}
                      {isDefault ? (
                        <PillBadge label="默认" tone="online" />
                      ) : null}
                    </Pressable>
                  </View>
                );
              })}
            </ScrollView>

            {/* 当前选中开场白详细操作 */}
            {activeItem ? (
              <View style={{ gap: spacing.sm }}>
                <SegmentedTabs<GreetingViewMode>
                  size="sm"
                  options={GREETING_VIEW_OPTIONS}
                  value={viewMode}
                  onChange={setViewMode}
                />

                {session.selected_greeting_index !== activeItem.index ? (
                  <PrimaryButton
                    label="设为默认开场白"
                    variant="secondary"
                    size="sm"
                    disabled={isSaving}
                    icon={<CheckCircle2 size={14} color={colors.statusDotOnline} />}
                    onPress={() => void handleSelectDefault(activeItem)}
                  />
                ) : null}

                {/* 清洗剥离说明横幅 */}
                {activeItem.strip_notes && activeItem.strip_notes.length > 0 ? (
                  <View
                    style={[
                      styles.stripBanner,
                      {
                        backgroundColor: colors.statusDotRunningSoft,
                        borderColor: colors.statusDotRunning,
                        borderRadius: radii.md,
                      },
                    ]}
                  >
                    <Sparkles size={14} color={colors.statusDotRunning} />
                    <Text
                      style={[
                        styles.stripBannerText,
                        { color: colors.foreground },
                      ]}
                    >
                      <Text style={{ fontWeight: '700' }}>已清洗项：</Text>
                      {activeItem.strip_notes.join('；')}
                    </Text>
                  </View>
                ) : null}

                {viewMode === 'preview' ? (
                  <View
                    style={[
                      styles.previewBox,
                      {
                        backgroundColor: colors.card,
                        borderColor: colors.borderSubtle,
                        borderRadius: radii.md,
                      },
                    ]}
                  >
                    {activeItem.cleaned_text.trim() ? (
                      <MarkdownBlock content={activeItem.cleaned_text} />
                    ) : (
                      <Text
                        style={{
                          fontSize: 13,
                          color: colors.foregroundMuted,
                          textAlign: 'center',
                          paddingVertical: 16,
                        }}
                      >
                        该条开场白当前内容为空，可切至「手工编辑」输入文本。
                      </Text>
                    )}
                  </View>
                ) : null}

                {viewMode === 'edit' ? (
                  <View style={{ gap: spacing.sm }}>
                    <TextInput
                      testID="architect-greeting-editor-input"
                      value={editBuffer}
                      onChangeText={(val) => {
                        setEditBuffer(val);
                        setEditDirty(true);
                      }}
                      multiline
                      textAlignVertical="top"
                      placeholder="输入清洗后的干净开场白正文（严禁包含旧版 HTML / CSS 状态栏代码）..."
                      placeholderTextColor={colors.foregroundExtraMuted}
                      style={[
                        styles.editorInput,
                        {
                          backgroundColor: colors.background,
                          borderColor: colors.border,
                          borderRadius: radii.md,
                          color: colors.foreground,
                        },
                      ]}
                    />
                    <PrimaryButton
                      testID="architect-greeting-save-btn"
                      label={stale ? '版本已变化，请复制修改后重新打开' : '保存开场白修改'}
                      variant="primary"
                      size="sm"
                      fullWidth
                      loading={isSaving}
                      disabled={!editDirty || stale || isSaving}
                      icon={<Save size={14} color={colors.primaryFg} />}
                      onPress={() => void handleSaveEdit()}
                    />
                  </View>
                ) : null}

                {viewMode === 'diff' ? (
                  <UnifiedDiffViewer
                    baseText={activeItem.raw_text}
                    nextText={editDirty ? editBuffer : activeItem.cleaned_text}
                    title={activeItem.label || `开场白 #${activeItem.index + 1}`}
                    baseLabel="原卡原文"
                    nextLabel="清洗后文本"
                  />
                ) : null}
              </View>
            ) : null}
          </>
        )}
      </SurfaceCard>
    </View>
  );
}

const styles = StyleSheet.create({
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sectionTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
  },
  sectionTitle: {
    fontSize: 14.5,
    fontWeight: '600',
  },
  headerBtnRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  miniBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderWidth: 1,
  },
  helperText: {
    fontSize: 12,
    lineHeight: 17,
  },
  greetingStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  greetingTab: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
  },
  greetingTabTextBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  stripBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 10,
    borderWidth: 1,
  },
  stripBannerText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 18,
  },
  previewBox: {
    borderWidth: 1,
    padding: 12,
  },
  editorInput: {
    minHeight: 170,
    borderWidth: 1,
    padding: 12,
    fontFamily: 'monospace',
    fontSize: 13,
    lineHeight: 20,
  },
});
