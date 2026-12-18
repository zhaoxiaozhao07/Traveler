import { useMemo } from 'react';
import {
  Activity,
  AlertCircle,
  EyeOff,
  History,
  Info,
  Loader2,
  Pin,
  Settings2,
  ShieldAlert,
} from 'lucide-react';
import type {
  CardRecord,
  CardStateResponse,
  StateField,
  StatePatchRecord,
} from '@/api/types';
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

function getPatchBadgeClass(tone: FormattedPatchInfo['tone'], hidden: boolean): string {
  if (hidden) {
    return 'bg-[var(--director-warn-bg)] text-[var(--director-warn)] border-[color-mix(in_srgb,var(--director-warn)_38%,transparent)]';
  }
  if (tone === 'positive') {
    return 'bg-[var(--success-bg)] text-[var(--success)] border-[color-mix(in_srgb,var(--success)_30%,transparent)]';
  }
  if (tone === 'negative') {
    return 'bg-[var(--danger-bg)] text-[var(--danger)] border-[color-mix(in_srgb,var(--danger)_30%,transparent)]';
  }
  return 'bg-[var(--accent-soft)] text-[var(--accent)] border-[color-mix(in_srgb,var(--accent)_30%,transparent)]';
}

/**
 * 右侧工作区抽屉「状态」只读页签内容组件：
 * - 严格只读（绝不提供任何编辑框或保存按钮）；
 * - 按 schema.groups 分组渲染（无分组或未知分组字段统一归入「其他状态」默认组）；
 * - 原生支持 gauge / number / text / tags 四类字段；
 * - 联动 directorDebugMode，调试视角下以琥珀色边框与「隐藏」徽标区分隐藏字段，
 *   并对 visible_to_main === false 的幕后字段加注「仅导演可见」轻标。
 */
