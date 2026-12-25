/**
 * Agent 置顶系统提示词管理面板（AgentPinnedPromptsPanel）。
 * - 统一配置折叠卡片（默认折叠）：一键将一段最高优先级提示词应用到全部 7 个 Agent，或一键清空全部；
 * - 7 个 Agent 独立折叠手风琴列表（默认全部隐藏）：仅点击某一个 Agent 时才展开编辑区与单独保存操作；
 * - 每次调用对应 Agent 时，该内容将始终前置在原 system_prompt 最开头并换行拼接。
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  CopyCheck,
  Eraser,
  Pin,
  RotateCcw,
  Save,
} from 'lucide-react-native';
import {
  getAgentPinnedPrompts,
  patchAgentPinnedPrompts,
  queryKeys,
} from '@/api/endpoints';
import { ALL_SLOT_NAMES, type SlotName } from '@/api/types';
import { ConfirmDialog, LoadingSpinner, toast } from '@/components/common';
import { SLOT_META } from '@/components/settings/ModelSlotSelector';
import { PillBadge, PrimaryButton, SurfaceCard } from '@/components/ui';
import { useTheme } from '@/theme';

const AGENT_SCOPE_HINTS: Record<SlotName, string> = {
  main: '作用于前台演员的所有调用（日常对话、多步工具调用与旁白校对），修改后下一轮立即生效。',
  back: '作用于幕后导演每次常规剧情推演与工具循环调用。',
  memory: '作用于对话后双视角记忆提取（MemoryExtractor）以及夜间做梦记忆整理（Dreamer）。',
  compact: '作用于历史轮次接近上下文水位时的摘要压缩调用（ContextCompactor）。',
  heartbeat: '作用于空闲时段主动消息决策（即便回退使用 back 模型槽位，仍优先使用此处置顶提示词）。',
  state: '作用于每轮对话后的结构化状态结算（即便回退使用其他模型槽位，仍优先使用此处置顶提示词）。',
  player: '作用于输入框「骰子」玩家视角代笔与草稿扩写调用（即便回退使用 main 模型槽位，仍优先使用此处置顶提示词）。',
  architect: '作用于角色卡构建师全部四阶段对话与工具循环调用。',
};

function createEmptyPrompts(): Record<SlotName, string> {
  return {
    main: '',
    back: '',
    memory: '',
    compact: '',
    heartbeat: '',
    state: '',
    player: '',
    architect: '',
  };
}

function normalizePromptText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return normalized.trim() ? normalized : '';
}

export interface AgentPinnedPromptsPanelProps {
  onDirtyChange?: (dirty: boolean) => void;
}

export function AgentPinnedPromptsPanel({
  onDirtyChange,
}: AgentPinnedPromptsPanelProps) {
  const { colors, radii } = useTheme();
  const queryClient = useQueryClient();

  const promptsQuery = useQuery({
    queryKey: queryKeys.agentPrompts,
    queryFn: getAgentPinnedPrompts,
  });

  const serverPrompts = useMemo<Record<SlotName, string>>(() => {
    const base = createEmptyPrompts();
    const raw = promptsQuery.data?.prompts;
    if (!raw) {
      return base;
    }
    for (const slot of ALL_SLOT_NAMES) {
      base[slot] = typeof raw[slot] === 'string' ? raw[slot] : '';
    }
    return base;
  }, [promptsQuery.data]);

  const [drafts, setDrafts] = useState<Record<SlotName, string>>(createEmptyPrompts);
  const [initialized, setInitialized] = useState(false);

  // 常态全部折叠，仅点击具体项才展开
  const [applyAllExpanded, setApplyAllExpanded] = useState(false);
  const [applyAllDraft, setApplyAllDraft] = useState('');
  const [expandedAgent, setExpandedAgent] = useState<SlotName | null>(null);
  const [savingTarget, setSavingTarget] = useState<SlotName | 'all' | 'bulk' | null>(null);
  const [confirmAction, setConfirmAction] = useState<
    | { type: 'apply_all'; text: string }
    | { type: 'clear_all' }
    | null
  >(null);

  useEffect(() => {
    if (!promptsQuery.data) {
      return;
    }
    setDrafts({ ...serverPrompts });
    setInitialized(true);
  }, [promptsQuery.data, serverPrompts]);

  const dirtySlots = useMemo(() => {
    if (!initialized) {
      return [] as SlotName[];
    }
    return ALL_SLOT_NAMES.filter(
      (slot) => normalizePromptText(drafts[slot]) !== normalizePromptText(serverPrompts[slot]),
    );
  }, [drafts, serverPrompts, initialized]);

  const isDirty = dirtySlots.length > 0;

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  const configuredCount = useMemo(
    () => ALL_SLOT_NAMES.filter((slot) => serverPrompts[slot].trim().length > 0).length,
    [serverPrompts],
  );

  const unifiedServerPrompt = useMemo(() => {
    const first = serverPrompts[ALL_SLOT_NAMES[0]];
    if (!first.trim()) {
      return null;
    }
    return ALL_SLOT_NAMES.every((slot) => serverPrompts[slot] === first)
      ? first
      : null;
  }, [serverPrompts]);

  const patchMutation = useMutation({
    mutationFn: patchAgentPinnedPrompts,
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.agentPrompts, res);
      const nextServer = createEmptyPrompts();
      for (const slot of ALL_SLOT_NAMES) {
        nextServer[slot] = res.prompts[slot] ?? '';
      }
      setDrafts((prev) => {
        if (savingTarget === 'all' || savingTarget === 'bulk') {
          return nextServer;
        }
        if (savingTarget) {
          return { ...prev, [savingTarget]: nextServer[savingTarget] };
        }
        return nextServer;
      });
    },
    onSettled: () => {
      setSavingTarget(null);
    },
  });

  const handleToggleApplyAll = () => {
    void Haptics.selectionAsync().catch(() => {});
    setApplyAllExpanded((prev) => {
      const next = !prev;
      if (next && !applyAllDraft.trim() && unifiedServerPrompt) {
        setApplyAllDraft(unifiedServerPrompt);
      }
      return next;
    });
  };

  const handleToggleAgent = (slot: SlotName) => {
    void Haptics.selectionAsync().catch(() => {});
    setExpandedAgent((prev) => (prev === slot ? null : slot));
  };

  const handleSaveSingle = async (slot: SlotName) => {
    setSavingTarget(slot);
    try {
      await patchMutation.mutateAsync({
        prompts: { [slot]: normalizePromptText(drafts[slot]) },
      });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      toast.success(`已保存「${SLOT_META[slot].label}」置顶提示词`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存置顶提示词失败');
    }
  };

  const handleSaveAllDirty = async () => {
    if (dirtySlots.length === 0) {
      return;
    }
    const payload: Partial<Record<SlotName, string>> = {};
    for (const slot of dirtySlots) {
      payload[slot] = normalizePromptText(drafts[slot]);
    }
    setSavingTarget('bulk');
    try {
      await patchMutation.mutateAsync({ prompts: payload });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      toast.success(`已保存 ${dirtySlots.length} 个 Agent 的置顶提示词`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量保存失败');
    }
  };

  const executeApplyToAll = async (rawText: string) => {
    const cleaned = normalizePromptText(rawText);
    setSavingTarget('all');
    try {
      await patchMutation.mutateAsync({ apply_to_all: cleaned });
      setApplyAllDraft(cleaned);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      toast.success(
        cleaned
          ? '已将该置顶提示词应用到全部 7 个 Agent'
          : '已清空全部 Agent 的置顶提示词',
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '统一应用失败');
    }
  };

  const handleRequestApplyToAll = () => {
    const cleaned = normalizePromptText(applyAllDraft);
    if (!cleaned) {
      toast.error('请先输入要应用到全部 Agent 的提示词内容');
      return;
    }
    const hasCustomDivergence =
      configuredCount > 0 && unifiedServerPrompt === null;
    if (hasCustomDivergence || isDirty) {
      setConfirmAction({ type: 'apply_all', text: cleaned });
      return;
    }
    void executeApplyToAll(cleaned);
  };

  if (promptsQuery.isLoading) {
    return (
      <View style={styles.centerBox}>
        <LoadingSpinner label="正在加载置顶提示词配置..." />
      </View>
    );
  }

  if (promptsQuery.isError) {
    return (
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={promptsQuery.isRefetching}
            onRefresh={() => void promptsQuery.refetch()}
            tintColor={colors.accent}
          />
        }
      >
        <SurfaceCard variant="card" style={styles.errorCard}>
          <AlertCircle size={18} color={colors.danger} />
          <Text style={[styles.errorText, { color: colors.danger }]}>
            加载置顶提示词失败：
            {promptsQuery.error instanceof Error
              ? promptsQuery.error.message
              : '请检查后端连接'}
          </Text>
        </SurfaceCard>
      </ScrollView>
    );
  }

  return (
    <>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={promptsQuery.isRefetching}
            onRefresh={() => void promptsQuery.refetch()}
            tintColor={colors.accent}
          />
        }
      >
        {/* 顶部说明与统计 */}
        <View style={styles.introRow}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={[styles.introDesc, { color: colors.foregroundMuted }]}>
              每次调用对应 Agent 时，此处内容将始终置顶于 system_prompt 最开头并换行拼接原有提示词。默认全部折叠隐藏，点击具体项展开。
            </Text>
          </View>
          <PillBadge
            label={`${configuredCount} / ${ALL_SLOT_NAMES.length} 已配置`}
            tone={configuredCount > 0 ? 'accent' : 'neutral'}
            icon={
              <Pin
                size={11}
                color={configuredCount > 0 ? colors.accent : colors.foregroundMuted}
              />
            }
          />
        </View>

        {/* 统一设置并应用到所有 Agent（默认折叠） */}
        <SurfaceCard variant="card" padded={false} style={styles.cardOverflow}>
          <Pressable
            testID="agent-prompts-apply-all-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: applyAllExpanded }}
            onPress={handleToggleApplyAll}
            style={({ pressed }) => [
              styles.rowHeader,
              {
                backgroundColor: pressed ? colors.surfaceActive : 'transparent',
              },
            ]}
          >
            <View
              style={[
                styles.iconWrap,
                {
                  backgroundColor: colors.accentSoft,
                  borderRadius: radii.md,
                },
              ]}
            >
              <CopyCheck size={16} color={colors.accent} />
            </View>
            <View style={styles.rowTextWrap}>
              <View style={styles.rowTitleLine}>
                <Text style={[styles.rowTitle, { color: colors.foreground }]}>
                  统一应用到所有 Agent
                </Text>
                {unifiedServerPrompt ? (
                  <PillBadge
                    label={`全部一致 · ${unifiedServerPrompt.length}字`}
                    tone="accent"
                    icon={<Check size={10} color={colors.accent} />}
                  />
                ) : null}
              </View>
              <Text
                style={[styles.rowDesc, { color: colors.foregroundMuted }]}
                numberOfLines={2}
              >
                编写通用最高优先级指令并一键同步至全部 7 个 Agent
              </Text>
            </View>
            {applyAllExpanded ? (
              <ChevronDown size={18} color={colors.foregroundMuted} />
            ) : (
              <ChevronRight size={18} color={colors.foregroundMuted} />
            )}
          </Pressable>

          {applyAllExpanded ? (
            <View
              style={[
                styles.expandedBody,
                {
                  borderTopColor: colors.border,
                  backgroundColor: colors.surface2,
                },
              ]}
            >
              <TextInput
                testID="agent-prompts-apply-all-input"
                value={applyAllDraft}
                onChangeText={setApplyAllDraft}
                multiline
                textAlignVertical="top"
                placeholder="输入要永久置顶于所有 Agent system_prompt 最开头的指令..."
                placeholderTextColor={colors.foregroundExtraMuted}
                style={[
                  styles.textarea,
                  {
                    backgroundColor: colors.background,
                    borderColor: colors.border,
                    borderRadius: radii.md,
                    color: colors.foreground,
                  },
                ]}
              />
              <Text style={[styles.charCounter, { color: colors.foregroundMuted }]}>
                当前输入：{applyAllDraft.length} 字符
              </Text>
              <View style={styles.actionRow}>
                <PrimaryButton
                  label="清空全部"
                  variant="outline"
                  size="sm"
                  disabled={configuredCount === 0 || patchMutation.isPending}
                  icon={<Eraser size={13} color={colors.danger} />}
                  onPress={() => setConfirmAction({ type: 'clear_all' })}
                  style={{ flex: 1 }}
                />
                <PrimaryButton
                  label="应用到全部"
                  variant="accent"
                  size="sm"
                  loading={savingTarget === 'all'}
                  disabled={!applyAllDraft.trim() || patchMutation.isPending}
                  icon={<CopyCheck size={13} color="#FFFFFF" />}
                  onPress={handleRequestApplyToAll}
                  style={{ flex: 1.4 }}
                />
              </View>
            </View>
          ) : null}
        </SurfaceCard>

        {/* 分组标题 */}
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionLabel, { color: colors.foregroundMuted }]}>
            按 Agent 单独配置（点击展开）
          </Text>
          {expandedAgent ? (
            <Pressable onPress={() => setExpandedAgent(null)} hitSlop={8}>
              <Text style={[styles.collapseAllText, { color: colors.accent }]}>
                收起
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* 7 个 Agent 折叠手风琴列表 */}
        <SurfaceCard variant="card" padded={false} style={styles.cardOverflow}>
          {ALL_SLOT_NAMES.map((slot, index) => {
            const meta = SLOT_META[slot];
            const Icon = meta.icon;
            const isExpanded = expandedAgent === slot;
            const draftVal = drafts[slot] ?? '';
            const serverVal = serverPrompts[slot] ?? '';
            const slotDirty =
              initialized &&
              normalizePromptText(draftVal) !== normalizePromptText(serverVal);
            const hasSavedPrompt = serverVal.trim().length > 0;
            const isSavingThis = savingTarget === slot;

            return (
              <View
                key={slot}
                style={
                  index > 0
                    ? {
                        borderTopWidth: StyleSheet.hairlineWidth * 2,
                        borderTopColor: colors.border,
                      }
                    : undefined
                }
              >
                <Pressable
                  testID={`agent-prompt-row-${slot}`}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: isExpanded }}
                  onPress={() => handleToggleAgent(slot)}
                  style={({ pressed }) => [
                    styles.rowHeader,
                    {
                      backgroundColor: pressed
                        ? colors.surfaceActive
                        : isExpanded
                          ? colors.surface2
                          : 'transparent',
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.iconWrap,
                      {
                        backgroundColor: hasSavedPrompt
                          ? colors.accentSoft
                          : colors.surface2,
                        borderRadius: radii.md,
                      },
                    ]}
                  >
                    <Icon
                      size={16}
                      color={hasSavedPrompt ? colors.accent : colors.foregroundMuted}
                    />
                  </View>

                  <View style={styles.rowTextWrap}>
                    <View style={styles.rowTitleLine}>
                      <Text style={[styles.rowTitle, { color: colors.foreground }]}>
                        {meta.label}
                      </Text>
                      <Text
                        style={[
                          styles.slotTag,
                          {
                            backgroundColor: colors.surface2,
                            color: colors.foregroundMuted,
                          },
                        ]}
                      >
                        {meta.subtitle}
                      </Text>
                      {slotDirty ? <PillBadge label="未保存" tone="warn" /> : null}
                    </View>
                    <Text
                      style={[styles.rowDesc, { color: colors.foregroundMuted }]}
                      numberOfLines={1}
                    >
                      {meta.description}
                    </Text>
                  </View>

                  <View style={styles.rowRight}>
                    <PillBadge
                      label={hasSavedPrompt ? `已置顶·${serverVal.length}` : '未配置'}
                      tone={hasSavedPrompt ? 'accent' : 'neutral'}
                    />
                    {isExpanded ? (
                      <ChevronDown size={17} color={colors.foregroundMuted} />
                    ) : (
                      <ChevronRight size={17} color={colors.foregroundMuted} />
                    )}
                  </View>
                </Pressable>

                {isExpanded ? (
                  <View
                    style={[
                      styles.expandedBody,
                      {
                        borderTopColor: colors.border,
                        backgroundColor: colors.surface2,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.scopeHint, { color: colors.foregroundMuted }]}
                    >
                      {AGENT_SCOPE_HINTS[slot]}
                    </Text>
                    <TextInput
                      testID={`agent-prompt-input-${slot}`}
                      value={draftVal}
                      onChangeText={(text) =>
                        setDrafts((prev) => ({
                          ...prev,
                          [slot]: text,
                        }))
                      }
                      multiline
                      textAlignVertical="top"
                      placeholder={`输入「${meta.label}」的永久置顶系统提示词（留空则不追加）...`}
                      placeholderTextColor={colors.foregroundExtraMuted}
                      style={[
                        styles.textarea,
                        {
                          backgroundColor: colors.background,
                          borderColor: colors.border,
                          borderRadius: radii.md,
                          color: colors.foreground,
                        },
                      ]}
                    />
                    <Text
                      style={[styles.charCounter, { color: colors.foregroundMuted }]}
                    >
                      {draftVal.trim().length > 0
                        ? `共 ${draftVal.length} 字符 · 拼接时自动换行置于顶部`
                        : '未配置置顶提示词'}
                    </Text>
                    <View style={styles.actionRow}>
                      {draftVal.length > 0 ? (
                        <PrimaryButton
                          label="清空"
                          variant="outline"
                          size="sm"
                          disabled={patchMutation.isPending}
                          icon={<Eraser size={13} color={colors.foregroundMuted} />}
                          onPress={() =>
                            setDrafts((prev) => ({ ...prev, [slot]: '' }))
                          }
                        />
                      ) : null}
                      {slotDirty ? (
                        <PrimaryButton
                          label="还原"
                          variant="outline"
                          size="sm"
                          disabled={patchMutation.isPending}
                          icon={<RotateCcw size={13} color={colors.foregroundMuted} />}
                          onPress={() =>
                            setDrafts((prev) => ({ ...prev, [slot]: serverVal }))
                          }
                        />
                      ) : null}
                      <PrimaryButton
                        label="保存"
                        variant="accent"
                        size="sm"
                        loading={isSavingThis}
                        disabled={!slotDirty || patchMutation.isPending}
                        icon={<Save size={13} color="#FFFFFF" />}
                        onPress={() => void handleSaveSingle(slot)}
                        style={{ flex: 1 }}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })}
        </SurfaceCard>

        {/* 多项未保存草稿的统一保存条 */}
        {isDirty ? (
          <SurfaceCard
            variant="card"
            style={[
              styles.dirtyBanner,
              {
                borderColor: colors.directorWarn,
                backgroundColor: colors.card,
              },
            ]}
          >
            <Text style={[styles.dirtyBannerText, { color: colors.foreground }]}>
              有 {dirtySlots.length} 个 Agent 的置顶提示词尚未保存
            </Text>
            <View style={styles.actionRow}>
              <PrimaryButton
                label="放弃全部"
                variant="outline"
                size="sm"
                disabled={patchMutation.isPending}
                icon={<RotateCcw size={13} color={colors.foregroundMuted} />}
                onPress={() => setDrafts({ ...serverPrompts })}
                style={{ flex: 1 }}
              />
              <PrimaryButton
                label="保存全部更改"
                variant="accent"
                size="sm"
                loading={savingTarget === 'bulk'}
                disabled={patchMutation.isPending}
                icon={<Save size={13} color="#FFFFFF" />}
                onPress={() => void handleSaveAllDirty()}
                style={{ flex: 1.4 }}
              />
            </View>
          </SurfaceCard>
        ) : null}
      </ScrollView>

      <ConfirmDialog
        visible={Boolean(confirmAction)}
        destructive={confirmAction?.type === 'clear_all'}
        title={
          confirmAction?.type === 'clear_all'
            ? '确认清空全部置顶提示词？'
            : '确认覆盖所有 Agent？'
        }
        description={
          confirmAction?.type === 'clear_all'
            ? '清空后，全部 7 个 Agent 将不再前置任何自定义系统提示词。'
            : '当前已有独立配置的 Agent 置顶提示词或未保存草稿，继续操作会将全部 7 个 Agent 统一覆盖为本次输入内容。'
        }
        confirmLabel={
          confirmAction?.type === 'clear_all' ? '确认清空全部' : '确认应用到所有'
        }
        cancelLabel="取消"
        loading={savingTarget === 'all'}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          if (!confirmAction) {
            return;
          }
          const action = confirmAction;
          setConfirmAction(null);
          if (action.type === 'clear_all') {
            void executeApplyToAll('');
          } else {
            void executeApplyToAll(action.text);
          }
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 32,
    gap: 12,
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 48,
  },
  errorCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  errorText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 19,
  },
  introRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  introDesc: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  cardOverflow: {
    overflow: 'hidden',
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
    marginTop: 2,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  collapseAllText: {
    fontSize: 12,
    fontWeight: '600',
  },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  iconWrap: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowTextWrap: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rowTitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  rowTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  slotTag: {
    fontSize: 10.5,
    fontFamily: 'monospace',
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    overflow: 'hidden',
  },
  rowDesc: {
    fontSize: 12,
    lineHeight: 16,
  },
  rowRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  expandedBody: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    gap: 10,
  },
  scopeHint: {
    fontSize: 11.5,
    lineHeight: 17,
  },
  textarea: {
    minHeight: 112,
    maxHeight: 240,
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 11,
    paddingVertical: 10,
    fontSize: 12.5,
    lineHeight: 19,
  },
  charCounter: {
    fontSize: 11,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  dirtyBanner: {
    gap: 10,
  },
  dirtyBannerText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
});
