import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertCircle,
  Brain,
  Check,
  Compass,
  Cpu,
  Dices,
  Eye,
  Film,
  HeartPulse,
  Layers,
  Loader2,
  MessageSquare,
  RotateCcw,
  Save,
  Sliders,
  Sparkles,
} from 'lucide-react';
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
import { toast } from '@/components/common/Toast';
import { cn, formatTokenCount } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

// =============================================================================
// 槽位与思考档位元数据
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
  value: ThinkingLevel | '';
  label: string;
}> = [
  { value: '', label: '跟随模型默认' },
  { value: 'off', label: '关闭（off）' },
  { value: 'minimal', label: '极简（minimal）' },
  { value: 'low', label: '低（low）' },
  { value: 'medium', label: '中（medium）' },
  { value: 'high', label: '高（high）' },
  { value: 'xhigh', label: '极高（xhigh）' },
  { value: 'max', label: '最大（max）' },
] as const;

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
  /** 草稿脏状态变化时的可选回调（用于抽屉/弹窗拦截未保存切换） */
  onDirtyChange?: (dirty: boolean) => void;
  className?: string;
}

/**
 * 格式化温度数值为简洁字符串，用于文本输入框初始值展示。
 */
function formatTemperatureText(value: number): string {
  if (!Number.isFinite(value)) {
    return '0.7';
  }
  return String(Number(value.toFixed(2)));
}

/**
 * 校验采样温度字符串输入是否合法（范围 0 ~ 2）。
 */
