/**
 * 可复用的多槽位模型选择器组件（ModelSlotSelector）。
 * - 全局模式（mode='global'）：配置 __global__ 全局默认 8 个角色分工模型槽位（含 state、player 与 architect）；
 * - 单卡模式（mode='card'）：配置单卡适用的 7 个槽位覆写（首项固定「跟随全局默认（当前：xxx）」），
 *   已覆写槽位展示蓝色「已覆写」徽标与一键「恢复跟随全局」按钮。
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  Activity,
  AlertCircle,
  Brain,
  Check,
  ChevronDown,
  Compass,
  Cpu,
  Dices,
  Eye,
  Film,
  HeartPulse,
  Layers,
  MessageSquare,
  Minus,
  Plus,
  RotateCcw,
  Save,
  Search,
  Sliders,
  Sparkles,
} from 'lucide-react-native';
import {
  getModelSlots,
  listModels,
  listProviders,
  putModelSlots,
  queryKeys,
} from '@/api/endpoints';
import {
  ALL_SLOT_NAMES,
  CARD_SLOT_NAMES,
  GLOBAL_SCOPE_ID,
  type ModelRecord,
  type ModelSlotItemRequest,
  type ModelSlotRecord,
  type ProviderSafeRecord,
  type SlotName,
  type ThinkingLevel,
} from '@/api/types';
import { LoadingSpinner, toast } from '@/components/common';
import {
  BottomSheetModal,
  PillBadge,
  PrimaryButton,
  SliderField,
  SurfaceCard,
} from '@/components/ui';
import { formatTokenCount } from '@/lib/utils';
import { useTheme } from '@/theme';

// =============================================================================
// 槽位与思考强度元数据
// =============================================================================

export interface SlotMetaInfo {
  slot: SlotName;
  label: string;
  subtitle: string;
  description: string;
  defaultTemperature: number;
  icon: typeof MessageSquare;
}

export const SLOT_META: Record<SlotName, SlotMetaInfo> = {
  main: {
    slot: 'main',
    label: '主对话 / 演员',
    subtitle: 'main',
    description: '负责台前沉浸式扮演、日常交流与流式正文回复。',
    defaultTemperature: 0.85,
    icon: MessageSquare,
  },
  back: {
    slot: 'back',
    label: '幕后导演',
    subtitle: 'back',
    description: '负责剧情走向推演、世界状态更新与隐藏导演指令生成。',
    defaultTemperature: 0.7,
    icon: Film,
  },
  memory: {
    slot: 'memory',
    label: '记忆提取与做梦',
    subtitle: 'memory',
    description: '负责对话后异步沉淀关键事实，以及夜间做梦整理记忆档案。',
    defaultTemperature: 0.4,
    icon: Sparkles,
  },
  compact: {
    slot: 'compact',
    label: '上下文压缩',
    subtitle: 'compact',
    description: '当历史轮次接近窗口水位时，负责提炼高保真前情摘要。',
    defaultTemperature: 0.3,
    icon: Layers,
  },
  heartbeat: {
    slot: 'heartbeat',
    label: '主动消息决策',
    subtitle: 'heartbeat',
    description: '在用户空闲时段评估是否发起主动关怀消息及配图。',
    defaultTemperature: 0.75,
    icon: HeartPulse,
  },
  state: {
    slot: 'state',
    label: '状态结算',
    subtitle: 'state',
    description:
      '每轮对话后轻量结算好感、位置、物品等结构化状态，建议使用低延迟快模型（未配置时自动回退 memory -> main）。',
    defaultTemperature: 0.2,
    icon: Activity,
  },
  player: {
    slot: 'player',
    label: '玩家代笔 / 输入预测',
    subtitle: 'player',
    description:
      '点击输入框骰子按钮时，站在纯玩家已知视角预测或扩写下一句回复（未配置时自动回退使用 main 主对话模型）。',
    defaultTemperature: 0.85,
    icon: Dices,
  },
  architect: {
    slot: 'architect',
    label: '角色卡构建师',
    subtitle: 'architect',
    description:
      '专供角色卡构建师工作台导入拆解、从零建卡与二次改造使用，建议使用强逻辑长输出模型。',
    defaultTemperature: 0.6,
    icon: Compass,
  },
};

export const THINKING_LEVEL_OPTIONS: ReadonlyArray<{
  value: ThinkingLevel | null;
  shortLabel: string;
  label: string;
}> = [
  { value: null, shortLabel: '跟随默认', label: '跟随模型默认' },
  { value: 'off', shortLabel: 'off', label: '关闭（off）' },
  { value: 'minimal', shortLabel: 'minimal', label: '极简（minimal）' },
  { value: 'low', shortLabel: 'low', label: '低（low）' },
  { value: 'medium', shortLabel: 'medium', label: '中（medium）' },
  { value: 'high', shortLabel: 'high', label: '高（high）' },
  { value: 'xhigh', shortLabel: 'xhigh', label: '极高（xhigh）' },
  { value: 'max', shortLabel: 'max', label: '最大（max）' },
] as const;

const TEMP_PRESETS = [0.2, 0.5, 0.7, 1.0, 1.3] as const;

interface SlotDraft {
  modelId: string | null;
  temperatureText: string;
  thinkingLevel: ThinkingLevel | null;
}

type DraftMap = Record<SlotName, SlotDraft>;

export interface ModelSlotSelectorProps {
  /** 'global' 用于全局默认槽位，'card' 用于单卡槽位覆写 */
  mode: 'global' | 'card';
  /** 作用域 ID：全局模式为 '__global__'，单卡模式为 card.id */
  scopeId: string;
  /** 保存成功后的可选回调 */
  onSaved?: (slots: ModelSlotRecord[]) => void;
  /** 草稿脏状态变化回调 */
  onDirtyChange?: (dirty: boolean) => void;
  /** 尚未注册模型时点击引导前往供应商配置页签 */
  onGoProviders?: () => void;
}

