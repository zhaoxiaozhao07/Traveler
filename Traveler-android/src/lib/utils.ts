/**
 * Traveler 移动端通用工具函数集。
 * 完整对齐 Traveler-web/src/lib/utils.ts，并补充 React Native / Hermes 环境所需的 UUID 与 URL 处理工具。
 */

/**
 * 将 Unix 时间戳（兼容秒或毫秒）规范化为毫秒数。
 */
export function normalizeEpochMs(ts: number): number {
  return ts > 1_000_000_000_000 ? ts : ts * 1000;
}

/**
 * 格式化时间戳为简洁可读的中文展示格式。
 * @param ts Unix 时间戳（秒或毫秒）
 * @param mode 展示模式：'time' | 'datetime' | 'date' | 'relative'
 */
export function formatTimestamp(
  ts: number | null | undefined,
  mode: 'time' | 'datetime' | 'date' | 'relative' = 'datetime',
): string {
  if (!ts || ts <= 0) {
    return '-';
  }

  const ms = normalizeEpochMs(ts);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return '-';
  }

  const pad = (n: number) => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());

  if (mode === 'time') {
    return `${hh}:${mm}`;
  }

  if (mode === 'date') {
    return `${y}-${m}-${d}`;
  }

  if (mode === 'relative') {
    const diffSec = Math.floor((Date.now() - ms) / 1000);
    if (diffSec < 60 && diffSec >= 0) {
      return '刚刚';
    }
    if (diffSec >= 60 && diffSec < 3600) {
      return `${Math.floor(diffSec / 60)} 分钟前`;
    }
    if (diffSec >= 3600 && diffSec < 86400) {
      return `${Math.floor(diffSec / 3600)} 小时前`;
    }
    const now = new Date();
    const isSameYear = now.getFullYear() === y;
    return isSameYear ? `${m}-${d} ${hh}:${mm}` : `${y}-${m}-${d} ${hh}:${mm}`;
  }

  const now = new Date();
  const isToday =
    now.getFullYear() === y &&
    now.getMonth() === date.getMonth() &&
    now.getDate() === date.getDate();

  if (isToday) {
    return `${hh}:${mm}`;
  }
  if (now.getFullYear() === y) {
    return `${m}-${d} ${hh}:${mm}`;
  }
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

/**
 * 格式化相对时间（如“刚刚”、“5 分钟前”）。
 */
export function formatRelativeTime(ts: number | null | undefined): string {
  return formatTimestamp(ts, 'relative');
}

/**
 * 格式化小时与分钟时间（HH:MM）。
 */
export function formatTime(ts: number | null | undefined): string {
  return formatTimestamp(ts, 'time');
}

/**
 * 格式化未来任务执行时间的倒计时文本。
 * @param targetEpochSec 目标执行 Unix 秒时间戳
 * @param nowEpochSec 当前 Unix 秒时间戳（默认取系统当前时间）
 */
