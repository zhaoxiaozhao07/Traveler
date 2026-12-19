import React, { useMemo } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  Brain,
  Check,
  Cpu,
  Eye,
  RotateCcw,
  Settings,
} from 'lucide-react-native';
import {
  getModelSlots,
  listModels,
  listProviders,
  putModelSlots,
  queryKeys,
} from '@/api/endpoints';
import { GLOBAL_SCOPE_ID, type ModelRecord } from '@/api/types';
import { BottomSheetModal, PillBadge, PrimaryButton } from '@/components/ui';
import { toast } from '@/components/common';
import { formatTokenCount } from '@/lib/utils';
import { useTheme } from '@/theme';

export function getShortModelLabel(
  modelId: string | null | undefined,
  models: ModelRecord[],
): string {
  if (!modelId) {
    return '未配置模型';
  }
  const matched = models.find((m) => m.id === modelId);
  if (matched) {
    return matched.model_name;
  }
  const slashIdx = modelId.indexOf('/');
  return slashIdx >= 0 ? modelId.slice(slashIdx + 1) : modelId;
}

export interface ModelQuickPickerSheetProps {
  visible: boolean;
  onClose: () => void;
  cardId: string;
  cardName?: string;
  /** 跳转到全局模型设置的回调 */
  onOpenGlobalSettings?: () => void;
}

/**
 * 当前角色卡 main 模型快捷切换底部面板：
 * - 清晰展示当前卡是「单卡覆写」还是「跟随全局默认」；
 * - 支持一键恢复跟随全局默认，或按供应商分组点选任意已注册模型即时通过 putModelSlots 生效。
 */