export function StateReadOnlyPanel({
  card,
  stateData,
  isLoading,
  errorMessage,
  onRetry,
}: StateReadOnlyPanelProps) {
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const openCardSettings = useUIStore((s) => s.openCardSettings);

  const schema = stateData?.schema ?? null;
  const current = stateData?.current ?? null;
  const values = current?.values ?? null;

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

  // 字段键名到中文标签的映射，便于渲染最近一轮变动记录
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
      <div className="m-3 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 p-3.5 text-xs text-[var(--danger)]">
        <div className="flex items-center gap-1.5 font-medium">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>状态加载失败</span>
        </div>
        <p className="mt-1 opacity-90">{errorMessage}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-2.5 rounded-lg border border-current/30 bg-[var(--bg-surface)]/80 px-2.5 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-surface)]"
        >
          重试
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
          在工作区存在合法的 State/schema.json 后，这里将自动呈现只读状态面板。
        </p>
      </div>
    );
  }

  const isTrackingEnabled =
    card.state_config?.enabled !== false && stateData.enabled !== false;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3 pb-[calc(1rem+env(safe-area-inset-bottom))]">
      {/* 状态追踪关闭提醒横幅 */}
      {!isTrackingEnabled && (
        <div className="mb-3 flex items-start gap-2 rounded-xl border border-[color-mix(in_srgb,var(--warning)_35%,var(--border-subtle))] bg-[var(--warning-bg)]/55 px-3 py-2.5 text-[11.5px] leading-relaxed text-[var(--warning)]">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <div>
              <span className="font-semibold">状态追踪已关闭：</span>
              当前仅展示已有状态快照，对话期间将暂停自动结算。
            </div>
            <button
              type="button"
              onClick={() => openCardSettings(card.id, 'state')}
              className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-current/30 bg-[var(--bg-surface)]/85 px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-surface)]"
            >
              <Settings2 className="h-3 w-3" />
              前往单卡设置开启
            </button>
          </div>
        </div>
      )}

      {/* 顶部元信息摘要 */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
        <span>
          {current && current.last_turn_index > 0
            ? `最近结算：第 ${current.last_turn_index} 轮`
            : '当前为初始基线状态'}
        </span>
        <span>
          共 {visibleFields.length} 项可见字段 · 只读快照
        </span>
      </div>

      {/* 按分组渲染状态字段卡片 */}
      {groupedBuckets.length === 0 ? (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-4 py-8 text-center text-xs text-[var(--text-secondary)]">
          <EyeOff className="mx-auto mb-2 h-5 w-5 opacity-55" />
          <p>当前视角下暂无可公开展示的状态字段。</p>
          {!directorDebugMode && (
            <p className="mt-1 text-[11px] opacity-80">
              如需排查隐藏指标，请开启顶部「导演视角」。
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {groupedBuckets.map((bucket) => (
            <section key={bucket.id} aria-label={bucket.label} className="space-y-2">
              <div className="flex items-center justify-between px-0.5">
                <h3 className="text-[11px] font-semibold tracking-wide text-[var(--text-secondary)]">
                  {bucket.label}
                </h3>
                <span className="font-mono text-[10px] text-[var(--text-secondary)]/70">
                  {bucket.fields.length}
                </span>
              </div>

              <div className="space-y-2">
                {bucket.fields.map((field) => {
                  const isHidden = Boolean(field.hidden);
                  const isDirectorOnly = field.visible_to_main === false;

                  const cardClass = cn(
                    'rounded-xl border p-3 transition-colors',
                    isHidden
                      ? 'border-[color-mix(in_srgb,var(--director-warn)_45%,var(--border-subtle))] bg-[color-mix(in_srgb,var(--director-warn-bg)_28%,var(--bg-card))]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-card)]',
                  );

                  const headerBadges = (
                    <div className="flex flex-wrap items-center gap-1">
                      {field.pinned && (
                        <span
                          title="已置顶到顶部状态条"
                          className="inline-flex items-center gap-0.5 rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                        >
                          <Pin className="h-2.5 w-2.5" />
                          置顶
                        </span>
                      )}
                      {isHidden && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-[var(--director-warn-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--director-warn)]">
                          <EyeOff className="h-2.5 w-2.5" />
                          隐藏
                        </span>
                      )}
                      {directorDebugMode && isDirectorOnly && (
                        <span
                          title="该字段不注入 MainAgent，仅幕后导演可见"
                          className="inline-flex items-center gap-0.5 rounded border border-[color-mix(in_srgb,var(--director-warn)_38%,transparent)] bg-[var(--bg-surface)]/80 px-1.5 py-0.5 text-[10px] font-medium text-[var(--director-warn)]"
                        >
                          <ShieldAlert className="h-2.5 w-2.5" />
                          仅导演可见
                        </span>
                      )}
                    </div>
                  );

                  const debugRuleFooter =
                    directorDebugMode && field.update_rule ? (
                      <div className="mt-2 border-t border-[var(--border-subtle)]/65 pt-1.5 text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
                        <span className="font-medium text-[var(--director-warn)]">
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
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                              {field.label}
                            </span>
                            {headerBadges}
                          </div>
                          <span className="shrink-0 font-mono text-xs font-semibold text-[var(--text-primary)]">
                            {formatNumericValue(numVal)}
                            <span className="font-normal text-[var(--text-secondary)]">
                              {' '}
                              / {formatNumericValue(maxVal)}
                            </span>
                          </span>
                        </div>

                        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface-subtle)]">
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

                        <div className="mt-1.5 flex items-center justify-between text-[10.5px] text-[var(--text-secondary)]/85">
                          <span className="font-mono">
                            范围 {formatNumericValue(minVal)} ~ {formatNumericValue(maxVal)}
                          </span>
                          {field.max_delta_per_turn !== null &&
                            field.max_delta_per_turn !== undefined && (
                              <span className="font-mono">
                                单轮上限 ±{formatNumericValue(field.max_delta_per_turn)}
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
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                              {field.label}
                            </span>
                            {headerBadges}
                          </div>
                          <span className="shrink-0 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-sm font-semibold text-[var(--text-primary)]">
                            {formatNumericValue(numVal)}
                          </span>
                        </div>
                        {hasRange && (
                          <div className="mt-1.5 text-[10.5px] text-[var(--text-secondary)]/85">
                            <span className="font-mono">
                              范围{' '}
                              {field.min !== null && field.min !== undefined
                                ? formatNumericValue(field.min)
                                : '-∞'}{' '}
                              ~{' '}
                              {field.max !== null && field.max !== undefined
                                ? formatNumericValue(field.max)
                                : '+∞'}
                            </span>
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
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                              {field.label}
                            </span>
                            {headerBadges}
                          </div>
                          <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-secondary)]">
                            {tags.length} 项
                          </span>
                        </div>

                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {tags.length === 0 ? (
                            <span className="text-[11px] italic text-[var(--text-secondary)]/75">
                              暂无条目
                            </span>
                          ) : (
                            tags.map((tag) => (
                              <span
                                key={tag}
                                className="inline-flex max-w-full break-all rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)]"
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
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                          {field.label}
                        </span>
                        {headerBadges}
                      </div>
                      <p className="mt-1.5 whitespace-pre-wrap break-words rounded-lg bg-[var(--bg-surface)]/80 px-2.5 py-2 text-xs leading-relaxed text-[var(--text-primary)]">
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

      {/* 最近一轮变动记录（只读展示） */}
      {recentPatches.length > 0 && (
        <section
          aria-label="最近一轮状态变动"
          className="mt-5 border-t border-[var(--border-subtle)] pt-4"
        >
          <div className="mb-2 flex items-center justify-between gap-2 px-0.5">
            <h3 className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">
              <History className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>
                最近变动记录
                {current && current.last_turn_index > 0
                  ? `（第 ${current.last_turn_index} 轮）`
                  : ''}
              </span>
            </h3>
            <span className="font-mono text-[10px] text-[var(--text-secondary)]/70">
              {recentPatches.length} 条
            </span>
          </div>

          <div className="space-y-1.5">
            {recentPatches.map((item, idx) => (
              <div
                key={`${item.key}-${idx}`}
                className={cn(
                  'rounded-xl border px-3 py-2 text-xs',
                  item.hidden
                    ? 'border-[color-mix(in_srgb,var(--director-warn)_40%,var(--border-subtle))] bg-[color-mix(in_srgb,var(--director-warn-bg)_25%,var(--bg-card))]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-card)]',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium text-[var(--text-primary)]">
                      {item.label}
                    </span>
                    {item.hidden && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[var(--director-warn-bg)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--director-warn)]">
                        <EyeOff className="h-2.5 w-2.5" />
                        隐藏
                      </span>
                    )}
                  </div>
                  <span
                    className={cn(
                      'inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 font-mono text-[10.5px] font-semibold',
                      getPatchBadgeClass(item.tone, item.hidden),
                    )}
                  >
                    {item.deltaText}
                  </span>
                </div>
                {(item.reason || item.transitionText) && (
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-secondary)]">
                    <span className="break-words">
                      {item.reason ?? '数值已更新'}
                    </span>
                    {item.transitionText && (
                      <span className="shrink-0 font-mono text-[10.5px] opacity-85">
                        {item.transitionText}
                      </span>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
