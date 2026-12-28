import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  RotateCcw,
} from 'lucide-react';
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
import { toast } from '@/components/common/Toast';
import { cn } from '@/lib/utils';

export interface CardStylePresetSectionProps {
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

export function CardStylePresetSection({
  card,
  pinnedMainPromptChars,
  pinnedPromptsEnabled,
  onDisablePinnedPrompts,
}: CardStylePresetSectionProps) {
  const queryClient = useQueryClient();
  const [overridesExpanded, setOverridesExpanded] = useState(false);

  const presetsListQuery = useQuery({
    queryKey: queryKeys.stylePresets,
    queryFn: listStylePresets,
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
  const overrides: CardStylePresetOverrides = card.style_preset_overrides ?? EMPTY_OVERRIDES;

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
      const targetId = card.style_preset_id ?? defaultPresetId ?? presets[0]?.id ?? null;
      if (!targetId) {
        toast.error('请先在全局设置「文风预设」中导入预设文件');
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
            nextMode === 'off' ? '已停用本卡文风预设' : '已切换为跟随全局默认文风预设',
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
      { onSuccess: () => toast.success('已清空本卡局部档位覆写') },
    );
  };

  const defaultPresetName =
    presets.find((p) => p.id === defaultPresetId)?.name ?? '未设置';

  return (
    <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <BookOpen className="h-4 w-4 text-[var(--accent)]" />
            <span className="text-sm font-semibold text-[var(--text-primary)]">
              酒馆文风预设
            </span>
            <span
              className={cn(
                'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
                effectivePresetId
                  ? 'bg-[var(--success-bg)] text-[var(--success)]'
                  : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
              )}
            >
              {effectivePresetId
                ? (detail?.name ?? card.effective_style_preset_name ?? '已启用')
                : mode === 'off'
                  ? '已停用'
                  : '未配置全局默认'}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
            同步作用于前台演员（MainAgent）与玩家帮写/扩写（PlayerAssist），自动适配玩家视角与帮写字数档位，不改动磁盘角色卡文件与历史记录；支持在单卡上单独覆写字数、文风、对白等档位。
          </p>
        </div>
        {updateCardMutation.isPending && (
          <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
        )}
      </div>

      {/* 三态模式切换 */}
      <div className="grid grid-cols-3 gap-1.5">
        {(
          [
            { id: 'inherit', label: `跟随全局（${defaultPresetName}）` },
            { id: 'custom', label: '指定专属预设' },
            { id: 'off', label: '停用预设' },
          ] as const
        ).map((opt) => (
          <button
            key={opt.id}
            type="button"
            disabled={updateCardMutation.isPending}
            onClick={() => handleModeChange(opt.id)}
            className={cn(
              'truncate rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors',
              mode === opt.id
                ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            )}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* 自定义预设选择下拉框 */}
      {mode === 'custom' && (
        <select
          value={card.style_preset_id ?? ''}
          disabled={updateCardMutation.isPending}
          onChange={(e) => {
            const val = e.target.value || null;
            updateCardMutation.mutate(
              { style_preset_id: val, style_preset_overrides: EMPTY_OVERRIDES },
              { onSuccess: () => toast.success('已切换本卡专属文风预设') },
            );
          }}
          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
        >
          <option value="">请选择已导入的文风预设</option>
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}（{p.enabled_entries} 条启用）
            </option>
          ))}
        </select>
      )}

      {/* 与全局置顶提示词潜在冲突告警 */}
      {effectivePresetId && pinnedPromptsEnabled && pinnedMainPromptChars > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300">
          <div className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>
              本卡同时启用了全局置顶系统提示词（{pinnedMainPromptChars} 字符），可能与文风预设产生风格冲突。
            </span>
          </div>
          <button
            type="button"
            onClick={onDisablePinnedPrompts}
            className="shrink-0 rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90"
          >
            一键关闭本卡置顶提示词
          </button>
        </div>
      )}

      {/* 单卡局部档位覆写面板 */}
      {detail && detail.ui_groups.some((g) => g.kind === 'radio') && (
        <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            <button
              type="button"
              onClick={() => setOverridesExpanded((v) => !v)}
              className="flex flex-1 items-center gap-1.5 text-left text-xs font-medium text-[var(--text-primary)]"
            >
              {overridesExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              )}
              <span>本卡档位局部覆写</span>
              {overrideCount > 0 && (
                <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                  已自定义 {overrideCount} 项
                </span>
              )}
            </button>
            {overrideCount > 0 && (
              <button
                type="button"
                disabled={updateCardMutation.isPending}
                onClick={handleResetOverrides}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw className="h-3 w-3" />
                恢复默认
              </button>
            )}
          </div>

          {overridesExpanded && (
            <div className="space-y-2.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/30 p-3">
              {detail.ui_groups
                .filter((g) => g.kind === 'radio')
                .map((group) => {
                  const gIds = group.items.map((o) => o.identifier);
                  return (
                    <div key={group.id} className="space-y-1.5">
                      <div className="text-[11px] font-semibold text-[var(--text-primary)]">
                        {group.title}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {group.items.map((opt) => {
                          const active = Boolean(effectiveEnabledMap.get(opt.identifier));
                          return (
                            <button
                              key={opt.identifier}
                              type="button"
                              disabled={updateCardMutation.isPending}
                              onClick={() => handleRadioOverride(gIds, opt.identifier)}
                              className={cn(
                                'inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition-colors',
                                active
                                  ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                              )}
                            >
                              {active && <Check className="h-3 w-3" />}
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
