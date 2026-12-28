import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  FileUp,
  RotateCcw,
  Sparkles,
  Star,
  Trash2,
} from 'lucide-react-native';
import {
  deleteStylePreset,
  downloadStylePresetToFile,
  getStylePresetDetail,
  importStylePresetFile,
  listStylePresets,
  patchRuntimeSettings,
  patchStylePreset,
  queryKeys,
} from '@/api/endpoints';
import type {
  StylePresetDetail,
  StylePresetPromptItem,
  StylePresetSlotOverride,
} from '@/api/types';
import { ConfirmDialog, LoadingSpinner, toast } from '@/components/common';
import {
  EmptyState,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
  SwitchRow,
} from '@/components/ui';
import { saveDownloadedFileToUserStorage } from '@/lib/fileSave';
import { useTheme } from '@/theme';

type EditorSubTab = 'groups' | 'entries' | 'policy';

const SLOT_LABEL_MAP: Record<string, string> = {
  pre_char: '前置冻结 · 角色前',
  post_char: '前置冻结 · 角色后',
  post_history: '后置近因 · 当轮尾部',
  in_chat_depth: '深度注入 · 尾部收敛',
};

/**
 * 移动端全局设置 -> 酒馆文风预设管理面板：
 * 支持导入酒馆 Chat Completion JSON 预设、设置全局默认、Lite/还原一键切换、
 * 单选胶囊组与折叠多选分区开关、全量条目位置编排以及注入策略与采样配置。
 */
