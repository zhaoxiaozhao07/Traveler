import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Activity,
  AlertCircle,
  EyeOff,
  History,
  Info,
  Loader2,
  PencilLine,
  Pin,
  RotateCcw,
  Save,
  Settings2,
  ShieldAlert,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import { patchCardStateManual, queryKeys } from '@/api/endpoints';
import type {
  CardRecord,
  CardStateResponse,
  StateField,
  StatePatchRecord,
} from '@/api/types';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import {
  computeGaugePercent,
  formatNumericValue,
  formatStatePatch,
  formatStateScalar,
  resolveFieldValue,
  resolveNumericFieldValue,
  resolveTagsFieldValue,
  type FormattedPatchInfo,
} from '@/lib/stateFormat';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

export interface StateReadOnlyPanelProps {
  card: CardRecord;
  stateData: CardStateResponse | undefined;
  isLoading: boolean;
  errorMessage: string | null;
  onRetry: () => void;
}

interface FieldGroupBucket {
  id: string;
  label: string;
  fields: StateField[];
}

/** 超过该字符长度视为长文本类变动（如心声），切换为双行左竖线引用块呈现 */
const LONG_DELTA_THRESHOLD = 14;

function getPatchToneStyles(tone: FormattedPatchInfo['tone'], hidden: boolean) {
  if (hidden) {
    return {
      dot: 'bg-[var(--director-warn)]',
      pill: 'bg-[var(--director-warn-bg)] text-[var(--director-warn)] border-[color-mix(in_srgb,var(--director-warn)_38%,transparent)]',
      quoteBorder: 'border-l-[var(--director-warn)]',
      quoteBg: 'bg-[color-mix(in_srgb,var(--director-warn-bg)_50%,transparent)]',
      label: 'text-[var(--director-warn)]',
      reason: 'text-[var(--director-warn)]/85',
    };
  }
  if (tone === 'positive') {
    return {
      dot: 'bg-[var(--success)]',
      pill: 'bg-[var(--success-bg)] text-[var(--success)] border-[color-mix(in_srgb,var(--success)_30%,transparent)]',
      quoteBorder: 'border-l-[var(--success)]',
      quoteBg: 'bg-[color-mix(in_srgb,var(--success-bg)_45%,transparent)]',
      label: 'text-[var(--text-primary)]',
      reason: 'text-[var(--text-secondary)]',
    };
  }
  if (tone === 'negative') {
    return {
      dot: 'bg-[var(--danger)]',
      pill: 'bg-[var(--danger-bg)] text-[var(--danger)] border-[color-mix(in_srgb,var(--danger)_30%,transparent)]',
      quoteBorder: 'border-l-[var(--danger)]',
      quoteBg: 'bg-[color-mix(in_srgb,var(--danger-bg)_45%,transparent)]',
      label: 'text-[var(--text-primary)]',
      reason: 'text-[var(--text-secondary)]',
    };
  }
  return {
    dot: 'bg-[var(--accent)]',
    pill: 'bg-[var(--accent-soft)] text-[var(--accent)] border-[color-mix(in_srgb,var(--accent)_30%,transparent)]',
    quoteBorder: 'border-l-[var(--accent)]',
    quoteBg: 'bg-[color-mix(in_srgb,var(--accent-soft)_38%,transparent)]',
    label: 'text-[var(--text-primary)]',
    reason: 'text-[var(--text-secondary)]',
  };
}

/**
 * 右侧工作区抽屉「状态」只读页签内容组件（全面对齐移动端 StateReadOnlyTab 设计）：
 * - 严格只读（绝不提供任何编辑框或保存按钮）；
 * - 按 schema.groups 分组卡片渲染 gauge / number / text / tags 四类字段；
 * - 隐藏指标以琥珀色虚线边框（border-dashed）与「隐藏指标」徽标清晰区分；
 * - 底部最近变动记录采用结构化左对齐排版、语义色趋势胶囊与长文本引用块，杜绝文字挤压。
 */