function formatTemperatureText(value: number): string {
  if (!Number.isFinite(value)) {
    return '0.7';
  }
  return String(Number(value.toFixed(1)));
}

function parseTemperatureText(
  text: string,
): { valid: true; value: number } | { valid: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { valid: false, error: '请输入 0.0 到 2.0 之间的采样温度' };
  }
  if (!/^-?\d*(\.\d+)?$/.test(trimmed)) {
    return { valid: false, error: '请输入有效的数字（例如 0.7）' };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { valid: false, error: '请输入有效的数字' };
  }
  if (num < 0 || num > 2) {
    return { valid: false, error: '采样温度必须在 0.0 到 2.0 之间' };
  }
  return { valid: true, value: Number(num.toFixed(2)) };
}

function buildDraftMap(records: ModelSlotRecord[] | undefined): DraftMap {
  const bySlot = new Map<SlotName, ModelSlotRecord>();
  for (const rec of records ?? []) {
    bySlot.set(rec.slot_name, rec);
  }
  const result = {} as DraftMap;
  for (const slot of ALL_SLOT_NAMES) {
    const rec = bySlot.get(slot);
    if (rec && rec.model_id) {
      const temp = Number.isFinite(rec.temperature)
        ? rec.temperature
        : SLOT_META[slot].defaultTemperature;
      result[slot] = {
        modelId: rec.model_id,
        temperatureText: formatTemperatureText(temp),
        thinkingLevel: rec.thinking_level ?? null,
      };
    } else {
      result[slot] = {
        modelId: null,
        temperatureText: formatTemperatureText(SLOT_META[slot].defaultTemperature),
        thinkingLevel: null,
      };
    }
  }
  return result;
}

function isSlotDraftEqual(a: SlotDraft, b: SlotDraft): boolean {
  if (a.modelId !== b.modelId || a.thinkingLevel !== b.thinkingLevel) {
    return false;
  }
  if (!a.modelId && !b.modelId) {
    return true;
  }
  const parsedA = parseTemperatureText(a.temperatureText);
  const parsedB = parseTemperatureText(b.temperatureText);
  if (!parsedA.valid || !parsedB.valid) {
    return a.temperatureText.trim() === b.temperatureText.trim();
  }
  return Math.abs(parsedA.value - parsedB.value) < 0.001;
}

function formatThinkingLevelLabel(level: ThinkingLevel | null | undefined): string {
  if (!level) {
    return '跟随模型默认';
  }
  const found = THINKING_LEVEL_OPTIONS.find((item) => item.value === level);
  return found ? found.label : level;
}

