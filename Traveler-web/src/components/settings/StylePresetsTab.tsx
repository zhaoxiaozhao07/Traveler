import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Switch from '@radix-ui/react-switch';
import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  FileUp,
  Layers,
  Loader2,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
} from 'lucide-react';
import {
  deleteStylePreset,
  exportStylePresetBlob,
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
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { cn } from '@/lib/utils';

type EditorSubTab = 'groups' | 'entries' | 'policy';

const SLOT_BADGE_MAP: Record<string, { label: string; tone: string }> = {
  pre_char: {
    label: '前置冻结 · 角色前',
    tone: 'bg-sky-500/12 text-sky-600 dark:text-sky-400',
  },
  post_char: {
    label: '前置冻结 · 角色后',
    tone: 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-400',
  },
  post_history: {
    label: '后置近因 · 当轮尾部',
    tone: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
  },
  in_chat_depth: {
    label: '深度注入 · 尾部收敛',
    tone: 'bg-amber-500/12 text-amber-600 dark:text-amber-400',
  },
};

function InlineSwitch({
  checked,
  onCheckedChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel: string;
}) {
  return (
    <Switch.Root
      checked={checked}
      disabled={disabled}
      onCheckedChange={onCheckedChange}
      aria-label={ariaLabel}
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]',
      )}
    >
      <Switch.Thumb
        className={cn(
          'pointer-events-none block h-4 w-4 rounded-full bg-white shadow transition-transform',
          checked ? 'translate-x-4' : 'translate-x-0.5',
        )}
      />
    </Switch.Root>
  );
}