export function ModelQuickPickerSheet({
  visible,
  onClose,
  cardId,
  cardName,
  onOpenGlobalSettings,
}: ModelQuickPickerSheetProps) {
  const { colors, radii, spacing } = useTheme();
  const queryClient = useQueryClient();

  const { data: models = [], isLoading: loadingModels } = useQuery({
    queryKey: queryKeys.models(),
    queryFn: () => listModels(),
    enabled: visible,
    staleTime: 30_000,
  });

  const { data: providers = [] } = useQuery({
    queryKey: queryKeys.providers,
    queryFn: listProviders,
    enabled: visible,
    staleTime: 30_000,
  });

  const { data: globalSlots = [] } = useQuery({
    queryKey: queryKeys.modelSlots(GLOBAL_SCOPE_ID),
    queryFn: () => getModelSlots(GLOBAL_SCOPE_ID),
    enabled: visible,
    staleTime: 30_000,
  });

  const { data: cardSlots = [] } = useQuery({
    queryKey: queryKeys.modelSlots(cardId),
    queryFn: () => getModelSlots(cardId),
    enabled: visible && Boolean(cardId),
    staleTime: 15_000,
  });

  const providerNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of providers) {
      map.set(p.id, p.display_name || p.id);
    }
    return map;
  }, [providers]);

  const globalMainSlot = useMemo(
    () => globalSlots.find((s) => s.slot_name === 'main') ?? null,
    [globalSlots],
  );
  const cardMainSlot = useMemo(
    () => cardSlots.find((s) => s.slot_name === 'main') ?? null,
    [cardSlots],
  );

  const isMainOverridden = Boolean(cardMainSlot?.model_id);
  const effectiveModelId =
    cardMainSlot?.model_id ?? globalMainSlot?.model_id ?? null;
  const globalModelLabel = globalMainSlot?.model_id
    ? getShortModelLabel(globalMainSlot.model_id, models)
    : '未配置';

  const groupedModels = useMemo(() => {
    const groups = new Map<string, ModelRecord[]>();
    for (const model of models) {
      const list = groups.get(model.provider_id) ?? [];
      list.push(model);
      groups.set(model.provider_id, list);
    }
    return Array.from(groups.entries()).map(([providerId, list]) => ({
      providerId,
      providerLabel: providerNameMap.get(providerId) ?? providerId,
      models: list,
    }));
  }, [models, providerNameMap]);

  const switchModelMutation = useMutation({
    mutationFn: async (targetModelId: string | null) => {
      if (targetModelId === null) {
        return putModelSlots(cardId, [{ slot_name: 'main', model_id: null }]);
      }
      const existingSlot = cardMainSlot ?? globalMainSlot;
      return putModelSlots(cardId, [
        {
          slot_name: 'main',
          model_id: targetModelId,
          temperature: existingSlot?.temperature ?? 0.8,
          thinking_level: existingSlot?.thinking_level ?? null,
        },
      ]);
    },
    onSuccess: (updatedSlots, targetModelId) => {
      queryClient.setQueryData(queryKeys.modelSlots(cardId), updatedSlots);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.modelSlots(cardId),
      });
      void Haptics.selectionAsync().catch(() => {});
      if (targetModelId === null) {
        toast.success('已恢复跟随全局默认主模型');
      } else {
        const label = getShortModelLabel(targetModelId, models);
        toast.success(`已切换当前角色主模型为 ${label}`);
      }
      onClose();
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : '切换模型失败';
      toast.error(msg);
    },
  });

  return (
    <BottomSheetModal
      testID="model-quick-picker-sheet"
      visible={visible}
      onClose={onClose}
      title="切换主对话模型 (main)"
      subtitle={
        cardName
          ? `当前角色「${cardName}」· ${isMainOverridden ? '已启用单卡覆写' : '跟随全局默认'}`
          : undefined
      }
      footer={
        onOpenGlobalSettings ? (
          <PrimaryButton
            label="管理供应商与全部模型槽位"
            variant="secondary"
            fullWidth
            icon={<Settings size={15} color={colors.foreground} />}
            onPress={() => {
              onClose();
              onOpenGlobalSettings();
            }}
          />
        ) : undefined
      }
    >
      {/* 恢复跟随全局默认 */}
      <Pressable
        testID="model-picker-follow-global"
        disabled={switchModelMutation.isPending}
        onPress={() => switchModelMutation.mutate(null)}
        style={({ pressed }) => [
          styles.globalRow,
          {
            backgroundColor: !isMainOverridden
              ? colors.accentSoft
              : pressed
                ? colors.surfaceActive
                : colors.card,
            borderColor: !isMainOverridden ? colors.accent : colors.border,
            borderRadius: radii.card,
            marginBottom: spacing.md,
          },
        ]}
      >
        <View style={styles.rowLeft}>
          <RotateCcw
            size={16}
            color={!isMainOverridden ? colors.accent : colors.foregroundMuted}
          />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text
              style={{
                fontSize: 14,
                fontWeight: '600',
                color: colors.foreground,
              }}
            >
              跟随全局默认主模型
            </Text>
            <Text
              numberOfLines={1}
              style={{
                marginTop: 2,
                fontSize: 12,
                color: colors.foregroundMuted,
              }}
            >
              当前全局：{globalModelLabel}
            </Text>
          </View>
        </View>
        {!isMainOverridden ? (
          <Check size={16} color={colors.accent} />
        ) : null}
      </Pressable>

      {/* 模型分组列表 */}
      {loadingModels && models.length === 0 ? (
        <View style={styles.loadingBox}>
          <ActivityIndicator size="small" color={colors.accent} />
          <Text
            style={{
              marginTop: 8,
              fontSize: 13,
              color: colors.foregroundMuted,
            }}
          >
            正在加载模型列表...
          </Text>
        </View>
      ) : groupedModels.length === 0 ? (
        <View style={styles.loadingBox}>
          <Cpu size={22} color={colors.foregroundExtraMuted} />
          <Text
            style={{
              marginTop: 8,
              fontSize: 13,
              color: colors.foregroundMuted,
              textAlign: 'center',
            }}
          >
            暂未配置可用模型，请前往全局设置添加供应商与模型
          </Text>
        </View>
      ) : (
        <View style={{ gap: spacing.md }}>
          {groupedModels.map((group) => (
            <View key={group.providerId} style={{ gap: 6 }}>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '600',
                  color: colors.foregroundMuted,
                  paddingHorizontal: 2,
                }}
              >
                {group.providerLabel}
              </Text>

              {group.models.map((model) => {
                const isSelected =
                  isMainOverridden && effectiveModelId === model.id;
                const isGlobalMatch =
                  !isMainOverridden && effectiveModelId === model.id;

                return (
                  <Pressable
                    key={model.id}
                    testID={`model-picker-item-${model.id}`}
                    disabled={switchModelMutation.isPending}
                    onPress={() => switchModelMutation.mutate(model.id)}
                    style={({ pressed }) => [
                      styles.modelRow,
                      {
                        backgroundColor: isSelected
                          ? colors.accentSoft
                          : pressed
                            ? colors.surfaceActive
                            : colors.card,
                        borderColor: isSelected ? colors.accent : colors.border,
                        borderRadius: radii.md,
                      },
                    ]}
                  >
                    <View style={styles.modelInfo}>
                      <View style={styles.modelTitleRow}>
                        <Text
                          numberOfLines={1}
                          style={{
                            flexShrink: 1,
                            fontSize: 14,
                            fontWeight: '600',
                            color: colors.foreground,
                          }}
                        >
                          {model.model_name}
                        </Text>
                        {isGlobalMatch ? (
                          <PillBadge label="全局当前" tone="neutral" />
                        ) : null}
                      </View>
                      <View style={styles.metaRow}>
                        <Text
                          style={{
                            fontSize: 11.5,
                            color: colors.foregroundMuted,
                            fontFamily: 'monospace',
                          }}
                        >
                          上下文 {formatTokenCount(model.context_window)}
                        </Text>
                        {model.supports_vision ? (
                          <View style={styles.capTag}>
                            <Eye size={11} color={colors.foregroundMuted} />
                            <Text
                              style={{
                                fontSize: 11,
                                color: colors.foregroundMuted,
                              }}
                            >
                              视觉
                            </Text>
                          </View>
                        ) : null}
                        {model.supports_reasoning ? (
                          <View style={styles.capTag}>
                            <Brain size={11} color={colors.accent} />
                            <Text style={{ fontSize: 11, color: colors.accent }}>
                              思考
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    </View>

                    {isSelected ? (
                      <Check size={16} color={colors.accent} />
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ))}
        </View>
      )}
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  globalRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    padding: 12,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  rowLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  loadingBox: {
    paddingVertical: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  modelInfo: {
    flex: 1,
    minWidth: 0,
  },
  modelTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 4,
  },
  capTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
});
