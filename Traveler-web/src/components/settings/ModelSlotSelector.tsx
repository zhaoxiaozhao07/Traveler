import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Brain,
  Check,
  Cpu,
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
  AlertCircle,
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
  temperature: number;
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
  className?: string;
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
      result[slot] = {
        modelId: rec.model_id,
        temperature: Number.isFinite(rec.temperature)
          ? rec.temperature
          : SLOT_META[slot].defaultTemperature,
        thinkingLevel: rec.thinking_level ?? null,
      };
    } else {
      result[slot] = {
        modelId: null,
        temperature: SLOT_META[slot].defaultTemperature,
        thinkingLevel: null,
      };
    }
  }
  return result;
}

function isSlotDraftEqual(a: SlotDraft, b: SlotDraft): boolean {
  return (
    a.modelId === b.modelId &&
    Math.abs(a.temperature - b.temperature) < 0.001 &&
    a.thinkingLevel === b.thinkingLevel
  );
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
 * 可复用的五槽位模型选择器：
 * - 全局模式：维护 __global__ 全局默认模型槽位；
 * - 单卡模式：首项固定「跟随全局默认（当前：xxx）」，支持醒目覆写标记与一键恢复跟随全局。
 */
export function ModelSlotSelector({
  mode,
  scopeId,
  onSaved,
  className,
}: ModelSlotSelectorProps) {
  const queryClient = useQueryClient();
  const openGlobalSettings = useUIStore((s) => s.openGlobalSettings);
  const closeCardSettings = useUIStore((s) => s.closeCardSettings);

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

  // 当作用域切换或远端槽位更新时重置本地草稿
  useEffect(() => {
    setDrafts(buildDraftMap(activeRemoteSlots));
  }, [scopeId, activeRemoteSlots]);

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

  // 按供应商分组展示模型列表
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
      label: info.enabled ? info.label : `${info.label}（已停用）`,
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
    return ALL_SLOT_NAMES.filter(
      (slot) => !isSlotDraftEqual(drafts[slot], remoteDrafts[slot]),
    );
  }, [drafts, remoteDrafts]);

  const hasDirty = dirtySlots.length > 0;

  const saveMutation = useMutation({
    mutationFn: (items: ModelSlotItemRequest[]) => putModelSlots(scopeId, items),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.modelSlots(scopeId), updated);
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
        temperature: SLOT_META[slot].defaultTemperature,
        thinkingLevel: null,
      });
      return;
    }

    // 单卡首次覆写时，若全局已配置同槽位参数，默认继承其温度与思考档位便于微调
    const globalRef = mode === 'card' ? globalSlotMap.get(slot) : undefined;
    const shouldInheritParams = prevDraft.modelId === null && Boolean(globalRef);
    handleSlotChange(slot, {
      modelId: nextModelId,
      temperature: shouldInheritParams
        ? globalRef!.temperature
        : prevDraft.temperature,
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
        temperature: SLOT_META[slot].defaultTemperature,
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
          temperature: SLOT_META[slot].defaultTemperature,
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

  const handleSaveAll = () => {
    const targetSlots = dirtySlots.length > 0 ? dirtySlots : [...ALL_SLOT_NAMES];
    const items: ModelSlotItemRequest[] = targetSlots.map((slot) => {
      const d = drafts[slot];
      if (!d.modelId) {
        return {
          slot_name: slot,
          model_id: null,
        };
      }
      const clampedTemp = Math.min(2, Math.max(0, Number(d.temperature) || 0));
      return {
        slot_name: slot,
        model_id: d.modelId,
        temperature: Number(clampedTemp.toFixed(2)),
        thinking_level: d.thinkingLevel,
      };
    });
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
        {ALL_SLOT_NAMES.map((slot) => (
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

      {/* 五个模型槽位卡片列表 */}
      <div className="space-y-3">
        {ALL_SLOT_NAMES.map((slot) => {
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
                        <option key={model.id} value={model.id}>
                          {formatModelOptionText(model)}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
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
                  {/* Temperature 温度控制 */}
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
                        type="number"
                        min={0}
                        max={2}
                        step={0.05}
                        value={draft.temperature}
                        onChange={(e) => {
                          const parsed = Number.parseFloat(e.target.value);
                          if (!Number.isNaN(parsed)) {
                            handleSlotChange(slot, {
                              temperature: Math.min(2, Math.max(0, parsed)),
                            });
                          }
                        }}
                        aria-label={`${meta.label}采样温度数值`}
                        className="w-16 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-right font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </div>
                    <input
                      id={`slot-temp-${mode}-${scopeId}-${slot}`}
                      type="range"
                      min={0}
                      max={2}
                      step={0.05}
                      value={draft.temperature}
                      onChange={(e) =>
                        handleSlotChange(slot, {
                          temperature: Number.parseFloat(e.target.value),
                        })
                      }
                      className="h-1.5 w-full cursor-pointer accent-[var(--accent)]"
                    />
                    <div className="mt-0.5 flex justify-between text-[10px] text-[var(--text-secondary)]/80">
                      <span>0.0 严谨</span>
                      <span>1.0 均衡</span>
                      <span>2.0 发散</span>
                    </div>
                  </div>

                  {/* Thinking Level 思考档位 */}
                  <div>
                    <label
                      htmlFor={`slot-thinking-${mode}-${scopeId}-${slot}`}
                      className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]"
                    >
                      思考深度（Thinking Level）
                    </label>
                    <select
                      id={`slot-thinking-${mode}-${scopeId}-${slot}`}
                      value={draft.thinkingLevel ?? ''}
                      onChange={(e) =>
                        handleSlotChange(slot, {
                          thinkingLevel: (e.target.value || null) as ThinkingLevel | null,
                        })
                      }
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
                    >
                      {THINKING_LEVEL_OPTIONS.map((opt) => (
                        <option key={opt.value || 'default'} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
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

      {/* 底部保存操作栏 */}
      <div className="sticky bottom-0 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-4 py-3 backdrop-blur">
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
  );
}
