/**
 * 角色卡结构化状态（StateAgent）展示与数值变动格式化工具。
 * 100% 对齐 Traveler-web/src/lib/stateFormat.ts。
 */

import type { StateField, StatePatchRecord } from '@/api/types';

export type PatchTone = 'positive' | 'negative' | 'neutral';

export interface FormattedPatchInfo {
  key: string;
  label: string;
  /** 用于变动角标与摘要行展示的紧凑变动文本（如 "+2"、"-3"、"+热可可"、"→ 图书馆"） */
  deltaText: string;
  /** 变动前后对比描述（用于详情浮层） */
  transitionText: string | null;
  /** 状态结算原因 */
  reason: string | null;
  tone: PatchTone;
  hidden: boolean;
}

/**
 * 格式化数值显示（避免浮点尾数噪点，整数保持紧凑）。
 */
export function formatNumericValue(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  if (Number.isInteger(value)) {
    return String(value);
  }
  return String(Number(value.toFixed(2)));
}

/**
 * 格式化任意状态标量或标签数组为简洁中文文本。
 */
export function formatStateScalar(value: unknown): string {
  if (value === null || value === undefined) {
    return '无';
  }
  if (typeof value === 'number') {
    return formatNumericValue(value);
  }
  if (typeof value === 'boolean') {
    return value ? '是' : '否';
  }
  if (typeof value === 'string') {
    return value.trim() || '无';
  }
  if (Array.isArray(value)) {
    const items = value
      .map((item) => (typeof item === 'string' ? item.trim() : String(item)))
      .filter(Boolean);
    return items.length > 0 ? items.join('、') : '无';
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * 读取某个状态字段的当前有效值（当 current.values 中缺失时回退至 schema.default）。
 */
export function resolveFieldValue(
  field: StateField,
  values?: Record<string, unknown> | null,
): unknown {
  if (values && Object.prototype.hasOwnProperty.call(values, field.key)) {
    const raw = values[field.key];
    if (raw !== undefined && raw !== null) {
      return raw;
    }
  }
  return field.default;
}

/**
 * 将字段当前值解析为有限数字（用于 gauge 与 number 类型）。
 */
export function resolveNumericFieldValue(
  field: StateField,
  values?: Record<string, unknown> | null,
): number {
  const raw = resolveFieldValue(field, values);
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  if (typeof field.default === 'number' && Number.isFinite(field.default)) {
    return field.default;
  }
  return field.min ?? 0;
}

/**
 * 将 tags 字段当前值规范化为去重后的非空字符串数组。
 */
export function resolveTagsFieldValue(
  field: StateField,
  values?: Record<string, unknown> | null,
): string[] {
  const raw = resolveFieldValue(field, values);
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === 'string' ? item.trim() : String(item)))
      .filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [raw.trim()];
  }
  return [];
}

/**
 * 计算 gauge 进度条填充百分比（0 ~ 100）。
 */
export function computeGaugePercent(
  value: number,
  min?: number | null,
  max?: number | null,
): number {
  const low = typeof min === 'number' && Number.isFinite(min) ? min : 0;
  const high = typeof max === 'number' && Number.isFinite(max) ? max : 100;
  if (high <= low) {
    return value >= high ? 100 : 0;
  }
  const ratio = ((value - low) / (high - low)) * 100;
  return Math.max(0, Math.min(100, ratio));
}

/**
 * 格式化单条 StatePatchRecord，统一供 StateBar 角标、AssistantTurn 微标与工作区状态面板复用。
 */
export function formatStatePatch(
  patch: StatePatchRecord,
  fallbackLabel?: string,
): FormattedPatchInfo {
  const label = (patch.label || fallbackLabel || patch.key || '').trim();
  const reason =
    typeof patch.reason === 'string' && patch.reason.trim()
      ? patch.reason.trim()
      : null;
  const hidden = Boolean(patch.hidden);

  // 优先识别有效数值差值（覆盖 delta 及后端换算后的 set 数值变动）
  const numericDelta =
    typeof patch.effective_delta === 'number' &&
    Number.isFinite(patch.effective_delta)
      ? patch.effective_delta
      : patch.op === 'delta' &&
          typeof patch.value === 'number' &&
          Number.isFinite(patch.value)
        ? patch.value
        : typeof patch.before === 'number' &&
            typeof patch.after === 'number' &&
            Number.isFinite(patch.before) &&
            Number.isFinite(patch.after) &&
            patch.after !== patch.before
          ? patch.after - patch.before
          : null;

  let deltaText = '';
  let tone: PatchTone = 'neutral';

  if (patch.op === 'add') {
    const added = formatStateScalar(patch.value);
    deltaText = `+${added}`;
    tone = 'positive';
  } else if (patch.op === 'remove') {
    const removed = formatStateScalar(patch.value);
    deltaText = `-${removed}`;
    tone = 'negative';
  } else if (numericDelta !== null && numericDelta !== 0) {
    const sign = numericDelta > 0 ? '+' : '-';
    deltaText = `${sign}${formatNumericValue(Math.abs(numericDelta))}`;
    tone = numericDelta > 0 ? 'positive' : 'negative';
  } else if (patch.op === 'set') {
    const target = formatStateScalar(
      patch.after !== undefined ? patch.after : patch.value,
    );
    deltaText = `→ ${target}`;
    tone = 'neutral';
  } else {
    const fallback = formatStateScalar(
      patch.after !== undefined ? patch.after : patch.value,
    );
    deltaText = fallback;
    tone = 'neutral';
  }

  let transitionText: string | null = null;
  if (patch.before !== undefined && patch.after !== undefined) {
    const beforeStr = formatStateScalar(patch.before);
    const afterStr = formatStateScalar(patch.after);
    if (beforeStr !== afterStr) {
      transitionText = `${beforeStr} → ${afterStr}`;
    }
  }

  return {
    key: patch.key,
    label,
    deltaText,
    transitionText,
    reason,
    tone,
    hidden,
  };
}
