import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  CopyCheck,
  Eraser,
  Loader2,
  Pin,
  RotateCcw,
  Save,
} from 'lucide-react';
import {
  getAgentPinnedPrompts,
  patchAgentPinnedPrompts,
  queryKeys,
} from '@/api/endpoints';
import { ALL_SLOT_NAMES, type SlotName } from '@/api/types';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { SLOT_META } from '@/components/settings/ModelSlotSelector';
import { cn } from '@/lib/utils';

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

export interface AgentPinnedPromptsTabProps {
  onDirtyChange?: (dirty: boolean) => void;
}

export function AgentPinnedPromptsTab({
  onDirtyChange,
}: AgentPinnedPromptsTabProps) {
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

  // 常态全部折叠：仅点击某一项时才展开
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
    setDrafts((prev) => {
      if (!initialized) {
        return { ...serverPrompts };
      }
      // 仅更新未处于本地编辑态或外部刚刷新完成的数据
      const next = { ...prev };
      for (const slot of ALL_SLOT_NAMES) {
        next[slot] = serverPrompts[slot];
      }
      return next;
    });
    setInitialized(true);
  }, [promptsQuery.data, serverPrompts, initialized]);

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

  // 判断当前全部 7 个 Agent 是否已配置且完全一致
  const unifiedServerPrompt = useMemo(() => {
    const first = serverPrompts[ALL_SLOT_NAMES[0]];
    if (!first.trim()) {
      return null;
    }
    const allSame = ALL_SLOT_NAMES.every((slot) => serverPrompts[slot] === first);
    return allSame ? first : null;
  }, [serverPrompts]);

  const toggleApplyAllPanel = () => {
    setApplyAllExpanded((prev) => {
      const next = !prev;
      if (next && !applyAllDraft.trim() && unifiedServerPrompt) {
        setApplyAllDraft(unifiedServerPrompt);
      }
      return next;
    });
  };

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

  const handleSaveSingle = async (slot: SlotName) => {
    setSavingTarget(slot);
    try {
      await patchMutation.mutateAsync({
        prompts: { [slot]: normalizePromptText(drafts[slot]) },
      });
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
      <div className="flex items-center justify-center py-12 text-xs text-[var(--text-secondary)]">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        正在加载 Agent 置顶提示词配置...
      </div>
    );
  }

  if (promptsQuery.isError) {
    return (
      <div className="flex items-center gap-2.5 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/40 px-4 py-3 text-xs text-[var(--danger)]">
        <AlertCircle className="h-4 w-4 shrink-0" />
        <span>
          加载置顶提示词失败：
          {promptsQuery.error instanceof Error
            ? promptsQuery.error.message
            : '请检查后端连接'}
        </span>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* 头部说明与状态概览 */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-[var(--text-primary)]">
            Agent 置顶系统提示词
          </h3>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
            为任意 Agent 设置最高优先级的置顶系统提示词。每次调用对应 LLM 时，该内容将始终位于
            <span className="mx-1 rounded bg-[var(--bg-surface-subtle)] px-1 py-0.5 font-mono text-[11px] text-[var(--text-primary)]">
              system_prompt
            </span>
            最顶部并换行拼接原有提示词，默认折叠隐藏以保持界面整洁。
          </p>
        </div>
        <span
          className={cn(
            'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium',
            configuredCount > 0
              ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
              : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
          )}
        >
          <Pin className="h-3 w-3" />
          {configuredCount} / {ALL_SLOT_NAMES.length} 已配置
        </span>
      </div>

      {/* 统一应用到所有 Agent（默认折叠，点击展开） */}
      <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <button
          type="button"
          onClick={toggleApplyAllPanel}
          aria-expanded={applyAllExpanded}
          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]/60"
        >
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
              <CopyCheck className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-[var(--text-primary)]">
                  统一设置并应用到所有 Agent
                </span>
                {unifiedServerPrompt && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                    <Check className="h-2.5 w-2.5" />
                    当前全部一致 · {unifiedServerPrompt.length} 字
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                编写一段通用最高优先级指令，一键同步至全部 7 个 Agent，随后仍可按需单独微调。
              </p>
            </div>
          </div>
          {applyAllExpanded ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
          )}
        </button>

        {applyAllExpanded && (
          <div className="space-y-3 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/35 px-4 py-3.5">
            <textarea
              value={applyAllDraft}
              onChange={(e) => setApplyAllDraft(e.target.value)}
              rows={5}
              placeholder="输入要永久置顶于所有 Agent system_prompt 最开头的指令..."
              className="w-full resize-y rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 font-mono text-xs leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/60 focus:border-[var(--accent)] focus:outline-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-[var(--text-secondary)]">
                当前输入：{applyAllDraft.length} 字符
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={configuredCount === 0 || patchMutation.isPending}
                  onClick={() => setConfirmAction({ type: 'clear_all' })}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--danger)]/40 hover:bg-[var(--danger-bg)]/50 hover:text-[var(--danger)] disabled:opacity-45"
                >
                  <Eraser className="h-3.5 w-3.5" />
                  清空全部
                </button>
                <button
                  type="button"
                  disabled={!applyAllDraft.trim() || patchMutation.isPending}
                  onClick={handleRequestApplyToAll}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {savingTarget === 'all' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CopyCheck className="h-3.5 w-3.5" />
                  )}
                  应用到所有 Agent
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 7 个 Agent 独立折叠手风琴列表（常态全部隐藏，点击某项才展开） */}
      <div className="space-y-2">
        <div className="flex items-center justify-between px-0.5">
          <span className="text-xs font-medium text-[var(--text-secondary)]">
            按 Agent 单独配置（点击任意项展开）
          </span>
          {expandedAgent && (
            <button
              type="button"
              onClick={() => setExpandedAgent(null)}
              className="text-[11px] text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
            >
              全部收起
            </button>
          )}
        </div>

        <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {ALL_SLOT_NAMES.map((slot) => {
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
              <div key={slot}>
                <button
                  type="button"
                  onClick={() =>
                    setExpandedAgent((prev) => (prev === slot ? null : slot))
                  }
                  aria-expanded={isExpanded}
                  className={cn(
                    'flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors',
                    isExpanded
                      ? 'bg-[var(--bg-surface-subtle)]/55'
                      : 'hover:bg-[var(--bg-hover)]/50',
                  )}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <div
                      className={cn(
                        'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors',
                        hasSavedPrompt
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                      )}
                    >
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-[var(--text-primary)]">
                          {meta.label}
                        </span>
                        <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                          {meta.subtitle}
                        </span>
                        {slotDirty && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                            未保存
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">
                        {meta.description}
                      </p>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2.5">
                    <span
                      className={cn(
                        'rounded-full px-2 py-0.5 text-[11px] font-medium',
                        hasSavedPrompt
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                      )}
                    >
                      {hasSavedPrompt ? `已置顶 · ${serverVal.length} 字` : '未配置'}
                    </span>
                    {isExpanded ? (
                      <ChevronDown className="h-4 w-4 text-[var(--text-secondary)]" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-[var(--text-secondary)]" />
                    )}
                  </div>
                </button>

                {isExpanded && (
                  <div className="space-y-3 border-t border-[var(--border-subtle)]/80 bg-[var(--bg-surface-subtle)]/25 px-4 py-3.5">
                    <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      {AGENT_SCOPE_HINTS[slot]}
                    </p>
                    <textarea
                      value={draftVal}
                      onChange={(e) =>
                        setDrafts((prev) => ({
                          ...prev,
                          [slot]: e.target.value,
                        }))
                      }
                      rows={5}
                      placeholder={`输入「${meta.label}」的永久置顶系统提示词（留空表示不追加置顶内容）...`}
                      className="w-full resize-y rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 font-mono text-xs leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]/60 focus:border-[var(--accent)] focus:outline-none"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        {draftVal.trim().length > 0
                          ? `共 ${draftVal.length} 字符 · 拼接时自动换行置于顶部`
                          : '未配置置顶提示词'}
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        {draftVal.length > 0 && (
                          <button
                            type="button"
                            disabled={patchMutation.isPending}
                            onClick={() =>
                              setDrafts((prev) => ({ ...prev, [slot]: '' }))
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
                          >
                            <Eraser className="h-3.5 w-3.5" />
                            清空
                          </button>
                        )}
                        {slotDirty && (
                          <button
                            type="button"
                            disabled={patchMutation.isPending}
                            onClick={() =>
                              setDrafts((prev) => ({ ...prev, [slot]: serverVal }))
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            还原
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={!slotDirty || patchMutation.isPending}
                          onClick={() => void handleSaveSingle(slot)}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45"
                        >
                          {isSavingThis ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Save className="h-3.5 w-3.5" />
                          )}
                          保存
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 存在多项未保存草稿时的底部统一保存栏 */}
      {isDirty && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5">
          <span className="text-xs font-medium text-amber-700 dark:text-amber-300">
            有 {dirtySlots.length} 个 Agent 的置顶提示词尚未保存
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={patchMutation.isPending}
              onClick={() => setDrafts({ ...serverPrompts })}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              放弃全部
            </button>
            <button
              type="button"
              disabled={patchMutation.isPending}
              onClick={() => void handleSaveAllDirty()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {savingTarget === 'bulk' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              保存全部更改
            </button>
          </div>
        </div>
      )}

      {/* 覆盖全部 / 清空全部二次确认 */}
      <ConfirmDialog
        open={Boolean(confirmAction)}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmAction(null);
          }
        }}
        variant={confirmAction?.type === 'clear_all' ? 'danger' : 'default'}
        title={
          confirmAction?.type === 'clear_all'
            ? '确认清空全部 Agent 置顶提示词？'
            : '确认覆盖所有 Agent 的置顶提示词？'
        }
        description={
          confirmAction?.type === 'clear_all'
            ? '清空后，全部 7 个 Agent 将不再前置任何自定义系统提示词。'
            : '当前已有独立配置的 Agent 置顶提示词或未保存草稿，继续操作会将全部 7 个 Agent 统一覆盖为本次输入内容。'
        }
        confirmText={
          confirmAction?.type === 'clear_all' ? '确认清空全部' : '确认应用到所有'
        }
        loading={savingTarget === 'all'}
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
    </div>
  );
}