export function formatCountdown(
  targetEpochSec: number | null | undefined,
  nowEpochSec: number = Math.floor(Date.now() / 1000),
): string {
  if (!targetEpochSec || targetEpochSec <= 0) {
    return '未排期';
  }
  const diff = targetEpochSec - nowEpochSec;
  if (diff <= 0) {
    return '即将执行';
  }
  if (diff < 60) {
    return `${diff} 秒后`;
  }
  const totalMinutes = Math.ceil(diff / 60);
  if (totalMinutes < 60) {
    return `${totalMinutes} 分钟后`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours < 24) {
    return mins > 0 ? `${hours} 小时 ${mins} 分后` : `${hours} 小时后`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时后` : `${days} 天后`;
}

/**
 * 将毫秒耗时格式化为适合思考块展示的文本。
 */
export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || ms < 0) {
    return '0 秒';
  }
  if (ms < 1000) {
    return `${Math.max(100, Math.round(ms))} 毫秒`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)} 秒`;
  }
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  return remSec > 0 ? `${mins} 分 ${remSec} 秒` : `${mins} 分钟`;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * 校验字符串是否为合法的 HH:MM（24 小时制）时间格式。
 */
export function isValidHHMM(value: string): boolean {
  return HHMM_RE.test(value.trim());
}

/**
 * 将每日定时 Cron 表达式（如 "0 2 * * *"）转换为 HH:MM 时间字符串（如 "02:00"）。
 * 若格式非标准每日 Cron，则返回 fallback。
 */
export function cronToTime(
  cronExpr: string | null | undefined,
  fallback = '02:00',
): string {
  if (!cronExpr) {
    return fallback;
  }
  const parts = cronExpr.trim().split(/\s+/);
  if (parts.length < 2) {
    return fallback;
  }
  const minute = Number.parseInt(parts[0], 10);
  const hour = Number.parseInt(parts[1], 10);
  if (
    Number.isNaN(minute) ||
    Number.isNaN(hour) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return fallback;
  }
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * 将 HH:MM 时间字符串（如 "02:30"）转换为标准每日 Cron 表达式（如 "30 2 * * *"）。
 */
export function timeToCron(hhmm: string, fallback = '0 2 * * *'): string {
  const trimmed = hhmm.trim();
  const match = HHMM_RE.exec(trimmed);
  if (!match) {
    return fallback;
  }
  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  return `${minute} ${hour} * * *`;
}

/**
 * 将 Token 数量格式化为紧凑可读格式（如 1.2K、128K、1.5M）。
 */
export function formatTokenCount(count: number | null | undefined): string {
  if (count === null || count === undefined || Number.isNaN(count)) {
    return '0';
  }
  const abs = Math.abs(count);
  if (abs >= 1_000_000) {
    const val = count / 1_000_000;
    return `${val >= 10 ? val.toFixed(1) : val.toFixed(2)}M`;
  }
  if (abs >= 1_000) {
    const val = count / 1_000;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1)}K`;
  }
  return String(Math.round(count));
}

/** formatTokenCount 的简洁别名 */
export const formatTokens = formatTokenCount;

/**
 * 紧凑格式化 Token 长度（使用 M / K 度量并自动去除多余尾随零，例如 1M、1.5M、128K、12.4K、684）。
 */
export function formatCompactTokens(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) {
    return '0';
  }
  const abs = Math.abs(count);
  if (abs >= 1_000_000) {
    const val = count / 1_000_000;
    const formatted = (abs >= 10_000_000 ? val.toFixed(1) : val.toFixed(2)).replace(
      /\.?0+$/,
      '',
    );
    return `${formatted}M`;
  }
  if (abs >= 1_000) {
    const val = count / 1_000;
    const formatted =
      abs >= 100_000
        ? String(Math.round(val))
        : val.toFixed(1).replace(/\.0$/, '');
    return `${formatted}K`;
  }
  return String(Math.round(count));
}

export interface TurnUsageMetricsLike {
  input?: number;
  output?: number;
  text_output?: number;
  cache_read?: number;
  cache_write?: number;
  reasoning?: number;
  duration_ms?: number;
  tps?: number;
  context_tokens?: number;
  context_window?: number;
  main?: {
    input?: number;
    output?: number;
    text_output?: number;
    cache_read?: number;
    cache_write?: number;
    reasoning?: number;
    duration_ms?: number;
    tps?: number;
    context_tokens?: number;
    context_window?: number;
  };
}

/**
 * 构造聊天回复底部的用量与速率摘要文本（不显示模型名）：
 * 正文 Token 消耗 · 生成速度 · 目前上下文长/总长度（M/K） · 缓存率。
 */
export function formatTurnFooterMetrics(
  usage: TurnUsageMetricsLike | null | undefined,
  fallbackContextWindow?: number | null,
): string | null {
  const detail = usage?.main ?? usage;
  if (!detail) {
    return null;
  }

  const input = Math.max(0, Number(detail.input ?? 0) || 0);
  const cacheRead = Math.max(0, Number(detail.cache_read ?? 0) || 0);
  const cacheWrite = Math.max(0, Number(detail.cache_write ?? 0) || 0);
  const output = Math.max(0, Number(detail.output ?? 0) || 0);
  const reasoning = Math.max(0, Number(detail.reasoning ?? 0) || 0);
  const totalPrompt = input + cacheRead + cacheWrite;
  const hasExplicitTextOut =
    typeof detail.text_output === 'number' && Number.isFinite(detail.text_output);

  if (totalPrompt <= 0 && output <= 0 && (!hasExplicitTextOut || (detail.text_output ?? 0) <= 0)) {
    return null;
  }

  const textTokens = hasExplicitTextOut
    ? Math.max(0, Math.round(detail.text_output as number))
    : reasoning > 0 && output > reasoning
      ? output - reasoning
      : output;

  const explicitTps =
    typeof detail.tps === 'number' && Number.isFinite(detail.tps) && detail.tps > 0
      ? detail.tps
      : null;
  const derivedTps =
    explicitTps === null &&
    typeof detail.duration_ms === 'number' &&
    detail.duration_ms >= 50 &&
    output > 0
      ? Number((output / (detail.duration_ms / 1000)).toFixed(1))
      : null;
  const effectiveTps = explicitTps ?? derivedTps;

  const ctxTokens =
    typeof detail.context_tokens === 'number' && detail.context_tokens > 0
      ? detail.context_tokens
      : totalPrompt + output;
  const ctxWindow =
    typeof detail.context_window === 'number' && detail.context_window > 0
      ? detail.context_window
      : fallbackContextWindow && fallbackContextWindow > 0
        ? fallbackContextWindow
        : null;

  const cacheRate =
    totalPrompt > 0 ? Math.min(100, Math.round((cacheRead / totalPrompt) * 100)) : 0;

  const segments: string[] = [`正文 ${formatCompactTokens(textTokens)}`];
  if (effectiveTps !== null && effectiveTps > 0) {
    segments.push(`${effectiveTps.toFixed(1)} tok/s`);
  }
  if (ctxTokens > 0) {
    segments.push(
      ctxWindow
        ? `上下文 ${formatCompactTokens(ctxTokens)}/${formatCompactTokens(ctxWindow)}`
        : `上下文 ${formatCompactTokens(ctxTokens)}`,
    );
  }
  segments.push(`缓存 ${cacheRate}%`);
  return segments.join(' · ');
}

/**
 * 使用千分位格式化普通整数或小数。
 */
export function formatNumber(num: number | null | undefined): string {
  if (num === null || num === undefined || Number.isNaN(num)) {
    return '0';
  }
  try {
    return new Intl.NumberFormat('zh-CN').format(num);
  } catch {
    return String(num);
  }
}

/**
 * 格式化文件字节大小。
 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 格式化费用（美元）。
 */
export function formatCostUsd(cost: number | null | undefined): string {
  if (!cost || cost <= 0) {
    return '$0.00';
  }
  if (cost < 0.0001) {
    return '<$0.0001';
  }
  if (cost < 0.01) {
    return `$${cost.toFixed(4)}`;
  }
  return `$${cost.toFixed(3)}`;
}

/**
 * 提取角色卡名称的首字符作为头像兜底文本。
 */
export function getInitials(name: string | null | undefined): string {
  const cleaned = (name || '').trim();
  if (!cleaned) {
    return 'T';
  }
  return cleaned.slice(0, 1).toUpperCase();
}

/**
 * 安全序列化 JSON 供工具入参或调试详情展示。
 */
export function safeJsonStringify(value: unknown, space = 2): string {
  try {
    return JSON.stringify(value, null, space);
  } catch {
    return String(value);
  }
}

/**
 * 构造安全的角色卡文件路径编码段（保留斜杠路径结构，对每一段执行 URI 编码）。
 */
export function encodePathSegments(relPath: string): string {
  return relPath
    .replace(/^\/+/, '')
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * 生成 RFC 4122 v4 随机 UUID，兼容 Hermes（已加载 react-native-get-random-values）与 Node 环境。
 */
export function generateUuid(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  // 设置版本号 (4) 与变体位 (RFC 4122)
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    hex.push(bytes[i].toString(16).padStart(2, '0'));
  }
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

/**
 * 截断过长文本并追加省略号。
 */
export function truncateText(text: string, maxLength: number): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxLength - 1))}…`;
}

/**
 * 规范化基础服务地址（去除空白和末尾斜杠）。
 */
export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}
