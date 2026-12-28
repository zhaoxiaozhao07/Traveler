import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  RotateCcw,
} from 'lucide-react-native';
import {
  getStylePresetDetail,
  listStylePresets,
  patchCardConfig,
  queryKeys,
} from '@/api/endpoints';
import type {
  CardRecord,
  CardStylePresetOverrides,
  StylePresetMode,
} from '@/api/types';
import { toast } from '@/components/common';
import { PillBadge, PrimaryButton, SurfaceCard } from '@/components/ui';
import { useTheme } from '@/theme';

export interface CardStylePresetPanelProps {
  card: CardRecord;
  pinnedMainPromptChars: number;
  pinnedPromptsEnabled: boolean;
  onDisablePinnedPrompts: () => void;
}

const EMPTY_OVERRIDES: CardStylePresetOverrides = {
  enabled_identifiers: [],
  disabled_identifiers: [],
  content_overrides: {},
  policy_overrides: {},
};

/**
 * 移动端单卡设置 -> 酒馆文风预设绑定与单卡局部覆写区块。
 */
export function CardStylePresetPanel({
  card,
  pinnedMainPromptChars,
  pinnedPromptsEnabled,
  onDisablePinnedPrompts,
}: CardStylePresetPanelProps) {
  const { colors, radii } = useTheme();
  const queryClient = useQueryClient();
  const [overridesExpanded, setOverridesExpanded] = useState(false);

  const presetsListQuery = useQuery({
    queryKey: queryKeys.stylePresets,
    queryFn: listStylePresets,
    staleTime: 15_000,
  });

  const presets = presetsListQuery.data?.presets ?? [];
  const defaultPresetId = presetsListQuery.data?.default_style_preset_id ?? null;

  const mode: StylePresetMode = card.style_preset_mode ?? 'inherit';
  const effectivePresetId =
    mode === 'off'
      ? null
      : mode === 'custom'
        ? (card.style_preset_id ?? null)
        : defaultPresetId;

  const detailQuery = useQuery({
    queryKey: queryKeys.stylePresetDetail(effectivePresetId ?? ''),
    queryFn: () => getStylePresetDetail(effectivePresetId!),
    enabled: Boolean(effectivePresetId),
  });

  const detail = detailQuery.data ?? null;
  const overrides: CardStylePresetOverrides =
    card.style_preset_overrides ?? EMPTY_OVERRIDES;

  const updateCardMutation = useMutation({
    mutationFn: (payload: Parameters<typeof patchCardConfig>[1]) =>
      patchCardConfig(card.id, payload),
    onSuccess: (updatedCard) => {
      queryClient.setQueryData<CardRecord[]>(queryKeys.cards, (prev) =>
        prev?.map((item) => (item.id === updatedCard.id ? updatedCard : item)),
      );
      queryClient.setQueryData(queryKeys.card(updatedCard.id), updatedCard);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '更新单卡文风预设失败');
    },
  });

  const effectiveEnabledMap = useMemo(() => {
    const map = new Map<string, boolean>();
    if (!detail) {
      return map;
    }
    const enSet = new Set(overrides.enabled_identifiers ?? []);
    const disSet = new Set(overrides.disabled_identifiers ?? []);
    const autoOff = new Set<string>();
    for (const grp of detail.ui_groups) {
      if (grp.kind !== 'radio') {
        continue;
      }
      const gIds = grp.items.map((o) => o.identifier);
      if (gIds.some((id) => enSet.has(id))) {
        for (const id of gIds) {
          if (!enSet.has(id)) {
            autoOff.add(id);
          }
        }
      }
    }
    for (const p of detail.prompts) {
      let enabled = p.enabled;
      if (disSet.has(p.identifier) || autoOff.has(p.identifier)) {
        enabled = false;
      }
      if (enSet.has(p.identifier)) {
        enabled = true;
      }
      map.set(p.identifier, enabled);
    }
    return map;
  }, [detail, overrides]);

  const overrideCount =
    (overrides.enabled_identifiers?.length ?? 0) +
    (overrides.disabled_identifiers?.length ?? 0);

  const handleModeChange = (nextMode: StylePresetMode) => {
    if (nextMode === 'custom') {
      const targetId =
        card.style_preset_id ?? defaultPresetId ?? presets[0]?.id ?? null;
      if (!targetId) {
        toast.warn('请先在全局设置「文风预设」中导入预设文件');
        return;
      }
      updateCardMutation.mutate(
        { style_preset_mode: 'custom', style_preset_id: targetId },
        { onSuccess: () => toast.success('已切换为单卡专属文风预设') },
      );
      return;
    }
    updateCardMutation.mutate(
      { style_preset_mode: nextMode },
      {
        onSuccess: () =>
          toast.success(
            nextMode === 'off'
              ? '已停用本卡文风预设'
              : '已切换为跟随全局默认文风预设',
          ),
      },
    );
  };

  const handleRadioOverride = (groupIds: string[], clickedId: string) => {
    if (!detail) {
      return;
    }
    const currentlyActive = Boolean(effectiveEnabledMap.get(clickedId));
    const nextEn = new Set(overrides.enabled_identifiers ?? []);
    const nextDis = new Set(overrides.disabled_identifiers ?? []);

    for (const gid of groupIds) {
      nextEn.delete(gid);
      nextDis.delete(gid);
      const baseEnabled = Boolean(
        detail.prompts.find((p) => p.identifier === gid)?.enabled,
      );
      const wantOn = currentlyActive ? false : gid === clickedId;
      if (wantOn !== baseEnabled) {
        if (wantOn) {
          nextEn.add(gid);
        } else {
          nextDis.add(gid);
        }
      }
    }

    updateCardMutation.mutate({
      style_preset_overrides: {
        ...overrides,
        enabled_identifiers: Array.from(nextEn),
        disabled_identifiers: Array.from(nextDis),
      },
    });
  };

  const handleResetOverrides = () => {
    updateCardMutation.mutate(
      { style_preset_overrides: EMPTY_OVERRIDES },
      { onSuccess: () => toast.success('已恢复全局预设默认档位') },
    );
  };

  const defaultPresetName =
    presets.find((p) => p.id === defaultPresetId)?.name ?? '未设置';

  return (
    <SurfaceCard variant="card" style={{ gap: 11 }}>
      <View style={styles.headerBetween}>
        <View style={styles.rowCenter}>
          <BookOpen size={16} color={colors.accent} />
          <Text style={[styles.title, { color: colors.foreground }]}>
            酒馆文风预设
          </Text>
        </View>
        <PillBadge
          label={
            effectivePresetId
              ? (detail?.name ?? card.effective_style_preset_name ?? '已启用')
              : mode === 'off'
                ? '已停用'
                : '未配置默认'
          }
          tone={effectivePresetId ? 'online' : 'neutral'}
        />
      </View>

      <Text style={[styles.desc, { color: colors.foregroundMuted }]}>
        同步作用于前台演员（MainAgent）与玩家帮写/扩写（PlayerAssist），自动适配玩家视角与帮写字数档位，不改动磁盘角色卡与历史消息；支持在单卡上单独调整字数、文风与对白档位。
      </Text>

      {/* 三态模式切换 */}
      <View style={styles.modeRow}>
        {(
          [
            { id: 'inherit', label: `跟随全局（${defaultPresetName}）` },
            { id: 'custom', label: '专属预设' },
            { id: 'off', label: '停用' },
          ] as const
        ).map((opt) => {
          const active = mode === opt.id;
          return (
            <Pressable
              key={opt.id}
              disabled={updateCardMutation.isPending}
              onPress={() => handleModeChange(opt.id)}
              style={[
                styles.modeBtn,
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
                numberOfLines={1}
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

      {/* 专属预设选择胶囊 */}
      {mode === 'custom' && presets.length > 0 ? (
        <View style={styles.wrapRow}>
          {presets.map((p) => {
            const selected = card.style_preset_id === p.id;
            return (
              <Pressable
                key={p.id}
                disabled={updateCardMutation.isPending}
                onPress={() =>
                  updateCardMutation.mutate(
                    {
                      style_preset_id: p.id,
                      style_preset_overrides: EMPTY_OVERRIDES,
                    },
                    { onSuccess: () => toast.success(`已绑定专属预设「${p.name}」`) },
                  )
                }
                style={[
                  styles.chip,
                  {
                    borderColor: selected ? colors.accent : colors.border,
                    backgroundColor: selected
                      ? colors.accent
                      : colors.background,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: selected ? '600' : '500',
                    color: selected ? '#FFFFFF' : colors.foreground,
                  }}
                >
                  {p.name}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* 与全局置顶系统提示词冲突提示 */}
      {effectivePresetId && pinnedPromptsEnabled && pinnedMainPromptChars > 0 ? (
        <View
          style={[
            styles.warnBox,
            {
              backgroundColor: colors.warnSoft,
              borderColor: colors.directorWarn,
              borderRadius: radii.md,
            },
          ]}
        >
          <View style={styles.rowCenter}>
            <AlertTriangle size={14} color={colors.directorWarn} />
            <Text
              style={{
                flex: 1,
                fontSize: 11.5,
                lineHeight: 16,
                color: colors.directorWarn,
              }}
            >
              本卡同时开启了全局置顶系统提示词（{pinnedMainPromptChars} 字符），可能与文风预设产生规则冲突。
            </Text>
          </View>
          <PrimaryButton
            label="一键关闭本卡置顶提示词"
            variant="secondary"
            size="sm"
            onPress={onDisablePinnedPrompts}
          />
        </View>
      ) : null}

      {/* 本卡单选组局部覆写 */}
      {detail && detail.ui_groups.some((g) => g.kind === 'radio') ? (
        <View
          style={[
            styles.overrideBox,
            {
              borderColor: colors.borderSubtle,
              backgroundColor: colors.background,
              borderRadius: radii.md,
            },
          ]}
        >
          <View style={styles.headerBetween}>
            <Pressable
              onPress={() => setOverridesExpanded((v) => !v)}
              style={[styles.rowCenter, { flex: 1, paddingVertical: 4 }]}
            >
              {overridesExpanded ? (
                <ChevronDown size={15} color={colors.foregroundMuted} />
              ) : (
                <ChevronRight size={15} color={colors.foregroundMuted} />
              )}
              <Text
                style={{
                  fontSize: 12.5,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                本卡档位局部覆写
              </Text>
              {overrideCount > 0 ? (
                <PillBadge label={`已改 ${overrideCount} 项`} tone="accent" />
              ) : null}
            </Pressable>
            {overrideCount > 0 ? (
              <Pressable
                disabled={updateCardMutation.isPending}
                onPress={handleResetOverrides}
                style={styles.rowCenter}
              >
                <RotateCcw size={12} color={colors.foregroundMuted} />
                <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                  恢复默认
                </Text>
              </Pressable>
            ) : null}
          </View>

          {overridesExpanded ? (
            <View style={{ gap: 10, paddingTop: 6 }}>
              {detail.ui_groups
                .filter((g) => g.kind === 'radio')
                .map((group) => {
                  const gIds = group.items.map((o) => o.identifier);
                  return (
                    <View key={group.id} style={{ gap: 6 }}>
                      <Text
                        style={{
                          fontSize: 11.5,
                          fontWeight: '600',
                          color: colors.foreground,
                        }}
                      >
                        {group.title}
                      </Text>
                      <View style={styles.wrapRow}>
                        {group.items.map((opt) => {
                          const active = Boolean(
                            effectiveEnabledMap.get(opt.identifier),
                          );
                          return (
                            <Pressable
                              key={opt.identifier}
                              disabled={updateCardMutation.isPending}
                              onPress={() =>
                                handleRadioOverride(gIds, opt.identifier)
                              }
                              style={[
                                styles.chip,
                                {
                                  borderColor: active
                                    ? colors.accent
                                    : colors.border,
                                  backgroundColor: active
                                    ? colors.accent
                                    : colors.card,
                                  borderRadius: radii.md,
                                },
                              ]}
                            >
                              {active ? (
                                <Check size={11} color="#FFFFFF" />
                              ) : null}
                              <Text
                                style={{
                                  fontSize: 11.5,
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
                    </View>
                  );
                })}
            </View>
          ) : null}
        </View>
      ) : null}
    </SurfaceCard>
  );
}

const styles = StyleSheet.create({
  headerBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  rowCenter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  title: {
    fontSize: 15,
    fontWeight: '600',
  },
  desc: {
    fontSize: 12,
    lineHeight: 17,
  },
  modeRow: {
    flexDirection: 'row',
    gap: 6,
  },
  modeBtn: {
    flex: 1,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  wrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  warnBox: {
    borderWidth: 1,
    padding: 10,
    gap: 8,
  },
  overrideBox: {
    borderWidth: 1,
    padding: 10,
  },
});