export function ModelSlotSelector({
  mode,
  scopeId,
  onSaved,
  onDirtyChange,
  onGoProviders,
}: ModelSlotSelectorProps) {
  const { colors, radii, spacing, touchTarget } = useTheme();
  const queryClient = useQueryClient();
  const visibleSlots = mode === 'global' ? ALL_SLOT_NAMES : CARD_SLOT_NAMES;

  const { data: providers = [], isLoading: loadingProviders } = useQuery({
    queryKey: queryKeys.providers,
    queryFn: listProviders,
    staleTime: 30_000,
  });

  const { data: models = [], isLoading: loadingModels } = useQuery({
    queryKey: queryKeys.models(),
    queryFn: () => listModels(),
    staleTime: 30_000,
  });

  const { data: globalSlots = [], isLoading: loadingGlobalSlots } = useQuery({
    queryKey: queryKeys.modelSlots(GLOBAL_SCOPE_ID),
    queryFn: () => getModelSlots(GLOBAL_SCOPE_ID),
    staleTime: 15_000,
  });

  const { data: scopedSlots = [], isLoading: loadingScopedSlots } = useQuery({
    queryKey: queryKeys.modelSlots(scopeId),
    queryFn: () => getModelSlots(scopeId),
    enabled: mode === 'card' && Boolean(scopeId),
    staleTime: 15_000,
  });

  const activeRemoteSlots = mode === 'global' ? globalSlots : scopedSlots;

  const remoteDrafts = useMemo(
    () => buildDraftMap(activeRemoteSlots),
    [activeRemoteSlots],
  );

  const [drafts, setDrafts] = useState<DraftMap>(() =>
    buildDraftMap(activeRemoteSlots),
  );
  const [revertingSlot, setRevertingSlot] = useState<SlotName | null>(null);
  const [pickerSlot, setPickerSlot] = useState<SlotName | null>(null);
  const [pickerSearch, setPickerSearch] = useState('');

  const lastScopeIdRef = useRef<string>(scopeId);
  const initializedRef = useRef<boolean>(false);
  const hasDirtyRef = useRef<boolean>(false);

  const isSlotsLoading =
    mode === 'global' ? loadingGlobalSlots : loadingScopedSlots;

  const providerMap = useMemo(() => {
    const map = new Map<string, ProviderSafeRecord>();
    for (const p of providers) {
      map.set(p.id, p);
    }
    return map;
  }, [providers]);

  const modelMap = useMemo(() => {
    const map = new Map<string, ModelRecord>();
    for (const m of models) {
      map.set(m.id, m);
    }
    return map;
  }, [models]);

  const groupedModels = useMemo(() => {
    const keyword = pickerSearch.trim().toLowerCase();
    const groups = new Map<
      string,
      { label: string; enabled: boolean; items: ModelRecord[] }
    >();
    for (const model of models) {
      const provider = providerMap.get(model.provider_id);
      const label = provider ? provider.display_name : model.provider_id;
      const enabled = provider ? provider.enabled : true;

      if (keyword) {
        const hit =
          model.model_name.toLowerCase().includes(keyword) ||
          model.id.toLowerCase().includes(keyword) ||
          label.toLowerCase().includes(keyword);
        if (!hit) {
          continue;
        }
      }

      const existing = groups.get(model.provider_id);
      if (existing) {
        existing.items.push(model);
      } else {
        groups.set(model.provider_id, { label, enabled, items: [model] });
      }
    }
    return Array.from(groups.entries()).map(([providerId, info]) => ({
      providerId,
      enabled: info.enabled,
      label: info.enabled ? info.label : `${info.label}（供应商已停用）`,
      items: info.items,
    }));
  }, [models, providerMap, pickerSearch]);

  const globalSlotMap = useMemo(() => {
    const map = new Map<SlotName, ModelSlotRecord>();
    for (const s of globalSlots) {
      map.set(s.slot_name, s);
    }
    return map;
  }, [globalSlots]);

  const dirtySlots = useMemo(() => {
    return visibleSlots.filter(
      (slot) => !isSlotDraftEqual(drafts[slot], remoteDrafts[slot]),
    );
  }, [drafts, remoteDrafts, visibleSlots]);

  const hasDirty = dirtySlots.length > 0;
  hasDirtyRef.current = hasDirty;

  useEffect(() => {
    onDirtyChange?.(hasDirty);
  }, [hasDirty, onDirtyChange]);

  useEffect(() => {
    if (lastScopeIdRef.current !== scopeId) {
      lastScopeIdRef.current = scopeId;
      initializedRef.current = !isSlotsLoading;
      setDrafts(buildDraftMap(activeRemoteSlots));
      return;
    }
    if (isSlotsLoading) {
      return;
    }
    if (!initializedRef.current || !hasDirtyRef.current) {
      initializedRef.current = true;
      setDrafts(buildDraftMap(activeRemoteSlots));
    }
  }, [scopeId, activeRemoteSlots, isSlotsLoading]);

  const saveMutation = useMutation({
    mutationFn: (items: ModelSlotItemRequest[]) => putModelSlots(scopeId, items),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.modelSlots(scopeId), updated);
      setDrafts(buildDraftMap(updated));
      void queryClient.invalidateQueries({ queryKey: queryKeys.modelSlots(scopeId) });
      toast.success(
        mode === 'global'
          ? '全局默认模型槽位已保存，下一轮对话即热生效'
          : '单卡模型槽位覆写已保存，下一轮对话即热生效',
      );
      onSaved?.(updated);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存模型槽位失败');
    },
  });

  const handleSlotChange = (slot: SlotName, patch: Partial<SlotDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [slot]: {
        ...prev[slot],
        ...patch,
      },
    }));
  };

  const handleModelSelect = (slot: SlotName, nextModelId: string | null) => {
    const prevDraft = drafts[slot];
    if (!nextModelId) {
      handleSlotChange(slot, {
        modelId: null,
        temperatureText: formatTemperatureText(SLOT_META[slot].defaultTemperature),
        thinkingLevel: null,
      });
      return;
    }

    // 单卡首次覆写时继承全局同槽位温度与思考强度，便于微调
    const globalRef = mode === 'card' ? globalSlotMap.get(slot) : undefined;
    const shouldInheritParams = prevDraft.modelId === null && Boolean(globalRef);
    handleSlotChange(slot, {
      modelId: nextModelId,
      temperatureText: shouldInheritParams
        ? formatTemperatureText(globalRef!.temperature)
        : prevDraft.temperatureText,
      thinkingLevel: shouldInheritParams
        ? globalRef!.thinking_level ?? null
        : prevDraft.thinkingLevel,
    });
  };

  const handleStepTemperature = (slot: SlotName, delta: number) => {
    const parsed = parseTemperatureText(drafts[slot].temperatureText);
    const current = parsed.valid ? parsed.value : SLOT_META[slot].defaultTemperature;
    const next = Math.min(2, Math.max(0, Number((current + delta).toFixed(1))));
    void Haptics.selectionAsync().catch(() => {});
    handleSlotChange(slot, { temperatureText: next.toFixed(1) });
  };

  const handleRevertSingleSlot = async (slot: SlotName) => {
    const isSavedOverride = Boolean(remoteDrafts[slot].modelId);
    if (!isSavedOverride) {
      handleSlotChange(slot, {
        modelId: null,
        temperatureText: formatTemperatureText(SLOT_META[slot].defaultTemperature),
        thinkingLevel: null,
      });
      return;
    }

    setRevertingSlot(slot);
    try {
      const updated = await putModelSlots(scopeId, [
        {
          slot_name: slot,
          model_id: null,
        },
      ]);
      queryClient.setQueryData(queryKeys.modelSlots(scopeId), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.modelSlots(scopeId) });
      setDrafts((prev) => ({
        ...prev,
        [slot]: {
          modelId: null,
          temperatureText: formatTemperatureText(SLOT_META[slot].defaultTemperature),
          thinkingLevel: null,
        },
      }));
      toast.success(`「${SLOT_META[slot].label}」已恢复跟随全局默认`);
      onSaved?.(updated);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '恢复全局默认失败');
    } finally {
      setRevertingSlot(null);
    }
  };

  const slotValidationErrors = useMemo(() => {
    const errMap: Partial<
      Record<SlotName, { tempError?: string; disabledProviderError?: string }>
    > = {};
    for (const slot of visibleSlots) {
      const d = drafts[slot];
      if (!d.modelId) {
        continue;
      }
      const parsedTemp = parseTemperatureText(d.temperatureText);
      const modelRec = modelMap.get(d.modelId);
      const providerRec = modelRec ? providerMap.get(modelRec.provider_id) : undefined;
      const tempError = parsedTemp.valid ? undefined : parsedTemp.error;
      const disabledProviderError =
        providerRec && !providerRec.enabled
          ? `所属供应商「${providerRec.display_name}」已停用，请改选其他模型或先启用该供应商`
          : undefined;
      if (tempError || disabledProviderError) {
        errMap[slot] = { tempError, disabledProviderError };
      }
    }
    return errMap;
  }, [drafts, modelMap, providerMap, visibleSlots]);

  const handleSaveAll = () => {
    const targetSlots = dirtySlots.length > 0 ? dirtySlots : [...visibleSlots];
    const items: ModelSlotItemRequest[] = [];

    for (const slot of targetSlots) {
      const d = drafts[slot];
      if (!d.modelId) {
        items.push({ slot_name: slot, model_id: null });
        continue;
      }
      const err = slotValidationErrors[slot];
      if (err?.disabledProviderError) {
        toast.error(`「${SLOT_META[slot].label}」${err.disabledProviderError}`);
        return;
      }
      const parsedTemp = parseTemperatureText(d.temperatureText);
      if (!parsedTemp.valid) {
        toast.error(`「${SLOT_META[slot].label}」${parsedTemp.error}`);
        return;
      }
      items.push({
        slot_name: slot,
        model_id: d.modelId,
        temperature: parsedTemp.value,
        thinking_level: d.thinkingLevel,
      });
    }

    saveMutation.mutate(items);
  };

  const getGlobalModelLabel = (slot: SlotName): string | null => {
    const globalRec = globalSlotMap.get(slot);
    if (!globalRec?.model_id) {
      return null;
    }
    const gm = modelMap.get(globalRec.model_id);
    if (!gm) {
      return globalRec.model_id;
    }
    const gp = providerMap.get(gm.provider_id);
    return gp ? `${gp.display_name} / ${gm.model_name}` : gm.id;
  };

  const getModelDisplayLabel = (modelId: string): string => {
    const m = modelMap.get(modelId);
    if (!m) {
      return `${modelId}（模型未注册）`;
    }
    const p = providerMap.get(m.provider_id);
    return p ? `${p.display_name} / ${m.model_name}` : m.model_name;
  };

  const isLoading =
    loadingProviders ||
    loadingModels ||
    loadingGlobalSlots ||
    (mode === 'card' && loadingScopedSlots);

  if (isLoading) {
    return <LoadingSpinner label="正在加载模型槽位配置..." />;
  }

  const pickerGlobalLabel = pickerSlot ? getGlobalModelLabel(pickerSlot) : null;
  const pickerDefaultOptionText =
    mode === 'card'
      ? pickerGlobalLabel
        ? `跟随全局默认（当前：${pickerGlobalLabel}）`
        : '跟随全局默认（未配置）'
      : '未配置（清空该槽位）';

  return (
    <View style={styles.container}>
      {/* 未注册任何模型时的引导提示 */}
      {models.length === 0 ? (
        <SurfaceCard variant="warn" style={styles.warnBanner}>
          <View style={styles.warnRow}>
            <AlertCircle size={18} color={colors.directorWarn} />
            <View style={styles.warnTextCol}>
              <Text style={[styles.warnTitle, { color: colors.directorWarn }]}>
                尚未注册可用模型
              </Text>
              <Text style={[styles.warnDesc, { color: colors.foregroundMuted }]}>
                请先在「全局设置 - 供应商与模型」中添加供应商并注册模型，之后即可在此分配各个槽位。
              </Text>
              {onGoProviders ? (
                <View style={{ marginTop: spacing.sm }}>
                  <PrimaryButton
                    label="前往配置供应商"
                    variant="secondary"
                    size="sm"
                    onPress={onGoProviders}
                  />
                </View>
              ) : null}
            </View>
          </View>
        </SurfaceCard>
      ) : null}

      {/* 槽位分组卡片列表 */}
      {visibleSlots.map((slot) => {
        const meta = SLOT_META[slot];
        const Icon = meta.icon;
        const draft = drafts[slot];
        const globalRec = globalSlotMap.get(slot);
        const isOverridden = mode === 'card' && Boolean(draft.modelId);
        const isDirty = !isSlotDraftEqual(draft, remoteDrafts[slot]);

        const effectiveModelId =
          mode === 'card'
            ? draft.modelId ?? globalRec?.model_id ?? null
            : draft.modelId;
        const selectedModel = effectiveModelId
          ? modelMap.get(effectiveModelId)
          : undefined;
        const globalModelLabel = getGlobalModelLabel(slot);

        const defaultOptionText =
          mode === 'card'
            ? globalModelLabel
              ? `跟随全局默认（当前：${globalModelLabel}）`
              : '跟随全局默认（未配置）'
            : '未配置（点击选择模型）';

        const selectorDisplayText = draft.modelId
          ? getModelDisplayLabel(draft.modelId)
          : defaultOptionText;

        const errInfo = slotValidationErrors[slot];

        return (
          <SurfaceCard
            key={slot}
            testID={`slot-card-${slot}`}
            variant="card"
            style={[
              styles.slotCard,
              isOverridden && { borderColor: colors.accent },
            ]}
          >
            {/* 槽位头部信息与恢复默认按钮 */}
            <View style={styles.slotHeader}>
              <View style={styles.slotTitleWrap}>
                <View
                  style={[
                    styles.slotIconBox,
                    {
                      backgroundColor: isOverridden
                        ? colors.accentSoft
                        : colors.background,
                      borderColor: isOverridden ? colors.accent : colors.border,
                      borderRadius: radii.md,
                    },
                  ]}
                >
                  <Icon
                    size={16}
                    color={isOverridden ? colors.accent : colors.foregroundMuted}
                  />
                </View>
                <View style={styles.slotTitleTextCol}>
                  <View style={styles.slotBadgeRow}>
                    <Text style={[styles.slotTitle, { color: colors.foreground }]}>
                      {meta.label}
                    </Text>
                    <PillBadge label={meta.subtitle} tone="neutral" />
                    {isOverridden ? (
                      <PillBadge label="已覆写" tone="accent" />
                    ) : null}
                    {isDirty ? <PillBadge label="未保存" tone="warn" /> : null}
                  </View>
                  <Text
                    style={[styles.slotDesc, { color: colors.foregroundMuted }]}
                  >
                    {meta.description}
                  </Text>
                </View>
              </View>

              {mode === 'card' && isOverridden ? (
                <Pressable
                  testID={`slot-revert-${slot}`}
                  accessibilityRole="button"
                  accessibilityLabel={`恢复${meta.label}跟随全局默认`}
                  disabled={revertingSlot === slot || saveMutation.isPending}
                  onPress={() => void handleRevertSingleSlot(slot)}
                  hitSlop={touchTarget.hitSlop}
                  style={({ pressed }) => [
                    styles.revertBtn,
                    {
                      backgroundColor: pressed
                        ? colors.surfaceActive
                        : colors.background,
                      borderColor: colors.border,
                      borderRadius: radii.md,
                      opacity: revertingSlot === slot ? 0.6 : 1,
                    },
                  ]}
                >
                  {revertingSlot === slot ? (
                    <ActivityIndicator size="small" color={colors.accent} />
                  ) : (
                    <RotateCcw size={13} color={colors.foregroundMuted} />
                  )}
                  <Text
                    style={[
                      styles.revertBtnText,
                      { color: colors.foregroundMuted },
                    ]}
                  >
                    恢复全局
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {/* 目标模型选择触发器 */}
            <View style={styles.fieldBlock}>
              <Text
                style={[styles.fieldLabel, { color: colors.foregroundMuted }]}
              >
                目标模型
              </Text>
              <Pressable
                testID={`slot-select-${slot}`}
                accessibilityRole="button"
                accessibilityLabel={`选择${meta.label}目标模型`}
                onPress={() => {
                  setPickerSearch('');
                  setPickerSlot(slot);
                }}
                style={({ pressed }) => [
                  styles.pickerTrigger,
                  {
                    backgroundColor: pressed
                      ? colors.surfaceActive
                      : colors.background,
                    borderColor: errInfo?.disabledProviderError
                      ? colors.danger
                      : colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.pickerTriggerText,
                    {
                      color: draft.modelId
                        ? colors.foreground
                        : colors.foregroundMuted,
                    },
                  ]}
                >
                  {selectorDisplayText}
                </Text>
                <ChevronDown size={16} color={colors.foregroundMuted} />
              </Pressable>
              {errInfo?.disabledProviderError ? (
                <Text style={[styles.errorText, { color: colors.danger }]}>
                  {errInfo.disabledProviderError}
                </Text>
              ) : null}
            </View>

            {/* 生效模型能力标签摘要 */}
            {selectedModel ? (
              <View style={styles.capTagsRow}>
                <PillBadge
                  label={`上下文 ${formatTokenCount(selectedModel.context_window)}`}
                  tone="neutral"
                  icon={<Cpu size={11} color={colors.accent} />}
                />
                <PillBadge
                  label={`输出 ${formatTokenCount(selectedModel.max_output_tokens)}`}
                  tone="neutral"
                />
                {selectedModel.supports_vision ? (
                  <PillBadge
                    label="视觉"
                    tone="online"
                    icon={<Eye size={11} color={colors.statusDotOnline} />}
                  />
                ) : null}
                {selectedModel.supports_reasoning ? (
                  <PillBadge
                    label={`推理 · ${selectedModel.default_thinking_level}`}
                    tone="accent"
                    icon={<Brain size={11} color={colors.accent} />}
                  />
                ) : null}
              </View>
            ) : null}

            {/* 温度步进器与思考强度选择器（仅显式配置模型时可调） */}
            {draft.modelId ? (
              <View
                style={[
                  styles.paramsSection,
                  { borderTopColor: colors.borderSubtle },
                ]}
              >
                {/* 温度控制 */}
                <View style={styles.tempHeaderRow}>
                  <View style={styles.tempLabelWrap}>
                    <Sliders size={13} color={colors.foregroundMuted} />
                    <Text
                      style={[
                        styles.fieldLabel,
                        { color: colors.foregroundMuted, marginBottom: 0 },
                      ]}
                    >
                      采样温度（0.0 ~ 2.0）
                    </Text>
                  </View>

                  <View style={styles.stepperGroup}>
                    <Pressable
                      testID={`slot-temp-dec-${slot}`}
                      accessibilityRole="button"
                      accessibilityLabel={`降低${meta.label}采样温度`}
                      onPress={() => handleStepTemperature(slot, -0.1)}
                      hitSlop={touchTarget.hitSlop}
                      style={({ pressed }) => [
                        styles.stepperBtn,
                        {
                          backgroundColor: pressed
                            ? colors.surfaceActive
                            : colors.sidebar,
                          borderColor: colors.border,
                          borderRadius: radii.sm,
                        },
                      ]}
                    >
                      <Minus size={14} color={colors.foreground} />
                    </Pressable>

                    <TextInput
                      testID={`slot-temp-input-${slot}`}
                      accessibilityLabel={`${meta.label}采样温度输入框`}
                      keyboardType="decimal-pad"
                      value={draft.temperatureText}
                      onChangeText={(text) =>
                        handleSlotChange(slot, { temperatureText: text })
                      }
                      style={[
                        styles.tempInput,
                        {
                          backgroundColor: colors.background,
                          borderColor: errInfo?.tempError
                            ? colors.danger
                            : colors.border,
                          borderRadius: radii.sm,
                          color: colors.foreground,
                        },
                      ]}
                    />

                    <Pressable
                      testID={`slot-temp-inc-${slot}`}
                      accessibilityRole="button"
                      accessibilityLabel={`提高${meta.label}采样温度`}
                      onPress={() => handleStepTemperature(slot, 0.1)}
                      hitSlop={touchTarget.hitSlop}
                      style={({ pressed }) => [
                        styles.stepperBtn,
                        {
                          backgroundColor: pressed
                            ? colors.surfaceActive
                            : colors.sidebar,
                          borderColor: colors.border,
                          borderRadius: radii.sm,
                        },
                      ]}
                    >
                      <Plus size={14} color={colors.foreground} />
                    </Pressable>
                  </View>
                </View>

                <SliderField
                  testID={`slot-temp-slider-${slot}`}
                  min={0}
                  max={2}
                  step={0.05}
                  value={(() => {
                    const parsed = parseTemperatureText(draft.temperatureText);
                    return parsed.valid ? parsed.value : 0.7;
                  })()}
                  onChange={(nextVal) =>
                    handleSlotChange(slot, {
                      temperatureText: nextVal.toFixed(2).replace(/0$/, ''),
                    })
                  }
                />

                <View style={styles.presetRow}>
                  {TEMP_PRESETS.map((preset) => {
                    const parsed = parseTemperatureText(draft.temperatureText);
                    const active =
                      parsed.valid && Math.abs(parsed.value - preset) < 0.01;
                    return (
                      <Pressable
                        key={preset}
                        onPress={() =>
                          handleSlotChange(slot, {
                            temperatureText: preset.toFixed(1),
                          })
                        }
                        style={[
                          styles.presetChip,
                          {
                            backgroundColor: active
                              ? colors.accentSoft
                              : colors.background,
                            borderColor: active ? colors.accent : colors.border,
                            borderRadius: radii.sm,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 11.5,
                            fontFamily: 'monospace',
                            fontWeight: active ? '600' : '500',
                            color: active
                              ? colors.accent
                              : colors.foregroundMuted,
                          }}
                        >
                          {preset.toFixed(1)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {errInfo?.tempError ? (
                  <Text style={[styles.errorText, { color: colors.danger }]}>
                    {errInfo.tempError}
                  </Text>
                ) : null}

                {/* 思考强度选择器（支持预设快选与手动输入） */}
                <View style={{ marginTop: spacing.md, gap: 8 }}>
                  <Text
                    style={[styles.fieldLabel, { color: colors.foregroundMuted }]}
                  >
                    思考强度（Thinking Level）
                  </Text>
                  <TextInput
                    testID={`slot-thinking-input-${slot}`}
                    value={draft.thinkingLevel ?? ''}
                    onChangeText={(text) =>
                      handleSlotChange(slot, {
                        thinkingLevel: text.trim() ? text : null,
                      })
                    }
                    placeholder="留空跟随模型默认，或输入 high / 自定义值"
                    placeholderTextColor={colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={{
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.background,
                      color: colors.foreground,
                      borderRadius: radii.md,
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                      fontSize: 12.5,
                      fontFamily: 'monospace',
                    }}
                  />
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.thinkingScroll}
                  >
                    {THINKING_LEVEL_OPTIONS.map((opt) => {
                      const active =
                        opt.value === null
                          ? !draft.thinkingLevel
                          : draft.thinkingLevel?.trim().toLowerCase() ===
                            opt.value;
                      return (
                        <Pressable
                          key={opt.value ?? '__default'}
                          testID={`slot-thinking-${slot}-${opt.value ?? 'default'}`}
                          onPress={() => {
                            void Haptics.selectionAsync().catch(() => {});
                            handleSlotChange(slot, { thinkingLevel: opt.value });
                          }}
                          style={[
                            styles.thinkingPill,
                            {
                              backgroundColor: active
                                ? colors.accentSoft
                                : colors.background,
                              borderColor: active ? colors.accent : colors.border,
                              borderRadius: radii.pill,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: active ? '600' : '500',
                              color: active
                                ? colors.accent
                                : colors.foregroundMuted,
                            }}
                          >
                            {opt.shortLabel}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                </View>
              </View>
            ) : mode === 'card' && globalRec ? (
              <View
                style={[
                  styles.inheritSummary,
                  {
                    backgroundColor: colors.sidebar,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    lineHeight: 18,
                    color: colors.foregroundMuted,
                  }}
                >
                  当前继承全局：温度 {formatTemperatureText(globalRec.temperature)}{' '}
                  · 思考强度 {formatThinkingLevelLabel(globalRec.thinking_level)}
                </Text>
              </View>
            ) : null}
          </SurfaceCard>
        );
      })}

      {/* 底部操作栏 */}
      <View style={styles.footerActions}>
        {hasDirty ? (
          <PrimaryButton
            label="撤销修改"
            variant="secondary"
            size="md"
            disabled={saveMutation.isPending}
            onPress={() => setDrafts(buildDraftMap(activeRemoteSlots))}
            style={{ flex: 1 }}
          />
        ) : null}
        <PrimaryButton
          testID={
            mode === 'global'
              ? 'settings-save-slots-btn'
              : 'card-settings-save-btn'
          }
          label={
            mode === 'global'
              ? hasDirty
                ? `保存全局槽位（${dirtySlots.length} 项变更）`
                : '保存全局槽位'
              : hasDirty
                ? `保存单卡槽位（${dirtySlots.length} 项变更）`
                : '保存单卡槽位'
          }
          variant="primary"
          size="md"
          loading={saveMutation.isPending}
          disabled={!hasDirty && activeRemoteSlots.length > 0}
          icon={<Save size={16} color={colors.primaryFg} />}
          onPress={handleSaveAll}
          style={{ flex: 2 }}
        />
      </View>

      {/* 模型选择底部抽屉 */}
      <BottomSheetModal
        visible={pickerSlot !== null}
        onClose={() => setPickerSlot(null)}
        title={
          pickerSlot ? `选择「${SLOT_META[pickerSlot].label}」模型` : '选择模型'
        }
        subtitle={
          mode === 'card'
            ? '首项固定跟随全局默认，或指定任意已启用供应商下的模型'
            : '按供应商分组展示已注册模型'
        }
        maxHeightRatio={0.85}
        testID="slot-model-picker-sheet"
      >
        <View style={styles.pickerBody}>
          {/* 搜索输入框 */}
          <View
            style={[
              styles.searchBox,
              {
                backgroundColor: colors.sidebar,
                borderColor: colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <Search size={15} color={colors.foregroundMuted} />
            <TextInput
              value={pickerSearch}
              onChangeText={setPickerSearch}
              placeholder="搜索供应商或模型名称..."
              placeholderTextColor={colors.foregroundExtraMuted}
              style={[styles.searchInput, { color: colors.foreground }]}
            />
          </View>

          {/* 首项：跟随全局默认 / 清空槽位 */}
          {pickerSlot ? (
            <Pressable
              testID="slot-picker-option-default"
              onPress={() => {
                handleModelSelect(pickerSlot, null);
                setPickerSlot(null);
              }}
              style={({ pressed }) => [
                styles.pickerOptionRow,
                {
                  backgroundColor:
                    drafts[pickerSlot].modelId === null
                      ? colors.accentSoft
                      : pressed
                        ? colors.surfaceActive
                        : colors.card,
                  borderColor:
                    drafts[pickerSlot].modelId === null
                      ? colors.accent
                      : colors.border,
                  borderRadius: radii.md,
                },
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text
                  style={{
                    fontSize: 14,
                    fontWeight: '600',
                    color:
                      drafts[pickerSlot].modelId === null
                        ? colors.accent
                        : colors.foreground,
                  }}
                >
                  {pickerDefaultOptionText}
                </Text>
                <Text
                  style={{
                    marginTop: 2,
                    fontSize: 12,
                    color: colors.foregroundMuted,
                  }}
                >
                  {mode === 'card'
                    ? '取消单卡覆写，自动同步全局默认设置'
                    : '移除该槽位的模型绑定'}
                </Text>
              </View>
              {drafts[pickerSlot].modelId === null ? (
                <Check size={17} color={colors.accent} />
              ) : null}
            </Pressable>
          ) : null}

          {/* 按供应商分组的模型清单 */}
          {groupedModels.length === 0 ? (
            <Text
              style={{
                textAlign: 'center',
                paddingVertical: spacing.xl,
                fontSize: 13,
                color: colors.foregroundMuted,
              }}
            >
              未找到匹配的已注册模型
            </Text>
          ) : (
            groupedModels.map((group) => (
              <View key={group.providerId} style={styles.pickerGroup}>
                <Text
                  style={[
                    styles.pickerGroupTitle,
                    { color: colors.foregroundMuted },
                  ]}
                >
                  {group.label}
                </Text>
                {group.items.map((model) => {
                  const selected =
                    pickerSlot !== null &&
                    drafts[pickerSlot].modelId === model.id;
                  const disabled = !group.enabled;
                  return (
                    <Pressable
                      key={model.id}
                      disabled={disabled}
                      onPress={() => {
                        if (pickerSlot) {
                          handleModelSelect(pickerSlot, model.id);
                          setPickerSlot(null);
                        }
                      }}
                      style={({ pressed }) => [
                        styles.pickerOptionRow,
                        {
                          backgroundColor: selected
                            ? colors.accentSoft
                            : pressed
                              ? colors.surfaceActive
                              : colors.background,
                          borderColor: selected ? colors.accent : colors.border,
                          borderRadius: radii.md,
                          opacity: disabled ? 0.5 : 1,
                        },
                      ]}
                    >
                      <View style={{ flex: 1 }}>
                        <Text
                          style={{
                            fontSize: 13.5,
                            fontFamily: 'monospace',
                            fontWeight: '600',
                            color: selected ? colors.accent : colors.foreground,
                          }}
                        >
                          {model.model_name}
                        </Text>
                        <View style={styles.pickerMetaRow}>
                          <Text
                            style={{
                              fontSize: 11.5,
                              color: colors.foregroundMuted,
                            }}
                          >
                            上下文 {formatTokenCount(model.context_window)} · 输出{' '}
                            {formatTokenCount(model.max_output_tokens)}
                          </Text>
                          {model.supports_vision ? (
                            <PillBadge label="视觉" tone="online" />
                          ) : null}
                          {model.supports_reasoning ? (
                            <PillBadge label="推理" tone="accent" />
                          ) : null}
                        </View>
                      </View>
                      {selected ? (
                        <Check size={17} color={colors.accent} />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            ))
          )}
        </View>
      </BottomSheetModal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 12,
  },
  warnBanner: {
    marginBottom: 4,
  },
  warnRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  warnTextCol: {
    flex: 1,
  },
  warnTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  warnDesc: {
    marginTop: 3,
    fontSize: 12.5,
    lineHeight: 18,
  },
  slotCard: {
    gap: 10,
  },
  slotHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  slotTitleWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  slotIconBox: {
    width: 34,
    height: 34,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  slotTitleTextCol: {
    flex: 1,
  },
  slotBadgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  slotTitle: {
    fontSize: 14.5,
    fontWeight: '600',
  },
  slotDesc: {
    marginTop: 3,
    fontSize: 12,
    lineHeight: 17,
  },
  revertBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  revertBtnText: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  fieldBlock: {
    marginTop: 2,
  },
  fieldLabel: {
    fontSize: 12,
    fontWeight: '500',
    marginBottom: 6,
  },
  pickerTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
    paddingHorizontal: 12,
    minHeight: 42,
    gap: 8,
  },
  pickerTriggerText: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: '500',
  },
  capTagsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  paramsSection: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    paddingTop: 12,
  },
  tempHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  tempLabelWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  stepperGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  stepperBtn: {
    width: 32,
    height: 32,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tempInput: {
    width: 58,
    height: 32,
    borderWidth: 1,
    textAlign: 'center',
    fontFamily: 'monospace',
    fontSize: 13,
    fontWeight: '600',
    paddingVertical: 0,
  },
  presetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 8,
  },
  presetChip: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  thinkingScroll: {
    gap: 6,
    paddingVertical: 2,
  },
  thinkingPill: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  inheritSummary: {
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  errorText: {
    marginTop: 5,
    fontSize: 12,
    lineHeight: 16,
  },
  footerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 4,
  },
  pickerBody: {
    gap: 10,
    paddingBottom: 12,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    paddingHorizontal: 12,
    minHeight: 40,
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 13.5,
    paddingVertical: 6,
  },
  pickerGroup: {
    gap: 6,
    marginTop: 4,
  },
  pickerGroupTitle: {
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 2,
  },
  pickerOptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 10,
  },
  pickerMetaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    marginTop: 4,
  },
});