export function StateReadOnlyPanel({
  card,
  stateData,
  isLoading,
  errorMessage,
  onRetry,
}: StateReadOnlyPanelProps) {
  const queryClient = useQueryClient();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const openCardSettings = useUIStore((s) => s.openCardSettings);

  const [editModalOpen, setEditModalOpen] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const [editReason, setEditReason] = useState('导演手动修正状态');

  const schema = stateData?.schema ?? null;
  const current = stateData?.current ?? null;
  const values = current?.values ?? null;

  const manualStateMutation = useMutation({
    mutationFn: (payload: {
      values?: Record<string, unknown>;
      reset?: boolean;
      reason?: string;
    }) => patchCardStateManual(card.id, payload),
    onSuccess: (updated, vars) => {
      queryClient.setQueryData(queryKeys.cardState(card.id, true), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cardStatePrefix(card.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cardGitLog(card.id, true) });
      setEditModalOpen(false);
      setResetConfirmOpen(false);
      toast.success(vars.reset ? '已将状态快照重置为 Schema 初始值' : '已保存导演手动修正的状态数值');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '修改角色状态失败');
    },
  });

  const openManualEditModal = () => {
    if (!schema) {
      return;
    }
    const nextDraft: Record<string, string> = {};
    for (const f of schema.fields) {
      const val = resolveFieldValue(f, values);
      if (f.type === 'tags') {
        nextDraft[f.key] = Array.isArray(val) ? val.join(', ') : '';
      } else {
        nextDraft[f.key] = String(val ?? '');
      }
    }
    setDraftValues(nextDraft);
    setEditReason('导演手动修正状态');
    setEditModalOpen(true);
  };

  const handleSubmitManualEdit = () => {
    if (!schema) {
      return;
    }
    const parsedValues: Record<string, unknown> = {};
    for (const f of schema.fields) {
      const raw = draftValues[f.key] ?? '';
      if (f.type === 'gauge' || f.type === 'number') {
        const num = Number(raw.trim());
        if (!Number.isFinite(num)) {
          toast.error(`字段「${f.label}」必须输入有效数字`);
          return;
        }
        parsedValues[f.key] = num;
      } else if (f.type === 'tags') {
        parsedValues[f.key] = raw
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean);
      } else {
        parsedValues[f.key] = raw;
      }
    }
    manualStateMutation.mutate({
      values: parsedValues,
      reason: editReason.trim() || '导演手动修正状态',
    });
  };

  // 当前视角下可见的字段列表（普通模式兜底过滤 hidden 字段）
  const visibleFields = useMemo<StateField[]>(() => {
    if (!schema?.fields) {
      return [];
    }
    return schema.fields.filter((field) => directorDebugMode || !field.hidden);
  }, [directorDebugMode, schema]);

  // 按 groups 归类字段，未归属或未匹配组的字段放入「其他状态」默认组
  const groupedBuckets = useMemo<FieldGroupBucket[]>(() => {
    if (visibleFields.length === 0) {
      return [];
    }
    const groups = schema?.groups ?? [];
    const bucketMap = new Map<string, FieldGroupBucket>();
    const orderedIds: string[] = [];

    for (const g of groups) {
      if (!g.id || bucketMap.has(g.id)) {
        continue;
      }
      bucketMap.set(g.id, { id: g.id, label: g.label || g.id, fields: [] });
      orderedIds.push(g.id);
    }

    const otherFields: StateField[] = [];
    for (const field of visibleFields) {
      const groupId = field.group ?? '';
      if (groupId && bucketMap.has(groupId)) {
        bucketMap.get(groupId)!.fields.push(field);
      } else {
        otherFields.push(field);
      }
    }

    const result: FieldGroupBucket[] = [];
    for (const id of orderedIds) {
      const bucket = bucketMap.get(id)!;
      if (bucket.fields.length > 0) {
        result.push(bucket);
      }
    }
    if (otherFields.length > 0) {
      result.push({
        id: '__other__',
        label: '其他状态',
        fields: otherFields,
      });
    }
    return result;
  }, [schema?.groups, visibleFields]);

  // 字段键名到中文标签的映射
  const fieldLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of schema?.fields ?? []) {
      map.set(f.key, f.label);
    }
    return map;
  }, [schema?.fields]);

  // 最近一轮变动记录（普通模式下兜底过滤 hidden 条目）
  const recentPatches = useMemo<FormattedPatchInfo[]>(() => {
    const raw: StatePatchRecord[] = current?.last_patches ?? [];
    return raw
      .filter((patch) => patch && patch.key && (directorDebugMode || !patch.hidden))
      .map((patch) => formatStatePatch(patch, fieldLabelMap.get(patch.key)));
  }, [current?.last_patches, directorDebugMode, fieldLabelMap]);

  if (isLoading && !stateData) {
    return (
      <div className="flex h-48 items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
        <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
        <span>正在读取角色状态…</span>
      </div>
    );
  }

  if (errorMessage) {
    return (
      <div className="m-3.5 rounded-2xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 p-3.5 text-xs text-[var(--danger)]">
        <div className="flex items-center gap-1.5 font-semibold">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>状态加载失败</span>
        </div>
        <p className="mt-1.5 leading-relaxed opacity-90">{errorMessage}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-2.5 rounded-lg border border-current/30 bg-[var(--bg-surface)]/85 px-3 py-1 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-surface)]"
        >
          重新加载
        </button>
      </div>
    );
  }

  if (!stateData?.has_schema || !schema) {
    return (
      <div className="flex h-52 flex-col items-center justify-center px-5 text-center text-xs text-[var(--text-secondary)]">
        <Activity className="mb-2 h-7 w-7 opacity-45" />
        <p className="font-medium text-[var(--text-primary)]">
          当前角色卡未配置结构化状态
        </p>
        <p className="mt-1 leading-relaxed opacity-85">
          当角色卡工作区存在合法的 State/schema.json 后，这里将自动呈现只读状态面板。
        </p>
      </div>
    );
  }

  const isTrackingEnabled =
    card.state_config?.enabled !== false && stateData.enabled !== false;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3.5 pb-[calc(1rem+env(safe-area-inset-bottom))]">
      {/* 状态追踪关闭提醒横幅 */}
      {!isTrackingEnabled && (
        <div className="mb-3.5 flex items-start gap-2.5 rounded-2xl border border-[color-mix(in_srgb,var(--director-warn)_40%,var(--border-subtle))] bg-[var(--director-warn-bg)]/55 px-3.5 py-3 text-xs leading-relaxed text-[var(--text-primary)]">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-[var(--director-warn)]" />
          <div className="min-w-0 flex-1">
            <div>
              <span className="font-bold text-[var(--director-warn)]">
                状态追踪已关闭：
              </span>
              当前仅展示已有状态快照，对话期间将暂停自动结算。
            </div>
            <button
              type="button"
              onClick={() => openCardSettings(card.id, 'state')}
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-[var(--director-warn)]/60 bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--director-warn)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              <Settings2 className="h-3 w-3" />
              前往单卡设置开启
            </button>
          </div>
        </div>
      )}

      {/* 顶部摘要行（开启导演调试视角时解锁受控手动修正与重置基线） */}
      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2 px-0.5 text-xs text-[var(--text-secondary)]">
        <span>
          {current && current.last_turn_index > 0
            ? `最近结算：第 ${current.last_turn_index} 轮`
            : '当前为初始基线状态'}
        </span>
        {directorDebugMode ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={openManualEditModal}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--director-warn)]/45 bg-[var(--director-warn-bg)]/70 px-2 py-1 text-[11px] font-medium text-[var(--director-warn)] transition-colors hover:bg-[var(--director-warn-bg)]"
            >
              <PencilLine className="h-3 w-3" />
              <span>手动修正</span>
            </button>
            <button
              type="button"
              onClick={() => setResetConfirmOpen(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--danger)]"
            >
              <RotateCcw className="h-3 w-3" />
              <span>重置</span>
            </button>
          </div>
        ) : (
          <span>共 {visibleFields.length} 项可见 · 严格只读</span>
        )}
      </div>

      {/* 导演视角受控状态手动修正弹窗 */}
      <Dialog.Root
        open={editModalOpen}
        onOpenChange={(open) => {
          if (!open && !manualStateMutation.isPending) {
            setEditModalOpen(false);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[1px]" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-[71] flex max-h-[84vh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-floating)] focus:outline-none">
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
              <div>
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)]">
                  导演调试 · 手动修正状态数值
                </Dialog.Title>
                <Dialog.Description className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                  提交前自动按 State/schema.json 上下界校验并写入 Git 版本历史。
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="关闭"
                  className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </Dialog.Close>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4 text-xs">
              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  修改备注（写入 Git 提交记录）
                </label>
                <input
                  type="text"
                  value={editReason}
                  onChange={(e) => setEditReason(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>

              {schema.fields.map((field) => (
                <div
                  key={field.key}
                  className="space-y-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <label className="font-medium text-[var(--text-primary)]">
                      {field.label}{' '}
                      <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                        ({field.key})
                      </span>
                    </label>
                    <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                      {field.type}
                      {field.min !== undefined && field.min !== null ? ` min:${field.min}` : ''}
                      {field.max !== undefined && field.max !== null ? ` max:${field.max}` : ''}
                    </span>
                  </div>
                  <input
                    type={field.type === 'gauge' || field.type === 'number' ? 'number' : 'text'}
                    value={draftValues[field.key] ?? ''}
                    onChange={(e) =>
                      setDraftValues((prev) => ({
                        ...prev,
                        [field.key]: e.target.value,
                      }))
                    }
                    placeholder={
                      field.type === 'tags' ? '多个标签用逗号分隔' : ''
                    }
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
              ))}
            </div>

            <div className="flex shrink-0 justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={manualStateMutation.isPending}
                  className="rounded-xl border border-[var(--border-subtle)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  取消
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={manualStateMutation.isPending}
                onClick={handleSubmitManualEdit}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-white disabled:opacity-50 dark:text-[#131314]"
              >
                {manualStateMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                <span>保存状态</span>
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 重置为初始基线二次确认 */}
      <ConfirmDialog
        open={resetConfirmOpen}
        onOpenChange={(open) => {
          if (!open && !manualStateMutation.isPending) {
            setResetConfirmOpen(false);
          }
        }}
        variant="danger"
        title="确认重置状态为初始基线？"
        description="将按 State/schema.json 的默认值重置当前角色卡所有结构化状态字段，并记录一次 Git 提交快照。"
        confirmText="确认重置"
        cancelText="取消"
        loading={manualStateMutation.isPending}
        onConfirm={() => {
          manualStateMutation.mutate({ reset: true, reason: '导演重置初始状态' });
        }}
      />

      {/* 按分组渲染状态字段卡片 */}
      {groupedBuckets.length === 0 ? (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-4 py-8 text-center text-xs text-[var(--text-secondary)]">
          <EyeOff className="mx-auto mb-2 h-5 w-5 opacity-55" />
          <p className="font-medium text-[var(--text-primary)]">
            当前视角下暂无可公开展示的状态字段
          </p>
          {!directorDebugMode && (
            <p className="mt-1 text-[11.5px] opacity-80">
              如需查看隐藏指标，请开启顶栏「导演视角」。
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {groupedBuckets.map((bucket) => (
            <section
              key={bucket.id}
              aria-label={bucket.label}
              className="space-y-2"
            >
              <div className="flex items-center justify-between px-0.5">
                <h3 className="text-[12.5px] font-semibold text-[var(--text-secondary)]">
                  {bucket.label}
                </h3>
                <span className="font-mono text-[11px] text-[var(--text-secondary)]/70 tabular-nums">
                  {bucket.fields.length}
                </span>
              </div>

              <div className="space-y-2">
                {bucket.fields.map((field) => {
                  const isHidden = Boolean(field.hidden);
                  const isDirectorOnly = field.visible_to_main === false;

                  // 隐藏指标使用琥珀色虚线框 + 琥珀柔底，视觉与移动端 StateReadOnlyTab 一致
                  const cardClass = cn(
                    'rounded-2xl border p-3.5 transition-colors',
                    isHidden
                      ? 'border-dashed border-[var(--director-warn)]/75 bg-[color-mix(in_srgb,var(--director-warn-bg)_32%,var(--bg-card))]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-card)]',
                  );

                  const headerBadges = (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {field.pinned && (
                        <span
                          title="已置顶到顶部状态条"
                          className="inline-flex items-center gap-0.5 rounded-full bg-[var(--bg-sidebar)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]"
                        >
                          <Pin className="h-2.5 w-2.5" />
                          置顶
                        </span>
                      )}
                      {isHidden && (
                        <span className="inline-flex items-center gap-0.5 rounded-full border border-[color-mix(in_srgb,var(--director-warn)_45%,transparent)] bg-[var(--director-warn-bg)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--director-warn)]">
                          <EyeOff className="h-2.5 w-2.5" />
                          隐藏指标
                        </span>
                      )}
                      {directorDebugMode && isDirectorOnly && (
                        <span
                          title="该字段不注入 MainAgent，仅幕后导演可见"
                          className="inline-flex items-center gap-0.5 rounded-full bg-[var(--director-warn-bg)]/80 px-2 py-0.5 text-[10.5px] font-semibold text-[var(--director-warn)]"
                        >
                          <ShieldAlert className="h-2.5 w-2.5" />
                          仅导演可见
                        </span>
                      )}
                    </div>
                  );

                  const debugRuleFooter =
                    directorDebugMode && field.update_rule ? (
                      <div className="mt-2.5 border-t border-[var(--border-subtle)]/75 pt-2 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                        <span className="font-semibold text-[var(--director-warn)]">
                          更新规则：
                        </span>
                        <span>{field.update_rule}</span>
                      </div>
                    ) : null;

                  if (field.type === 'gauge') {
                    const numVal = resolveNumericFieldValue(field, values);
                    const minVal = field.min ?? 0;
                    const maxVal = field.max ?? 100;
                    const percent = computeGaugePercent(numVal, minVal, maxVal);

                    return (
                      <div key={field.key} className={cardClass}>
                        <div className="flex items-start justify-between gap-2.5">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                              {field.label}
                            </span>
                            {headerBadges}
                          </div>
                          <span className="shrink-0 font-mono text-[13.5px] font-bold text-[var(--text-primary)] tabular-nums">
                            {formatNumericValue(numVal)}
                            <span className="font-normal text-[var(--text-secondary)]">
                              {' '}
                              / {formatNumericValue(maxVal)}
                            </span>
                          </span>
                        </div>

                        <div className="mt-2.5 h-[7px] w-full overflow-hidden rounded-full bg-[var(--bg-sidebar)]">
                          <div
                            className={cn(
                              'h-full rounded-full transition-[width] duration-300 ease-out',
                              isHidden
                                ? 'bg-[var(--director-warn)]'
                                : 'bg-[var(--accent)]',
                            )}
                            style={{ width: `${percent}%` }}
                          />
                        </div>

                        <div className="mt-2 flex items-center justify-between gap-2 font-mono text-[11px] text-[var(--text-secondary)]">
                          <span>
                            范围 {formatNumericValue(minVal)} ~{' '}
                            {formatNumericValue(maxVal)}
                          </span>
                          {field.max_delta_per_turn !== null &&
                            field.max_delta_per_turn !== undefined && (
                              <span>
                                单轮限幅 ±{formatNumericValue(field.max_delta_per_turn)}
                              </span>
                            )}
                        </div>
                        {debugRuleFooter}
                      </div>
                    );
                  }

                  if (field.type === 'number') {
                    const numVal = resolveNumericFieldValue(field, values);
                    const hasRange =
                      (field.min !== null && field.min !== undefined) ||
                      (field.max !== null && field.max !== undefined);

                    return (
                      <div key={field.key} className={cardClass}>
                        <div className="flex items-center justify-between gap-2.5">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                              {field.label}
                            </span>
                            {headerBadges}
                          </div>
                          <span className="shrink-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[15px] font-bold text-[var(--text-primary)] tabular-nums">
                            {formatNumericValue(numVal)}
                          </span>
                        </div>
                        {hasRange && (
                          <div className="mt-2 font-mono text-[11px] text-[var(--text-secondary)]">
                            范围{' '}
                            {field.min !== null && field.min !== undefined
                              ? formatNumericValue(field.min)
                              : '-∞'}{' '}
                            ~{' '}
                            {field.max !== null && field.max !== undefined
                              ? formatNumericValue(field.max)
                              : '+∞'}
                          </div>
                        )}
                        {debugRuleFooter}
                      </div>
                    );
                  }

                  if (field.type === 'tags') {
                    const tags = resolveTagsFieldValue(field, values);
                    return (
                      <div key={field.key} className={cardClass}>
                        <div className="flex items-center justify-between gap-2.5">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                              {field.label}
                            </span>
                            {headerBadges}
                          </div>
                          <span className="shrink-0 font-mono text-[11px] text-[var(--text-secondary)]">
                            {tags.length} 项
                          </span>
                        </div>

                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          {tags.length === 0 ? (
                            <span className="text-xs text-[var(--text-secondary)]/70">
                              暂无条目
                            </span>
                          ) : (
                            tags.map((tag) => (
                              <span
                                key={tag}
                                className="inline-flex max-w-full break-all rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-xs font-medium text-[var(--text-primary)]"
                              >
                                {tag}
                              </span>
                            ))
                          )}
                        </div>
                        {debugRuleFooter}
                      </div>
                    );
                  }

                  // text 类型字段
                  const textVal = formatStateScalar(resolveFieldValue(field, values));
                  return (
                    <div key={field.key} className={cardClass}>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                          {field.label}
                        </span>
                        {headerBadges}
                      </div>
                      <p className="mt-2 whitespace-pre-wrap break-words rounded-xl border border-[var(--border-subtle)]/80 bg-[var(--bg-surface)] px-3 py-2 text-[13px] leading-relaxed text-[var(--text-primary)]">
                        {textVal}
                      </p>
                      {debugRuleFooter}
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      {/* 最近一轮变动记录（对齐移动端结构化卡片排版） */}
      {recentPatches.length > 0 && (
        <section
          aria-label="最近一轮状态变动"
          className="mt-5 border-t border-[var(--border-subtle)] pt-4"
        >
          <div className="mb-2.5 flex items-center justify-between gap-2 px-0.5">
            <h3 className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-secondary)]">
              <History className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>
                最近变动记录
                {current && current.last_turn_index > 0
                  ? `（第 ${current.last_turn_index} 轮）`
                  : ''}
              </span>
            </h3>
            <span className="font-mono text-[11px] text-[var(--text-secondary)]/70">
              {recentPatches.length} 条
            </span>
          </div>

          <div className="space-y-2.5">
            {recentPatches.map((item, idx) => {
              const isPositive = item.tone === 'positive';
              const isNegative = item.tone === 'negative';
              const styles = getPatchToneStyles(item.tone, item.hidden);

              const cleanDelta = item.deltaText.replace(/^→\s*/, '').trim();
              const isLongValue = cleanDelta.length > LONG_DELTA_THRESHOLD;
              const isNumericDelta = /^[+-]\d+(?:\.\d+)?$/.test(cleanDelta);
              const displayDeltaText = isNumericDelta
                ? item.deltaText
                : item.deltaText.replace(/^([+-])([^\s\d])/, '$1 $2');

              const isLongTransition = Boolean(
                item.transitionText && item.transitionText.length > 22,
              );
              const beforeText =
                isLongValue && item.transitionText?.includes(' → ')
                  ? item.transitionText.split(' → ')[0]?.trim() || null
                  : null;

              return (
                <div
                  key={`${item.key}-${idx}`}
                  className={cn(
                    'space-y-1.5 rounded-2xl border px-3 py-2.5',
                    item.hidden
                      ? 'border-dashed border-[var(--director-warn)]/75 bg-[color-mix(in_srgb,var(--director-warn-bg)_30%,var(--bg-card))]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-card)]',
                  )}
                >
                  {/* 第一行：严格左右对齐（左侧语义圆点 + 字段名，右侧紧凑胶囊） */}
                  <div className="flex items-center justify-between gap-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'h-1.5 w-1.5 shrink-0 rounded-full',
                          styles.dot,
                        )}
                      />
                      <span
                        className={cn(
                          'truncate text-[13px] font-semibold',
                          styles.label,
                        )}
                      >
                        {item.label}
                      </span>
                      {item.hidden && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--director-warn-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--director-warn)]">
                          <EyeOff className="h-2.5 w-2.5" />
                          隐藏
                        </span>
                      )}
                    </div>

                    {!isLongValue ? (
                      <span
                        className={cn(
                          'inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11.5px] font-bold leading-snug',
                          isNumericDelta && 'font-mono tabular-nums',
                          styles.pill,
                        )}
                      >
                        {isNumericDelta && isPositive && (
                          <TrendingUp className="h-3 w-3 shrink-0" />
                        )}
                        {isNumericDelta && isNegative && (
                          <TrendingDown className="h-3 w-3 shrink-0" />
                        )}
                        <span className="max-w-[160px] truncate">
                          {displayDeltaText}
                        </span>
                      </span>
                    ) : (
                      <span
                        className={cn(
                          'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10.5px] font-semibold leading-snug',
                          styles.pill,
                        )}
                      >
                        已更新
                      </span>
                    )}
                  </div>

                  {/* 长文本内容区（如心声）：左竖线柔底引用块 */}
                  {isLongValue && (
                    <div
                      className={cn(
                        'ml-3.5 rounded-r-lg border-l-[2.5px] py-1.5 pl-2.5 pr-2 text-[12.5px] leading-relaxed break-words',
                        styles.quoteBorder,
                        styles.quoteBg,
                        item.hidden
                          ? 'text-[var(--director-warn)]'
                          : 'text-[var(--text-primary)]',
                      )}
                    >
                      {cleanDelta}
                    </div>
                  )}

                  {/* 长文本变更前快照 */}
                  {isLongValue && beforeText && (
                    <p className="ml-3.5 line-clamp-2 text-[11px] leading-relaxed text-[var(--text-secondary)]/75">
                      此前：{beforeText}
                    </p>
                  )}

                  {/* 变动原因与流转值：杜绝挤压 */}
                  {(item.reason || (!isLongValue && item.transitionText)) &&
                    (isLongValue || isLongTransition ? (
                      <div className="ml-3.5 space-y-0.5">
                        {item.reason && (
                          <p
                            className={cn(
                              'text-[11.5px] leading-relaxed break-words',
                              styles.reason,
                            )}
                          >
                            {item.reason}
                          </p>
                        )}
                        {!isLongValue && item.transitionText && (
                          <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]/75 break-words">
                            {item.transitionText}
                          </p>
                        )}
                      </div>
                    ) : (
                      <div className="ml-3.5 flex items-center justify-between gap-2.5">
                        <p
                          className={cn(
                            'min-w-0 flex-1 text-[11.5px] leading-relaxed break-words',
                            styles.reason,
                          )}
                        >
                          {item.reason ?? '状态已更新'}
                        </p>
                        {item.transitionText && (
                          <span
                            className={cn(
                              'shrink-0 text-[11px] text-[var(--text-secondary)]/75',
                              isNumericDelta && 'font-mono tabular-nums',
                            )}
                          >
                            {item.transitionText}
                          </span>
                        )}
                      </div>
                    ))}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