export function StylePresetsPanel() {
  const { colors, radii } = useTheme();
  const queryClient = useQueryClient();

  const listQuery = useQuery({
    queryKey: queryKeys.stylePresets,
    queryFn: listStylePresets,
    staleTime: 15_000,
  });

  const presets = listQuery.data?.presets ?? [];
  const defaultPresetId = listQuery.data?.default_style_preset_id ?? null;

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [subTab, setSubTab] = useState<EditorSubTab>('groups');
  const [collapsedGroups, setCollapsedGroups] = useState<
    Record<string, boolean>
  >({});
  const [deleteTarget, setDeleteTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    if (presets.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !presets.some((p) => p.id === selectedId)) {
      setSelectedId(defaultPresetId ?? presets[0].id);
    }
  }, [presets, selectedId, defaultPresetId]);

  const detailQuery = useQuery({
    queryKey: queryKeys.stylePresetDetail(selectedId ?? ''),
    queryFn: () => getStylePresetDetail(selectedId!),
    enabled: Boolean(selectedId),
  });

  const detail = detailQuery.data ?? null;

  const promptById = useMemo(() => {
    const map = new Map<string, StylePresetPromptItem>();
    if (detail) {
      for (const item of detail.prompts) {
        map.set(item.identifier, item);
      }
    }
    return map;
  }, [detail]);

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.stylePresets });
    void queryClient.invalidateQueries({ queryKey: queryKeys.runtimeSettings });
    void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
    if (selectedId) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.stylePresetDetail(selectedId),
      });
    }
  };

  const importMutation = useMutation({
    mutationFn: (asset: {
      uri: string;
      name: string;
      mimeType?: string;
      size?: number;
    }) =>
      importStylePresetFile(
        {
          fileUri: asset.uri,
          fileName: asset.name,
          mimeType: asset.mimeType || 'application/json',
          sizeBytes: asset.size,
        },
        { setAsDefault: presets.length === 0 },
      ),
    onSuccess: (created) => {
      setSelectedId(created.id);
      invalidateAll();
      const autoDisabled = Array.isArray(created.import_report?.auto_disabled)
        ? created.import_report.auto_disabled.length
        : 0;
      toast.success(
        autoDisabled > 0
          ? `已导入「${created.name}」（自动休眠 ${autoDisabled} 个重叠外壳区块）`
          : `已导入文风预设「${created.name}」`,
      );
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '导入酒馆预设失败');
    },
  });

  const setDefaultMutation = useMutation({
    mutationFn: (nextId: string | null) =>
      patchRuntimeSettings({ default_style_preset_id: nextId }),
    onSuccess: (_res, nextId) => {
      invalidateAll();
      toast.success(nextId ? '已设为全局默认文风预设' : '已取消全局默认文风预设');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '更新全局默认预设失败');
    },
  });

  const patchPresetMutation = useMutation({
    mutationFn: ({
      id,
      body,
    }: {
      id: string;
      body: Parameters<typeof patchStylePreset>[1];
    }) => patchStylePreset(id, body),
    onSuccess: (updated: StylePresetDetail) => {
      queryClient.setQueryData(queryKeys.stylePresetDetail(updated.id), updated);
      invalidateAll();
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存预设更改失败');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteStylePreset(id),
    onSuccess: () => {
      setDeleteTarget(null);
      setSelectedId(null);
      invalidateAll();
      toast.success('已删除该文风预设并清理关联引用');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除预设失败');
    },
  });

  const handlePickPresetJson = async () => {
    try {
      const res = await DocumentPicker.getDocumentAsync({
        type: ['application/json', 'text/plain', '*/*'],
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (res.canceled || !res.assets || res.assets.length === 0) {
        return;
      }
      const asset = res.assets[0];
      importMutation.mutate({
        uri: asset.uri,
        name: asset.name || 'preset.json',
        mimeType: asset.mimeType || 'application/json',
        size: asset.size,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '选择预设文件失败');
    }
  };

  const handleExportPreset = async () => {
    if (!detail || exporting) {
      return;
    }
    setExporting(true);
    try {
      const safeName = (detail.name || detail.id).replace(/[\\/:*?"<>|]/g, '_');
      const fileName = `${safeName}.json`;
      const baseDir =
        FileSystem.cacheDirectory ?? FileSystem.documentDirectory ?? '';
      const localUri = `${baseDir}${fileName}`;
      await downloadStylePresetToFile(detail.id, localUri);
      const msg = await saveDownloadedFileToUserStorage({
        localUri,
        fileName,
        mimeType: 'application/json',
      });
      toast.success(msg);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出预设失败');
    } finally {
      setExporting(false);
    }
  };

  const handleRadioSelect = (groupIds: string[], clickedId: string) => {
    if (!detail) {
      return;
    }
    const alreadyOn = Boolean(promptById.get(clickedId)?.enabled);
    const toggleMap: Record<string, boolean> = {};
    for (const gid of groupIds) {
      toggleMap[gid] = alreadyOn ? false : gid === clickedId;
    }
    patchPresetMutation.mutate({
      id: detail.id,
      body: { toggle_map: toggleMap },
    });
  };

  const handleToggleItem = (identifier: string, enabled: boolean) => {
    if (!detail) {
      return;
    }
    patchPresetMutation.mutate({
      id: detail.id,
      body: { toggle_map: { [identifier]: enabled } },
    });
  };

  const handleSlotOverride = (
    identifier: string,
    slot: StylePresetSlotOverride,
  ) => {
    if (!detail) {
      return;
    }
    patchPresetMutation.mutate({
      id: detail.id,
      body: { slot_override_map: { [identifier]: slot } },
    });
  };

  const isBusy = patchPresetMutation.isPending || setDefaultMutation.isPending;

  if (listQuery.isLoading) {
    return <LoadingSpinner label="正在加载文风预设..." />;
  }

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
    >
      {/* 顶部导入与说明卡 */}
      <SurfaceCard variant="card" style={{ gap: 10 }}>
        <View style={styles.headerRow}>
          <BookOpen size={17} color={colors.accent} />
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
            酒馆文风预设（SillyTavern）
          </Text>
        </View>
        <Text style={[styles.desc, { color: colors.foregroundMuted }]}>
          导入酒馆 Chat Completion JSON 预设后，同步作用于前台演员（MainAgent）与玩家帮写/扩写（PlayerAssist）。系统会自动分离静态前缀与当轮尾部近因区块，保护 Prompt Cache 命中率，并自动休眠重叠输出标签外壳。
        </Text>
        <PrimaryButton
          label={importMutation.isPending ? '正在解析导入...' : '导入酒馆预设 (.json)'}
          variant="primary"
          fullWidth
          loading={importMutation.isPending}
          icon={<FileUp size={15} color={colors.primaryFg} />}
          onPress={() => void handlePickPresetJson()}
        />
      </SurfaceCard>

      {presets.length === 0 ? (
        <EmptyState
          title="尚未导入任何酒馆文风预设"
          description="点击上方按钮选择本地 .json 预设文件，即可按分组开关自由调节文风、对白与篇幅档位。"
        />
      ) : (
        <>
          {/* 已导入预设切换胶囊 */}
          <SurfaceCard variant="card" style={{ gap: 10 }}>
            <Text style={[styles.subHeading, { color: colors.foreground }]}>
              已导入预设（{presets.length}）
            </Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: 8 }}
            >
              {presets.map((p) => {
                const active = p.id === selectedId;
                return (
                  <Pressable
                    key={p.id}
                    onPress={() => setSelectedId(p.id)}
                    style={[
                      styles.presetChip,
                      {
                        borderColor: active ? colors.accent : colors.border,
                        backgroundColor: active
                          ? colors.accentSoft
                          : colors.background,
                        borderRadius: radii.md,
                      },
                    ]}
                  >
                    <View style={styles.chipInnerRow}>
                      {p.is_default ? (
                        <Star size={12} color={colors.accent} />
                      ) : null}
                      <Text
                        style={{
                          fontSize: 12.5,
                          fontWeight: active ? '600' : '500',
                          color: active ? colors.accent : colors.foreground,
                        }}
                      >
                        {p.name}
                      </Text>
                    </View>
                    <Text
                      style={{
                        fontSize: 11,
                        color: colors.foregroundMuted,
                      }}
                    >
                      {p.enabled_entries}/{p.total_entries} 条启用
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </SurfaceCard>

          {detailQuery.isLoading || !detail ? (
            <View style={{ paddingVertical: 24, alignItems: 'center' }}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : (
            <>
              {/* 当前预设总览与快捷操作 */}
              <SurfaceCard variant="card" style={{ gap: 10 }}>
                <View style={styles.headerBetween}>
                  <View style={{ flex: 1, gap: 4 }}>
                    <View style={styles.chipInnerRow}>
                      <Text
                        style={[
                          styles.sectionTitle,
                          { color: colors.foreground },
                        ]}
                      >
                        {detail.name}
                      </Text>
                      {detail.is_default ? (
                        <PillBadge label="全局默认" tone="online" />
                      ) : null}
                    </View>
                    <Text
                      style={{
                        fontSize: 11.5,
                        color: colors.foregroundMuted,
                      }}
                    >
                      前缀约 {detail.pre_chat_tokens_est} tok · 尾部约{' '}
                      {detail.post_history_tokens_est} tok · 启用{' '}
                      {detail.enabled_entries}/{detail.total_entries} 条
                    </Text>
                  </View>
                </View>

                <View style={styles.actionWrap}>
                  <PrimaryButton
                    label={detail.is_default ? '取消全局默认' : '设为全局默认'}
                    variant={detail.is_default ? 'secondary' : 'accent'}
                    size="sm"
                    disabled={isBusy}
                    icon={<Star size={13} color={detail.is_default ? colors.foreground : '#FFFFFF'} />}
                    onPress={() =>
                      setDefaultMutation.mutate(
                        detail.is_default ? null : detail.id,
                      )
                    }
                  />
                  {detail.has_lite_profile ? (
                    <PrimaryButton
                      label="应用 Lite 精简档"
                      variant="secondary"
                      size="sm"
                      disabled={isBusy}
                      icon={<Sparkles size={13} color={colors.accent} />}
                      onPress={() =>
                        patchPresetMutation.mutate(
                          { id: detail.id, body: { apply_profile: 'lite' } },
                          { onSuccess: () => toast.success('已切换至 Lite 精简档') },
                        )
                      }
                    />
                  ) : null}
                  <PrimaryButton
                    label="还原默认"
                    variant="secondary"
                    size="sm"
                    disabled={isBusy}
                    icon={<RotateCcw size={13} color={colors.foreground} />}
                    onPress={() =>
                      patchPresetMutation.mutate(
                        { id: detail.id, body: { apply_profile: 'default' } },
                        { onSuccess: () => toast.success('已还原该预设默认开关') },
                      )
                    }
                  />
                  <PrimaryButton
                    label={exporting ? '导出中...' : '导出'}
                    variant="secondary"
                    size="sm"
                    disabled={exporting}
                    icon={<Download size={13} color={colors.foreground} />}
                    onPress={() => void handleExportPreset()}
                  />
                  <PrimaryButton
                    label="删除"
                    variant="danger"
                    size="sm"
                    disabled={deleteMutation.isPending}
                    icon={<Trash2 size={13} color="#FFFFFF" />}
                    onPress={() =>
                      setDeleteTarget({ id: detail.id, name: detail.name })
                    }
                  />
                </View>

                {/* 子视图切换 */}
                <View style={styles.subTabRow}>
                  {(
                    [
                      ['groups', '分组开关'],
                      ['entries', '条目编排'],
                      ['policy', '策略与采样'],
                    ] as const
                  ).map(([tabId, label]) => {
                    const active = subTab === tabId;
                    return (
                      <Pressable
                        key={tabId}
                        onPress={() => setSubTab(tabId)}
                        style={[
                          styles.subTabBtn,
                          {
                            borderColor: active ? colors.accent : colors.border,
                            backgroundColor: active
                              ? colors.accentSoft
                              : colors.background,
                            borderRadius: radii.md,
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
                          {label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </SurfaceCard>

              {/* 子视图 1：分组开关 */}
              {subTab === 'groups' ? (
                <View style={{ gap: 10 }}>
                  {detail.ui_groups.map((group) => {
                    const isRadio = group.kind === 'radio';
                    const isCollapsed =
                      collapsedGroups[group.id] ?? group.collapsed_by_default;
                    const groupIds = group.items.map((o) => o.identifier);
                    const enabledInGroup = group.items.filter((o) =>
                      Boolean(promptById.get(o.identifier)?.enabled),
                    ).length;

                    if (isRadio) {
                      return (
                        <SurfaceCard
                          key={group.id}
                          variant="card"
                          style={{ gap: 8 }}
                        >
                          <View style={styles.headerBetween}>
                            <Text
                              style={[
                                styles.subHeading,
                                { color: colors.foreground },
                              ]}
                            >
                              {group.title}
                            </Text>
                            <PillBadge
                              label={enabledInGroup > 0 ? '单选已选' : '未选'}
                              tone={enabledInGroup > 0 ? 'accent' : 'neutral'}
                            />
                          </View>
                          <View style={styles.capsuleWrap}>
                            {group.items.map((opt) => {
                              const active = Boolean(
                                promptById.get(opt.identifier)?.enabled,
                              );
                              return (
                                <Pressable
                                  key={opt.identifier}
                                  disabled={isBusy}
                                  onPress={() =>
                                    handleRadioSelect(groupIds, opt.identifier)
                                  }
                                  style={[
                                    styles.radioChip,
                                    {
                                      borderColor: active
                                        ? colors.accent
                                        : colors.border,
                                      backgroundColor: active
                                        ? colors.accent
                                        : colors.background,
                                      borderRadius: radii.md,
                                    },
                                  ]}
                                >
                                  {active ? (
                                    <Check size={12} color="#FFFFFF" />
                                  ) : null}
                                  <Text
                                    style={{
                                      fontSize: 12,
                                      fontWeight: active ? '600' : '500',
                                      color: active
                                        ? '#FFFFFF'
                                        : colors.foreground,
                                    }}
                                  >
                                    {opt.label}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        </SurfaceCard>
                      );
                    }

                    return (
                      <SurfaceCard
                        key={group.id}
                        variant="card"
                        style={{ gap: 8 }}
                      >
                        <Pressable
                          onPress={() =>
                            setCollapsedGroups((prev) => ({
                              ...prev,
                              [group.id]: !isCollapsed,
                            }))
                          }
                          style={styles.headerBetween}
                        >
                          <View style={styles.chipInnerRow}>
                            {isCollapsed ? (
                              <ChevronRight
                                size={15}
                                color={colors.foregroundMuted}
                              />
                            ) : (
                              <ChevronDown
                                size={15}
                                color={colors.foregroundMuted}
                              />
                            )}
                            <Text
                              style={[
                                styles.subHeading,
                                { color: colors.foreground },
                              ]}
                            >
                              {group.title}
                            </Text>
                          </View>
                          <PillBadge
                            label={`${enabledInGroup}/${group.items.length}`}
                            tone={enabledInGroup > 0 ? 'online' : 'neutral'}
                          />
                        </Pressable>

                        {!isCollapsed ? (
                          <View style={{ gap: 2 }}>
                            {group.items.map((opt) => {
                              const item = promptById.get(opt.identifier);
                              const active = Boolean(item?.enabled);
                              return (
                                <SwitchRow
                                  key={opt.identifier}
                                  title={opt.label}
                                  description={
                                    item?.auto_disabled_reason ?? undefined
                                  }
                                  value={active}
                                  disabled={isBusy}
                                  onValueChange={(next) =>
                                    handleToggleItem(opt.identifier, next)
                                  }
                                />
                              );
                            })}
                          </View>
                        ) : null}
                      </SurfaceCard>
                    );
                  })}
                </View>
              ) : null}

              {/* 子视图 2：条目编排 */}
              {subTab === 'entries' ? (
                <SurfaceCard variant="card" style={{ gap: 10 }}>
                  <Text
                    style={[styles.desc, { color: colors.foregroundMuted }]}
                  >
                    以下列出所有有效提示词条目（不含分隔符与系统占位标记）。可单独启停或强制覆盖上下文落位。
                  </Text>
                  {detail.prompts
                    .filter((p) => !p.marker && !p.is_separator)
                    .map((item) => {
                      const effectiveSlot =
                        item.slot_override === 'auto'
                          ? item.section_hint
                          : item.slot_override;
                      return (
                        <View
                          key={item.identifier}
                          style={[
                            styles.entryCard,
                            {
                              borderColor: colors.borderSubtle,
                              backgroundColor: colors.background,
                              borderRadius: radii.md,
                            },
                          ]}
                        >
                          <SwitchRow
                            title={item.name}
                            description={
                              item.auto_disabled_reason
                                ? `${SLOT_LABEL_MAP[effectiveSlot] ?? effectiveSlot} · ${item.auto_disabled_reason}`
                                : `${SLOT_LABEL_MAP[effectiveSlot] ?? effectiveSlot} · ${item.content.length} 字符`
                            }
                            value={item.enabled}
                            disabled={isBusy}
                            onValueChange={(next) =>
                              handleToggleItem(item.identifier, next)
                            }
                          />
                          <View style={styles.slotChipsRow}>
                            {(
                              [
                                ['auto', '自动'],
                                ['pre_char', '角色前'],
                                ['post_char', '角色后'],
                                ['post_history', '当轮尾部'],
                              ] as const
                            ).map(([slotId, label]) => {
                              const selected = item.slot_override === slotId;
                              return (
                                <Pressable
                                  key={slotId}
                                  disabled={isBusy}
                                  onPress={() =>
                                    handleSlotOverride(item.identifier, slotId)
                                  }
                                  style={[
                                    styles.miniSlotChip,
                                    {
                                      borderColor: selected
                                        ? colors.accent
                                        : colors.border,
                                      backgroundColor: selected
                                        ? colors.accentSoft
                                        : colors.card,
                                      borderRadius: radii.sm,
                                    },
                                  ]}
                                >
                                  <Text
                                    style={{
                                      fontSize: 11,
                                      color: selected
                                        ? colors.accent
                                        : colors.foregroundMuted,
                                      fontWeight: selected ? '600' : '400',
                                    }}
                                  >
                                    {label}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        </View>
                      );
                    })}
                </SurfaceCard>
              ) : null}

              {/* 子视图 3：注入策略、采样与正则净化 */}
              {subTab === 'policy' ? (
                <View style={{ gap: 10 }}>
                  <SurfaceCard variant="card" style={{ gap: 4 }}>
                    <Text
                      style={[styles.subHeading, { color: colors.foreground }]}
                    >
                      上下文注入与推理协议
                    </Text>
                    <SwitchRow
                      title="后置规则落于当轮尾部（推荐）"
                      description="关闭则拼入静态系统前缀末尾，以牺牲近因注意力换取最大缓存命中"
                      value={
                        detail.policy.post_history_placement === 'tail_ephemeral'
                      }
                      disabled={isBusy}
                      onValueChange={(next) =>
                        patchPresetMutation.mutate({
                          id: detail.id,
                          body: {
                            policy: {
                              post_history_placement: next
                                ? 'tail_ephemeral'
                                : 'system_end',
                            },
                          },
                        })
                      }
                    />
                    <SwitchRow
                      title="强制开启中文思考链协议"
                      description="启用推理模型思考模式时，约束内部思考与计划全程使用简体中文，杜绝英文蹦词"
                      value={detail.policy.enforce_chinese_reasoning}
                      disabled={isBusy}
                      onValueChange={(next) =>
                        patchPresetMutation.mutate({
                          id: detail.id,
                          body: {
                            policy: { enforce_chinese_reasoning: next },
                          },
                        })
                      }
                    />
                    <SwitchRow
                      title="自动解包重叠外壳标签"
                      description="若模型惯性输出 <正文>/<摘要>/<预演> 等酒馆外壳，流结束后自动抽取正文并剥离残余标签"
                      value={detail.policy.auto_unwrap_output_blocks}
                      disabled={isBusy}
                      onValueChange={(next) =>
                        patchPresetMutation.mutate({
                          id: detail.id,
                          body: {
                            policy: { auto_unwrap_output_blocks: next },
                          },
                        })
                      }
                    />
                    <SwitchRow
                      title="深度条目收敛到当轮尾部（保护缓存）"
                      description="开启后将 depth 深度条目归并至当轮末尾，避免改动历史消息破坏前缀缓存"
                      value={
                        detail.policy.depth_injection_policy === 'clamp_to_tail'
                      }
                      disabled={isBusy}
                      onValueChange={(next) =>
                        patchPresetMutation.mutate({
                          id: detail.id,
                          body: {
                            policy: {
                              depth_injection_policy: next
                                ? 'clamp_to_tail'
                                : 'strict_depth',
                            },
                          },
                        })
                      }
                    />
                  </SurfaceCard>

                  <SurfaceCard variant="card" style={{ gap: 6 }}>
                    <Text
                      style={[styles.subHeading, { color: colors.foreground }]}
                    >
                      采样参数透传
                    </Text>
                    <SwitchRow
                      title="启用预设附带采样参数"
                      description={`Temperature: ${detail.sampling.temperature ?? '跟随槽位'} · Top-P: ${detail.sampling.top_p ?? '默认'} · Freq: ${detail.sampling.frequency_penalty ?? '默认'} · Pres: ${detail.sampling.presence_penalty ?? '默认'}`}
                      value={detail.sampling.apply_sampling}
                      disabled={isBusy}
                      onValueChange={(next) =>
                        patchPresetMutation.mutate({
                          id: detail.id,
                          body: { sampling: { apply_sampling: next } },
                        })
                      }
                    />
                  </SurfaceCard>

                  {detail.regex_rules.length > 0 ? (
                    <SurfaceCard variant="card" style={{ gap: 6 }}>
                      <Text
                        style={[
                          styles.subHeading,
                          { color: colors.foreground },
                        ]}
                      >
                        文本正则净化规则（{detail.regex_rules.length}）
                      </Text>
                      {detail.regex_rules.map((rule) => (
                        <SwitchRow
                          key={rule.id}
                          title={rule.name}
                          description={
                            !rule.compatible
                              ? `已自动跳过：${rule.skip_reason || '含 Python 不支持的正则语法'}`
                              : `${rule.prompt_only ? '发给模型前净化' : '输出显示净化'}`
                          }
                          value={rule.compatible && rule.enabled}
                          disabled={isBusy || !rule.compatible}
                          onValueChange={(next) => {
                            const updatedRules = detail.regex_rules.map((r) =>
                              r.id === rule.id ? { ...r, enabled: next } : r,
                            );
                            patchPresetMutation.mutate({
                              id: detail.id,
                              body: { regex_rules: updatedRules },
                            });
                          }}
                        />
                      ))}
                    </SurfaceCard>
                  ) : null}
                </View>
              ) : null}
            </>
          )}
        </>
      )}

      <ConfirmDialog
        visible={Boolean(deleteTarget)}
        destructive
        title="确认删除文风预设"
        description={`确定删除「${deleteTarget?.name ?? ''}」吗？引用它的角色卡将自动切回默认或停用状态。`}
        confirmLabel="确认删除"
        cancelLabel="取消"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) {
            deleteMutation.mutate(deleteTarget.id);
          }
        }}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  content: {
    padding: 16,
    paddingBottom: 36,
    gap: 12,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  headerBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  subHeading: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  desc: {
    fontSize: 12,
    lineHeight: 18,
  },
  presetChip: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 3,
  },
  chipInnerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  actionWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  subTabRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 2,
  },
  subTabBtn: {
    flex: 1,
    borderWidth: 1,
    paddingVertical: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  capsuleWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 7,
  },
  radioChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  entryCard: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingBottom: 10,
  },
  slotChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingTop: 4,
  },
  miniSlotChip: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
});