export function StylePresetsTab() {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const listQuery = useQuery({
    queryKey: queryKeys.stylePresets,
    queryFn: listStylePresets,
  });

  const presets = listQuery.data?.presets ?? [];
  const defaultPresetId = listQuery.data?.default_style_preset_id ?? null;

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [subTab, setSubTab] = useState<EditorSubTab>('groups');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [expandedEntryId, setExpandedEntryId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState<string>('');
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);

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
      for (const p of detail.prompts) {
        map.set(p.identifier, p);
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
    mutationFn: (file: File) =>
      importStylePresetFile(file, {
        setAsDefault: presets.length === 0,
      }),
    onSuccess: (created) => {
      setSelectedId(created.id);
      invalidateAll();
      const autoDisabled = Array.isArray(created.import_report?.auto_disabled)
        ? created.import_report.auto_disabled.length
        : 0;
      toast.success(
        autoDisabled > 0
          ? `已导入「${created.name}」（自动休眠 ${autoDisabled} 个重叠外壳区块防裸标签）`
          : `已成功导入文风预设「${created.name}」`,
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

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) {
      return;
    }
    importMutation.mutate(file);
  };

  const handleExport = async (presetId: string, presetName: string) => {
    try {
      const blob = await exportStylePresetBlob(presetId);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${presetName || presetId}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success(`已导出「${presetName}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出预设失败');
    }
  };

  const handleRadioSelect = (groupIdentifiers: string[], clickedId: string) => {
    if (!detail) {
      return;
    }
    const alreadyOn = Boolean(promptById.get(clickedId)?.enabled);
    const toggleMap: Record<string, boolean> = {};
    for (const gid of groupIdentifiers) {
      toggleMap[gid] = alreadyOn ? false : gid === clickedId;
    }
    patchPresetMutation.mutate({ id: detail.id, body: { toggle_map: toggleMap } });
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

  const handleToggleGroupAll = (identifiers: string[], enabled: boolean) => {
    if (!detail) {
      return;
    }
    const toggleMap: Record<string, boolean> = {};
    for (const id of identifiers) {
      toggleMap[id] = enabled;
    }
    patchPresetMutation.mutate({ id: detail.id, body: { toggle_map: toggleMap } });
  };

  const handleSaveEntryContent = (identifier: string) => {
    if (!detail) {
      return;
    }
    patchPresetMutation.mutate(
      {
        id: detail.id,
        body: { content_map: { [identifier]: editingContent } },
      },
      {
        onSuccess: () => {
          toast.success('已保存条目内容');
        },
      },
    );
  };

  const handleSlotOverrideChange = (
    identifier: string,
    slotOverride: StylePresetSlotOverride,
  ) => {
    if (!detail) {
      return;
    }
    patchPresetMutation.mutate({
      id: detail.id,
      body: { slot_override_map: { [identifier]: slotOverride } },
    });
  };

  if (listQuery.isLoading) {
    return (
      <div className="flex items-center justify-center py-12 text-xs text-[var(--text-secondary)]">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        正在加载酒馆文风预设库...
      </div>
    );
  }

  if (listQuery.isError) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-[var(--danger)]/35 bg-[var(--danger-bg)]/40 px-4 py-3 text-xs text-[var(--danger)]">
        <AlertCircle className="h-4 w-4 shrink-0" />
        <span>
          加载文风预设失败：
          {listQuery.error instanceof Error ? listQuery.error.message : '请检查后端连接'}
        </span>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={handleFileChange}
      />

      {/* 顶部标题与导入按钮 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-[var(--text-primary)]">
            酒馆文风预设库
          </h3>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
            导入 SillyTavern Chat Completion 预设 JSON，自动提取单选档位组与分区开关；
            同步作用于前台演员（MainAgent）与玩家帮写/扩写（PlayerAssist），前区随系统提示词冻结缓存，后区动态注入尾部以保持高缓存命中率。
          </p>
        </div>
        <button
          type="button"
          disabled={importMutation.isPending}
          onClick={() => fileInputRef.current?.click()}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {importMutation.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <FileUp className="h-3.5 w-3.5" />
          )}
          导入酒馆预设 (.json)
        </button>
      </div>

      {/* 预设选择器列表 */}
      {presets.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/40 px-6 py-10 text-center">
          <BookOpen className="mx-auto h-7 w-7 text-[var(--text-secondary)]/70" />
          <p className="mt-2.5 text-sm font-medium text-[var(--text-primary)]">
            尚未导入任何酒馆文风预设
          </p>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            点击右上角「导入酒馆预设 (.json)」上传如《在场 v6.2》等预设文件，系统将自动完成重叠标签体检与单选分组提取。
          </p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {presets.map((p) => {
              const isSelected = p.id === selectedId;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setSelectedId(p.id)}
                  className={cn(
                    'flex flex-col items-start gap-1.5 rounded-xl border p-3 text-left transition-colors',
                    isSelected
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)]/50'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]/50',
                  )}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                      {p.name}
                    </span>
                    {p.is_default && (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent)]/15 px-2 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                        <Star className="h-2.5 w-2.5" />
                        全局默认
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                    <span>
                      启用 {p.enabled_entries} / {p.total_entries} 条
                    </span>
                    <span>·</span>
                    <span>前区 ~{p.pre_chat_tokens_est} tok</span>
                    <span>·</span>
                    <span>尾部 ~{p.post_history_tokens_est} tok</span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* 选中预设详情编辑器 */}
          {detailQuery.isLoading || !detail ? (
            <div className="flex items-center justify-center py-10 text-xs text-[var(--text-secondary)]">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              正在加载预设详情...
            </div>
          ) : (
            <div className="space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              {/* 顶部操作栏 */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-sm font-semibold text-[var(--text-primary)]">
                      {detail.name}
                    </h4>
                    <span className="rounded-full bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
                      {detail.enabled_entries} / {detail.total_entries} 条已启用
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                    前区冻结约 {detail.pre_chat_tokens_est} tokens · 当轮尾部近因约{' '}
                    {detail.post_history_tokens_est} tokens
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={setDefaultMutation.isPending}
                    onClick={() =>
                      setDefaultMutation.mutate(detail.is_default ? null : detail.id)
                    }
                    className={cn(
                      'inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors',
                      detail.is_default
                        ? 'border-[var(--accent)]/40 bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                    )}
                  >
                    <Star className="h-3.5 w-3.5" />
                    {detail.is_default ? '取消全局默认' : '设为全局默认'}
                  </button>

                  {detail.has_lite_profile && (
                    <button
                      type="button"
                      disabled={patchPresetMutation.isPending}
                      onClick={() =>
                        patchPresetMutation.mutate(
                          { id: detail.id, body: { apply_profile: 'lite' } },
                          { onSuccess: () => toast.success('已切换为精简模式（Lite）') },
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      精简档
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={patchPresetMutation.isPending}
                    onClick={() =>
                      patchPresetMutation.mutate(
                        { id: detail.id, body: { apply_profile: 'default' } },
                        { onSuccess: () => toast.success('已恢复导入初始开关') },
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    还原默认
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleExport(detail.id, detail.name)}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Download className="h-3.5 w-3.5" />
                    导出
                  </button>

                  <button
                    type="button"
                    onClick={() => setDeleteTarget({ id: detail.id, name: detail.name })}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--danger)] hover:bg-[var(--danger-bg)]/50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    删除
                  </button>
                </div>
              </div>

              {/* 导入体检提示条 */}
              {Array.isArray(detail.import_report?.auto_disabled) &&
                detail.import_report.auto_disabled.length > 0 && (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/8 px-3 py-2 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300">
                    导入体检已自动关闭与 Traveler 原生系统重叠的外壳区块：
                    {(detail.import_report.auto_disabled as string[]).join('、')}
                    （可在下方条目中按需手动开启）。
                  </div>
                )}

              {/* 子视图切换 */}
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: 'groups', label: '快捷档位与分区', icon: Layers },
                    { id: 'entries', label: '全量条目编排', icon: BookOpen },
                    { id: 'policy', label: '注入策略与采样', icon: SlidersHorizontal },
                  ] as const
                ).map((t) => {
                  const Icon = t.icon;
                  const active = subTab === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setSubTab(t.id)}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                        active
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {t.label}
                    </button>
                  );
                })}
                {patchPresetMutation.isPending && (
                  <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)]">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    同步中...
                  </span>
                )}
              </div>

              {/* 子视图 1：快捷档位与分区 */}
              {subTab === 'groups' && (
                <div className="space-y-3">
                  {/* 单选互斥档位区 */}
                  {detail.ui_groups.some((g) => g.kind === 'radio') && (
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      {detail.ui_groups
                        .filter((g) => g.kind === 'radio')
                        .map((group) => {
                          const gIds = group.items.map((opt) => opt.identifier);
                          return (
                            <div
                              key={group.id}
                              className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/35 p-3"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-semibold text-[var(--text-primary)]">
                                  {group.title}
                                </span>
                                <span className="text-[10px] text-[var(--text-secondary)]">
                                  单选（再次点击可取消）
                                </span>
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {group.items.map((opt) => {
                                  const active = Boolean(
                                    promptById.get(opt.identifier)?.enabled,
                                  );
                                  return (
                                    <button
                                      key={opt.identifier}
                                      type="button"
                                      disabled={patchPresetMutation.isPending}
                                      onClick={() =>
                                        handleRadioSelect(gIds, opt.identifier)
                                      }
                                      className={cn(
                                        'inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs transition-colors',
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

                  {/* 多选与成人折叠分区 */}
                  {detail.ui_groups
                    .filter((g) => g.kind !== 'radio')
                    .map((group) => {
                      const isCollapsed =
                        collapsedGroups[group.id] ?? group.collapsed_by_default;
                      const gIds = group.items.map((o) => o.identifier);
                      const onCount = gIds.filter((id) => promptById.get(id)?.enabled).length;
                      return (
                        <div
                          key={group.id}
                          className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                        >
                          <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                            <button
                              type="button"
                              onClick={() =>
                                setCollapsedGroups((prev) => ({
                                  ...prev,
                                  [group.id]: !isCollapsed,
                                }))
                              }
                              className="flex min-w-0 flex-1 items-center gap-2 text-left"
                            >
                              {isCollapsed ? (
                                <ChevronRight className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                              ) : (
                                <ChevronDown className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                              )}
                              <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                                {group.title}
                              </span>
                              <span className="rounded-full bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
                                {onCount} / {gIds.length}
                              </span>
                            </button>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={patchPresetMutation.isPending}
                                onClick={() => handleToggleGroupAll(gIds, true)}
                                className="rounded px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                              >
                                全开
                              </button>
                              <button
                                type="button"
                                disabled={patchPresetMutation.isPending}
                                onClick={() => handleToggleGroupAll(gIds, false)}
                                className="rounded px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                              >
                                全关
                              </button>
                            </div>
                          </div>

                          {!isCollapsed && (
                            <div className="grid grid-cols-1 gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/25 p-3 sm:grid-cols-2">
                              {group.items.map((opt) => {
                                const item = promptById.get(opt.identifier);
                                const enabled = Boolean(item?.enabled);
                                return (
                                  <div
                                    key={opt.identifier}
                                    className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] px-2.5 py-1.5"
                                  >
                                    <div className="min-w-0">
                                      <div className="truncate text-xs text-[var(--text-primary)]">
                                        {opt.label}
                                      </div>
                                      {item?.auto_disabled_reason && (
                                        <div className="truncate text-[10px] text-amber-600 dark:text-amber-400">
                                          {item.auto_disabled_reason}
                                        </div>
                                      )}
                                    </div>
                                    <InlineSwitch
                                      checked={enabled}
                                      disabled={patchPresetMutation.isPending}
                                      onCheckedChange={(checked) =>
                                        handleToggleItem(opt.identifier, checked)
                                      }
                                      ariaLabel={`开关 ${opt.label}`}
                                    />
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>
              )}

              {/* 子视图 2：全量条目编排 */}
              {subTab === 'entries' && (
                <div className="max-h-[420px] divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-xl border border-[var(--border-subtle)]">
                  {detail.prompts
                    .filter((p) => !p.marker && !p.is_separator)
                    .map((item) => {
                      const isExpanded = expandedEntryId === item.identifier;
                      const effSlot =
                        item.slot_override !== 'auto'
                          ? item.slot_override
                          : item.section_hint;
                      const badge = SLOT_BADGE_MAP[effSlot] ?? SLOT_BADGE_MAP.post_history;
                      return (
                        <div key={item.identifier} className="bg-[var(--bg-surface)]">
                          <div className="flex items-center justify-between gap-2 px-3 py-2">
                            <button
                              type="button"
                              onClick={() => {
                                if (isExpanded) {
                                  setExpandedEntryId(null);
                                } else {
                                  setExpandedEntryId(item.identifier);
                                  setEditingContent(item.content);
                                }
                              }}
                              className="flex min-w-0 flex-1 items-center gap-2 text-left"
                            >
                              {isExpanded ? (
                                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                              )}
                              <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                                {item.name}
                              </span>
                              <span
                                className={cn(
                                  'hidden shrink-0 rounded-full px-1.5 py-0.5 text-[10px] sm:inline-flex',
                                  badge.tone,
                                )}
                              >
                                {badge.label}
                              </span>
                              <span className="shrink-0 text-[10px] text-[var(--text-secondary)]">
                                {item.content.length} 字
                              </span>
                            </button>
                            <InlineSwitch
                              checked={item.enabled}
                              disabled={patchPresetMutation.isPending}
                              onCheckedChange={(checked) =>
                                handleToggleItem(item.identifier, checked)
                              }
                              ariaLabel={`切换 ${item.name}`}
                            />
                          </div>
                          {isExpanded && (
                            <div className="space-y-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/35 px-3 py-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                <span className="text-[var(--text-secondary)]">
                                  上下文落位覆盖：
                                </span>
                                <select
                                  value={item.slot_override}
                                  onChange={(e) =>
                                    handleSlotOverrideChange(
                                      item.identifier,
                                      e.target.value as StylePresetSlotOverride,
                                    )
                                  }
                                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)]"
                                >
                                  <option value="auto">
                                    自动（当前：{SLOT_BADGE_MAP[item.section_hint]?.label ?? item.section_hint}）
                                  </option>
                                  <option value="pre_char">强制前置冻结（角色档案前）</option>
                                  <option value="post_char">强制前置冻结（角色档案后）</option>
                                  <option value="post_history">强制后置近因（当轮尾部）</option>
                                </select>
                              </div>
                              <textarea
                                value={editingContent}
                                onChange={(e) => setEditingContent(e.target.value)}
                                rows={5}
                                className="w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 font-mono text-xs leading-relaxed text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                              />
                              <div className="flex justify-end">
                                <button
                                  type="button"
                                  disabled={
                                    patchPresetMutation.isPending ||
                                    editingContent === item.content
                                  }
                                  onClick={() => handleSaveEntryContent(item.identifier)}
                                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-45"
                                >
                                  <Save className="h-3.5 w-3.5" />
                                  保存此条文本
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>
              )}

              {/* 子视图 3：注入策略与采样 */}
              {subTab === 'policy' && (
                <div className="space-y-3">
                  <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/30 p-3.5">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-xs font-semibold text-[var(--text-primary)]">
                          后置条目注入位置
                        </div>
                        <p className="text-[11px] text-[var(--text-secondary)]">
                          推荐「当轮尾部近因」：100% 保活历史 Prefix Cache 且强力打破旧回复文风惯性。
                        </p>
                      </div>
                      <select
                        value={detail.policy.post_history_placement}
                        onChange={(e) =>
                          patchPresetMutation.mutate({
                            id: detail.id,
                            body: {
                              policy: {
                                post_history_placement: e.target.value as
                                  | 'tail_ephemeral'
                                  | 'system_end',
                              },
                            },
                          })
                        }
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                      >
                        <option value="tail_ephemeral">当轮尾部近因（推荐）</option>
                        <option value="system_end">合并入系统提示词末尾（极省 Token）</option>
                      </select>
                    </div>

                    <div className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)]/70 pt-2.5">
                      <div>
                        <div className="text-xs font-semibold text-[var(--text-primary)]">
                          强制简体中文内部推理思考
                        </div>
                        <p className="text-[11px] text-[var(--text-secondary)]">
                          模型开启 Thinking/Reasoning 时附加中文推演约束，杜绝英文列提纲与正文串英文词。
                        </p>
                      </div>
                      <InlineSwitch
                        checked={detail.policy.enforce_chinese_reasoning}
                        disabled={patchPresetMutation.isPending}
                        onCheckedChange={(checked) =>
                          patchPresetMutation.mutate({
                            id: detail.id,
                            body: { policy: { enforce_chinese_reasoning: checked } },
                          })
                        }
                        ariaLabel="强制简体中文内部推理思考"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)]/70 pt-2.5">
                      <div>
                        <div className="text-xs font-semibold text-[var(--text-primary)]">
                          自动解包正文外壳标签
                        </div>
                        <p className="text-[11px] text-[var(--text-secondary)]">
                          若模型输出残留 &lt;正文&gt;/&lt;预演&gt;/&lt;摘要&gt; 或泄漏 &lt;think&gt; 标记，落库前自动提取纯净正文。
                        </p>
                      </div>
                      <InlineSwitch
                        checked={detail.policy.auto_unwrap_output_blocks}
                        disabled={patchPresetMutation.isPending}
                        onCheckedChange={(checked) =>
                          patchPresetMutation.mutate({
                            id: detail.id,
                            body: { policy: { auto_unwrap_output_blocks: checked } },
                          })
                        }
                        ariaLabel="自动解包正文外壳标签"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)]/70 pt-2.5">
                      <div>
                        <div className="text-xs font-semibold text-[var(--text-primary)]">
                          使用预设自带采样参数覆盖模型槽位
                        </div>
                        <p className="text-[11px] text-[var(--text-secondary)]">
                          {detail.sampling.temperature !== null ||
                          detail.sampling.top_p !== null ||
                          detail.sampling.frequency_penalty !== null ||
                          detail.sampling.presence_penalty !== null
                            ? `预设含采样参数：temp=${detail.sampling.temperature ?? '-'} / top_p=${detail.sampling.top_p ?? '-'} / freq=${detail.sampling.frequency_penalty ?? '-'} / pres=${detail.sampling.presence_penalty ?? '-'}`
                            : '当前预设未定义额外采样参数，默认沿用模型槽位配置。'}
                        </p>
                      </div>
                      <InlineSwitch
                        checked={detail.sampling.apply_sampling}
                        disabled={patchPresetMutation.isPending}
                        onCheckedChange={(checked) =>
                          patchPresetMutation.mutate({
                            id: detail.id,
                            body: { sampling: { apply_sampling: checked } },
                          })
                        }
                        ariaLabel="启用预设采样参数"
                      />
                    </div>
                  </div>

                  {detail.regex_rules.length > 0 && (
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                      <div className="text-xs font-semibold text-[var(--text-primary)]">
                        附带正则清洗规则（兼容启用{' '}
                        {detail.regex_rules.filter((r) => r.compatible && r.enabled).length} /{' '}
                        {detail.regex_rules.length} 条）
                      </div>
                      <div className="mt-2 space-y-1">
                        {detail.regex_rules.map((r) => (
                          <div
                            key={r.id}
                            className="flex items-center justify-between gap-2 text-[11px]"
                          >
                            <span className="truncate text-[var(--text-primary)]">{r.name}</span>
                            <span
                              className={cn(
                                'shrink-0 rounded-full px-2 py-0.5 text-[10px]',
                                !r.compatible
                                  ? 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]'
                                  : r.enabled
                                    ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                                    : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                              )}
                            >
                              {!r.compatible ? 'JS 语法跳过' : r.enabled ? '已启用' : '已关闭'}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
          }
        }}
        variant="danger"
        title={`确认删除文风预设「${deleteTarget?.name ?? ''}」？`}
        description="删除后，绑定该预设的角色卡将自动回退至继承全局默认状态，此操作不可撤销。"
        confirmText="确认删除"
        loading={deleteMutation.isPending}
        onConfirm={() => {
          if (deleteTarget) {
            deleteMutation.mutate(deleteTarget.id);
          }
        }}
      />
    </div>
  );
}