function parseTemperatureText(
  text: string,
): { valid: true; value: number } | { valid: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { valid: false, error: '请输入 0 到 2 之间的采样温度' };
  }
  if (!/^-?\d*(\.\d+)?$/.test(trimmed)) {
    return { valid: false, error: '请输入有效的数字（例如 0.7）' };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { valid: false, error: '请输入有效的数字' };
  }
  if (num < 0 || num > 2) {
    return { valid: false, error: '采样温度必须在 0 到 2 之间' };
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
  // 两个均未指定模型时，不比较隐藏的温度草稿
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

function formatModelOptionText(model: ModelRecord): string {
  const tags: string[] = [formatTokenCount(model.context_window)];
  if (model.supports_vision) {
    tags.push('视觉');
  }
  if (model.supports_reasoning) {
    tags.push('推理');
  }
  return `${model.model_name}（${tags.join(' · ')}）`;
}

/**
 * 可复用的多槽位模型选择器：
 * - 全局模式：维护 __global__ 全局默认 7 个模型槽位（含 state 与 architect）；
 * - 单卡模式：维护单卡适用的 6 个槽位覆写（不含全局专属 architect），首项固定「跟随全局默认（当前：xxx）」。
 */
export function ModelSlotSelector({
  mode,
  scopeId,
  onSaved,
  onDirtyChange,
  className,
}: ModelSlotSelectorProps) {
  const queryClient = useQueryClient();
  const openGlobalSettings = useUIStore((s) => s.openGlobalSettings);
  const closeCardSettings = useUIStore((s) => s.closeCardSettings);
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

  const [drafts, setDrafts] = useState<DraftMap>(() => buildDraftMap(activeRemoteSlots));
  const [revertingSlot, setRevertingSlot] = useState<SlotName | null>(null);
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

  // 按供应商分组展示模型列表（记录供应商启用状态，供选项禁用与标注使用）
  const groupedModels = useMemo(() => {
    const groups = new Map<string, { label: string; enabled: boolean; items: ModelRecord[] }>();
    for (const model of models) {
      const provider = providerMap.get(model.provider_id);
      const label = provider ? provider.display_name : model.provider_id;
      const enabled = provider ? provider.enabled : true;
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
  }, [models, providerMap]);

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

  // 向上级容器通知草稿脏状态，并在卸载时自动归零
  useEffect(() => {
    onDirtyChange?.(hasDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [hasDirty, onDirtyChange]);

  // 仅在切换作用域、首次加载完成或当前无未保存修改时，用远端槽位同步本地草稿，防止后台刷新冲掉草稿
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

  const handleModelSelect = (slot: SlotName, rawValue: string) => {
    const nextModelId = rawValue.trim() || null;
    const prevDraft = drafts[slot];
    if (nextModelId === null) {
      handleSlotChange(slot, {
        modelId: null,
        temperatureText: formatTemperatureText(SLOT_META[slot].defaultTemperature),
        thinkingLevel: null,
      });
      return;
    }

    // 单卡首次覆写时，若全局已配置同槽位参数，默认继承其温度与思考档位便于微调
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

  // 计算各槽位的温度与供应商启用校验错误
  const slotValidationErrors = useMemo(() => {
    const errMap: Partial<Record<SlotName, { tempError?: string; disabledProviderError?: string }>> = {};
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
        items.push({
          slot_name: slot,
          model_id: null,
        });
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

  const handleResetAll = () => {
    setDrafts(buildDraftMap(activeRemoteSlots));
  };

  const isLoading =
    loadingProviders ||
    loadingModels ||
    loadingGlobalSlots ||
    (mode === 'card' && loadingScopedSlots);

  if (isLoading) {
    return (
      <div className={cn('space-y-3', className)}>
        {visibleSlots.map((slot) => (
          <div
            key={slot}
            className="h-28 animate-pulse rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]"
          />
        ))}
      </div>
    );
  }

  return (
    <div className={cn('space-y-4', className)}>
      {/* 若尚未注册任何模型，给出明确引导 */}
      {models.length === 0 && (
        <div className="flex flex-col gap-3 rounded-xl border border-[color-mix(in_srgb,var(--warning)_35%,var(--border-subtle))] bg-[var(--warning-bg)]/55 p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-2.5 text-[var(--warning)]">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <div className="font-medium">尚未注册可用模型</div>
              <p className="mt-0.5 text-xs leading-relaxed opacity-90">
                请先在「全局设置 → 供应商与模型」中添加供应商并注册模型，之后即可在此分配各个槽位。
              </p>
            </div>
          </div>
          {mode === 'card' && (
            <button
              type="button"
              onClick={() => {
                closeCardSettings();
                openGlobalSettings('providers');
              }}
              className="shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              前往配置供应商
            </button>
          )}
        </div>
      )}

      {/* 模型槽位卡片列表 */}
      <div className="space-y-3">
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
          const selectedModel = effectiveModelId ? modelMap.get(effectiveModelId) : undefined;
          const isMissingRegisteredModel = Boolean(draft.modelId && !modelMap.has(draft.modelId));

          const globalModelLabel = globalRec?.model_id
            ? (() => {
                const gm = modelMap.get(globalRec.model_id);
                if (!gm) {
                  return globalRec.model_id;
                }
                const gp = providerMap.get(gm.provider_id);
                return gp ? `${gp.display_name} / ${gm.model_name}` : gm.id;
              })()
            : null;

          const defaultOptionText =
            mode === 'card'
              ? globalModelLabel
                ? `跟随全局默认（当前：${globalModelLabel}）`
                : '跟随全局默认（未配置）'
              : '未配置（清空该槽位）';

          return (
            <div
              key={slot}
              className={cn(
                'rounded-xl border bg-[var(--bg-card)] p-4 transition-colors',
                isOverridden
                  ? 'border-[color-mix(in_srgb,var(--accent)_45%,var(--border-subtle))]'
                  : 'border-[var(--border-subtle)]',
              )}
            >
              {/* 槽位头部 */}
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex min-w-0 items-start gap-2.5">
                  <div
                    className={cn(
                      'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border',
                      isOverridden
                        ? 'border-[color-mix(in_srgb,var(--accent)_35%,transparent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]',
                    )}
                  >
                    <Icon className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-semibold text-[var(--text-primary)]">
                        {meta.label}
                      </span>
                      <span className="rounded-md bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                        {meta.subtitle}
                      </span>
                      {isOverridden && (
                        <span className="inline-flex items-center rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)]">
                          已覆写
                        </span>
                      )}
                      {isDirty && (
                        <span className="inline-flex items-center rounded-full bg-[var(--warning-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--warning)]">
                          未保存
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                      {meta.description}
                    </p>
                  </div>
                </div>

                {/* 单卡已覆写时提供一键恢复跟随全局按钮 */}
                {mode === 'card' && isOverridden && (
                  <button
                    type="button"
                    disabled={revertingSlot === slot || saveMutation.isPending}
                    onClick={() => void handleRevertSingleSlot(slot)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    {revertingSlot === slot ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RotateCcw className="h-3.5 w-3.5" />
                    )}
                    恢复跟随全局
                  </button>
                )}
              </div>

              {/* 模型选择下拉框 */}
              <div className="mt-3">
                <label
                  htmlFor={`slot-select-${mode}-${scopeId}-${slot}`}
                  className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                >
                  目标模型
                </label>
                <select
                  id={`slot-select-${mode}-${scopeId}-${slot}`}
                  value={draft.modelId ?? ''}
                  onChange={(e) => handleModelSelect(slot, e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-sm text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
                >
                  <option value="">{defaultOptionText}</option>
                  {isMissingRegisteredModel && draft.modelId && (
                    <option value={draft.modelId}>
                      {draft.modelId}（模型已移除或未注册）
                    </option>
                  )}
                  {groupedModels.map((group) => (
                    <optgroup key={group.providerId} label={group.label}>
                      {group.items.map((model) => (
                        <option
                          key={model.id}
                          value={model.id}
                          disabled={!group.enabled}
                        >
                          {group.enabled
                            ? formatModelOptionText(model)
                            : `${formatModelOptionText(model)} · 供应商已停用`}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                {slotValidationErrors[slot]?.disabledProviderError && (
                  <p className="mt-1.5 text-xs text-[var(--danger)]">
                    {slotValidationErrors[slot]?.disabledProviderError}
                  </p>
                )}
              </div>

              {/* 生效模型能力标签摘要 */}
              {selectedModel && (
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-secondary)]">
                    <Cpu className="h-3 w-3 text-[var(--accent)]" />
                    上下文 {formatTokenCount(selectedModel.context_window)}
                  </span>
                  <span className="inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-secondary)]">
                    最大输出 {formatTokenCount(selectedModel.max_output_tokens)}
                  </span>
                  {selectedModel.supports_vision && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-[var(--success-bg)] px-2 py-0.5 font-medium text-[var(--success)]">
                      <Eye className="h-3 w-3" />
                      支持视觉
                    </span>
                  )}
                  {selectedModel.supports_reasoning && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-medium text-[var(--accent)]">
                      <Brain className="h-3 w-3" />
                      支持推理（默认 {selectedModel.default_thinking_level}）
                    </span>
                  )}
                </div>
              )}

              {/* 温度与思考档位参数区 */}
              {draft.modelId ? (
                <div className="mt-3 grid grid-cols-1 gap-3 border-t border-[var(--border-subtle)]/70 pt-3 sm:grid-cols-2">
                  {/* Temperature 温度控制（字符串态受控输入，不实时夹断，提交校验） */}
                  <div>
                    <div className="mb-1.5 flex items-center justify-between text-xs">
                      <label
                        htmlFor={`slot-temp-${mode}-${scopeId}-${slot}`}
                        className="inline-flex items-center gap-1 font-medium text-[var(--text-secondary)]"
                      >
                        <Sliders className="h-3 w-3" />
                        采样温度（Temperature）
                      </label>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={draft.temperatureText}
                        onChange={(e) =>
                          handleSlotChange(slot, {
                            temperatureText: e.target.value,
                          })
                        }
                        aria-label={`${meta.label}采样温度数值`}
                        placeholder="0.0 ~ 2.0"
                        className={cn(
                          'w-16 rounded-lg border bg-[var(--bg-surface)] px-2 py-0.5 text-right font-mono text-xs text-[var(--text-primary)] focus:outline-none',
                          slotValidationErrors[slot]?.tempError
                            ? 'border-[var(--danger)] focus:border-[var(--danger)]'
                            : 'border-[var(--border-subtle)] focus:border-[var(--accent)]',
                        )}
                      />
                    </div>
                    {(() => {
                      const parsedTemp = parseTemperatureText(draft.temperatureText);
                      const sliderTemp = parsedTemp.valid
                        ? parsedTemp.value
                        : Math.min(
                            2,
                            Math.max(
                              0,
                              Number.isFinite(Number(draft.temperatureText))
                                ? Number(draft.temperatureText)
                                : meta.defaultTemperature,
                            ),
                          );
                      return (
                        <input
                          id={`slot-temp-${mode}-${scopeId}-${slot}`}
                          type="range"
                          min={0}
                          max={2}
                          step={0.05}
                          value={sliderTemp}
                          onChange={(e) =>
                            handleSlotChange(slot, {
                              temperatureText: formatTemperatureText(
                                Number.parseFloat(e.target.value),
                              ),
                            })
                          }
                          className="h-1.5 w-full cursor-pointer accent-[var(--accent)]"
                        />
                      );
                    })()}
                    <div className="mt-0.5 flex justify-between text-[10px] text-[var(--text-secondary)]/80">
                      <span>0.0 严谨</span>
                      <span>1.0 均衡</span>
                      <span>2.0 发散</span>
                    </div>
                    {slotValidationErrors[slot]?.tempError && (
                      <p className="mt-1 text-xs text-[var(--danger)]">
                        {slotValidationErrors[slot]?.tempError}
                      </p>
                    )}
                  </div>

                  {/* Thinking Level 思考档位 */}
                  <div>
                    <label
                      htmlFor={`slot-thinking-${mode}-${scopeId}-${slot}`}
                      className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]"
                    >
                      思考深度（Thinking Level）
                    </label>
                    <input
                      id={`slot-thinking-${mode}-${scopeId}-${slot}`}
                      type="text"
                      value={draft.thinkingLevel ?? ''}
                      placeholder="留空跟随模型默认，或输入 high / medium / 自定义值"
                      onChange={(e) => {
                        const raw = e.target.value;
                        handleSlotChange(slot, {
                          thinkingLevel: raw.trim() ? raw : null,
                        });
                      }}
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
                    />
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {THINKING_LEVEL_OPTIONS.map((opt) => {
                        const active =
                          (draft.thinkingLevel ?? '').trim().toLowerCase() ===
                          opt.value;
                        return (
                          <button
                            key={opt.value || 'default'}
                            type="button"
                            onClick={() =>
                              handleSlotChange(slot, {
                                thinkingLevel: (opt.value || null) as ThinkingLevel | null,
                              })
                            }
                            className={cn(
                              'rounded-md border px-1.5 py-0.5 text-[10px] transition-colors',
                              opt.value ? 'font-mono' : '',
                              active
                                ? 'border-[var(--accent)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                            )}
                          >
                            {opt.value || '跟随默认'}
                          </button>
                        );
                      })}
                    </div>
                    <p className="mt-1 text-[11px] text-[var(--text-secondary)]/80">
                      {selectedModel?.supports_reasoning
                        ? '支持推理模型可按场景微调思考预算。'
                        : '非推理模型留「跟随模型默认」即可。'}
                    </p>
                  </div>
                </div>
              ) : (
                mode === 'card' && (
                  <div className="mt-2.5 rounded-lg bg-[var(--bg-surface-subtle)] px-3 py-2 text-xs text-[var(--text-secondary)]">
                    {globalRec ? (
                      <span>
                        当前继承全局参数：温度{' '}
                        <span className="font-mono text-[var(--text-primary)]">
                          {globalRec.temperature.toFixed(2)}
                        </span>
                        ，思考深度{' '}
                        <span className="text-[var(--text-primary)]">
                          {formatThinkingLevelLabel(globalRec.thinking_level)}
                        </span>
                        。选择具体模型后可自定义单卡专属参数。
                      </span>
                    ) : (
                      <span>
                        全局默认槽位尚未指定模型，可在「全局设置 → 默认模型槽位」统一配置，或在此直接为该角色指定模型。
                      </span>
                    )}
                  </div>
                )
              )}
            </div>
          );
        })}
      </div>

      {/* 底部保存操作栏（适配移动端底部安全区） */}
      <div className="sticky bottom-0 pb-[env(safe-area-inset-bottom)]">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-4 py-3 backdrop-blur">
          <div className="text-xs text-[var(--text-secondary)]">
            {hasDirty ? (
              <span className="font-medium text-[var(--warning)]">
                有 {dirtySlots.length} 个槽位已修改，尚未保存
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                <Check className="h-3.5 w-3.5 text-[var(--success)]" />
                所有槽位已与服务端同步，保存后下一轮立即热生效
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {hasDirty && (
              <button
                type="button"
                disabled={saveMutation.isPending}
                onClick={handleResetAll}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                放弃更改
              </button>
            )}
            <button
              type="button"
              disabled={!hasDirty || saveMutation.isPending}
              onClick={handleSaveAll}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
            >
              {saveMutation.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              保存槽位配置
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
