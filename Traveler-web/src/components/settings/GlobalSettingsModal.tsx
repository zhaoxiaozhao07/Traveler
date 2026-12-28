import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import * as Switch from '@radix-ui/react-switch';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
  AlertTriangle,
  Archive,
  BarChart3,
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  CloudDownload,
  Cpu,
  Edit3,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Layers,
  Loader2,
  LogOut,
  Monitor,
  Moon,
  Palette,
  Pin,
  Plus,
  RefreshCw,
  Save,
  Search,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { ApiError, verifyAuthToken } from '@/api/client';
import {
  batchCreateModels,
  createModel,
  createProvider,
  deleteModel,
  deleteProvider,
  fetchProviderModels,
  getRuntimeSettings,
  listModels,
  listProviders,
  patchModel,
  patchProvider,
  patchRuntimeSettings,
  probeProviderModelJson,
  probeRegisteredModelJson,
  queryKeys,
} from '@/api/endpoints';
import {
  GLOBAL_SCOPE_ID,
  type ApiType,
  type CacheRetention,
  type FetchProviderModelsResponse,
  type JsonOutputMode,
  type ModelCreateRequest,
  type ModelPatchRequest,
  type ModelRecord,
  type ProbeJsonResponse,
  type ProviderCreateRequest,
  type ProviderPatchRequest,
  type ProviderSafeRecord,
  type RemoteModelCandidate,
  type ThinkingLevel,
  type WsConnectionStatus,
} from '@/api/types';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { AgentPinnedPromptsTab } from '@/components/settings/AgentPinnedPromptsTab';
import { BackupMigrationTab } from '@/components/settings/BackupMigrationTab';
import { ModelSlotSelector } from '@/components/settings/ModelSlotSelector';
import { RelayPairingCard } from '@/components/settings/RelayPairingCard';
import { StylePresetsTab } from '@/components/settings/StylePresetsTab';
import { UsageStatsTab } from '@/components/settings/UsageStatsTab';
import {
  cn,
  cronToTime,
  formatTokenCount,
  safeJsonStringify,
  timeToCron,
} from '@/lib/utils';
import { useAuthStore } from '@/stores/useAuthStore';
import { useStreamStore } from '@/stores/useStreamStore';
import {
  useUIStore,
  type GlobalSettingsTab,
  type ThemeMode,
} from '@/stores/useUIStore';

// =============================================================================
// 常量与元数据
// =============================================================================

const NAV_TABS: ReadonlyArray<{
  id: GlobalSettingsTab;
  label: string;
  shortLabel: string;
  description: string;
  icon: typeof Server;
}> = [
  {
    id: 'providers',
    label: '供应商与模型',
    shortLabel: '供应商',
    description: '配置多协议 LLM 供应商并注册模型能力',
    icon: Server,
  },
  {
    id: 'slots',
    label: '默认模型槽位',
    shortLabel: '默认槽位',
    description: '管理全局 7 个角色分工的默认模型',
    icon: Cpu,
  },
  {
    id: 'presets',
    label: '文风预设',
    shortLabel: '文风预设',
    description: '导入酒馆预设并管理模块化单选与文风开关',
    icon: BookOpen,
  },
  {
    id: 'prompts',
    label: '置顶提示词',
    shortLabel: '置顶提示词',
    description: '为各 Agent 配置永久置顶的系统提示词',
    icon: Pin,
  },
  {
    id: 'runtime',
    label: '运行策略',
    shortLabel: '运行策略',
    description: '做梦排期、压缩水位与请求超时阈值',
    icon: SlidersHorizontal,
  },
  {
    id: 'usage',
    label: '用量统计',
    shortLabel: '用量统计',
    description: 'Token 消耗、缓存命中率与费用汇总',
    icon: BarChart3,
  },
  {
    id: 'backup',
    label: '数据与备份',
    shortLabel: '备份迁移',
    description: '全量导出/导入（含模型配置）与单卡迁移',
    icon: Archive,
  },
  {
    id: 'appearance',
    label: '外观与连接',
    shortLabel: '外观连接',
    description: '主题模式、远程中转与移动端扫码配对',
    icon: Palette,
  },
];

const API_TYPE_META: Record<
  ApiType,
  { label: string; defaultUrl: string; desc: string }
> = {
  'openai-completions': {
    label: 'OpenAI Chat Completions',
    defaultUrl: 'https://api.openai.com/v1',
    desc: '兼容 OpenAI / DeepSeek / OpenRouter / 本地 vLLM 等标准接口',
  },
  'openai-responses': {
    label: 'OpenAI Responses API',
    defaultUrl: 'https://api.openai.com/v1',
    desc: '支持 OpenAI 新版 Responses 协议与推理签名透传',
  },
  'anthropic-messages': {
    label: 'Anthropic Messages API',
    defaultUrl: 'https://api.anthropic.com',
    desc: '适用于 Claude 系列模型，原生支持 Prompt 缓存与扩展思考',
  },
  'google-genai': {
    label: 'Google Gemini API',
    defaultUrl: 'https://generativelanguage.googleapis.com/v1beta',
    desc: '适用于 Gemini 系列原生接口，支持大上下文与多模态理解',
  },
};

const CACHE_RETENTION_OPTIONS: ReadonlyArray<{
  value: CacheRetention;
  label: string;
}> = [
  { value: 'auto', label: '自动协商（auto）' },
  { value: 'none', label: '禁用缓存（none）' },
  { value: 'short', label: '短时缓存（short · 约 5 分钟）' },
  { value: 'long', label: '长时缓存（long · 约 1 小时）' },
];

const MODEL_THINKING_OPTIONS: ReadonlyArray<{
  value: ThinkingLevel;
  label: string;
}> = [
  { value: 'off', label: '关闭（off）' },
  { value: 'minimal', label: '极简（minimal）' },
  { value: 'low', label: '低（low）' },
  { value: 'medium', label: '中（medium）' },
  { value: 'high', label: '高（high）' },
  { value: 'xhigh', label: '极高（xhigh）' },
  { value: 'max', label: '最大（max）' },
];

const CONTEXT_PRESETS = [32768, 65536, 128000, 200000, 1000000] as const;

const DAILY_CRON_RE = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;

function isStandardDailyCron(expr: string): boolean {
  const m = DAILY_CRON_RE.exec(expr.trim());
  if (!m) {
    return false;
  }
  const min = Number.parseInt(m[1], 10);
  const hour = Number.parseInt(m[2], 10);
  return min >= 0 && min <= 59 && hour >= 0 && hour <= 23;
}

function isBasicFivePartCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  return parts.length === 5 && parts.every((part) => part.length > 0);
}

/**
 * 校验单个 5 段 Cron 字段是否符合标准语法（支持 *、范围 a-b、步长 /n、逗号列表与上下界约束）。
 */
function isValidCronField(field: string, min: number, max: number): boolean {
  if (!field) {
    return false;
  }
  const items = field.split(',');
  for (const rawItem of items) {
    if (!rawItem) {
      return false;
    }
    const stepParts = rawItem.split('/');
    if (stepParts.length > 2) {
      return false;
    }
    const [base, stepStr] = stepParts;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        return false;
      }
      const step = Number.parseInt(stepStr, 10);
      if (step < 1 || step > max) {
        return false;
      }
    }
    if (base === '*') {
      continue;
    }
    if (base.includes('-')) {
      const rangeParts = base.split('-');
      if (rangeParts.length !== 2) {
        return false;
      }
      if (!/^\d+$/.test(rangeParts[0]) || !/^\d+$/.test(rangeParts[1])) {
        return false;
      }
      const start = Number.parseInt(rangeParts[0], 10);
      const end = Number.parseInt(rangeParts[1], 10);
      if (start < min || end > max || start > end) {
        return false;
      }
      continue;
    }
    if (!/^\d+$/.test(base)) {
      return false;
    }
    const val = Number.parseInt(base, 10);
    if (val < min || val > max) {
      return false;
    }
  }
  return true;
}

/**
 * 严格校验标准 5 段 Cron 表达式（分 时 日 月 周）。
 */
function isStrictFivePartCron(expr: string): boolean {
  if (!isBasicFivePartCron(expr)) {
    return false;
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = expr.trim().split(/\s+/);
  return (
    isValidCronField(minute, 0, 59) &&
    isValidCronField(hour, 0, 23) &&
    isValidCronField(dayOfMonth, 1, 31) &&
    isValidCronField(month, 1, 12) &&
    isValidCronField(dayOfWeek, 0, 7)
  );
}

function parseJsonObjectString(
  raw: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: {} };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '必须为合法的 JSON 对象（例如 {"key": "value"}）' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      error: `JSON 语法错误：${err instanceof Error ? err.message : '请检查格式'}`,
    };
  }
}

/**
 * 校验并解析自定义请求头 JSON，要求每个键值必须为 string 或 null，阻断非字符串值提交至后端。
 */
function parseExtraHeadersObjectString(
  raw: string,
):
  | { ok: true; value: Record<string, string | null> }
  | { ok: false; error: string } {
  const base = parseJsonObjectString(raw);
  if (!base.ok) {
    return base;
  }
  const result: Record<string, string | null> = {};
  for (const [key, val] of Object.entries(base.value)) {
    if (val !== null && typeof val !== 'string') {
      const actualType = Array.isArray(val) ? 'array' : typeof val;
      return {
        ok: false,
        error: `请求头 "${key}" 的值必须为字符串或 null（当前类型为 ${actualType}）`,
      };
    }
    result[key] = val;
  }
  return { ok: true, value: result };
}

/**
 * 冲突槽位信息结构（用于解析删除供应商/模型触发 409 Conflict 时的后端 detail）。
 */
interface ConflictingSlotItem {
  scope_id: string;
  slot_name: string;
  model_id?: string;
}

interface DeleteConflictDetail {
  message: string;
  slots: ConflictingSlotItem[];
}

const SLOT_NAME_LABELS: Record<string, string> = {
  main: '主对话（main）',
  back: '幕后导演（back）',
  memory: '记忆与做梦（memory）',
  compact: '上下文压缩（compact）',
  heartbeat: '主动消息（heartbeat）',
  state: '状态结算（state）',
  player: '玩家代笔（player）',
  architect: '角色卡构建师（architect）',
};

/**
 * 从 409 Conflict 响应的 ApiError 中提取冲突槽位清单与提示文案，兼容多种后端 detail 形态。
 */
function extractDeleteConflict(err: unknown): DeleteConflictDetail | null {
  if (!(err instanceof ApiError) || err.status !== 409) {
    return null;
  }
  const slots: ConflictingSlotItem[] = [];
  let message = err.message || '该资源正被模型槽位引用，无法直接删除';

  const detail = err.detail;
  if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    const obj = detail as Record<string, unknown>;
    if (typeof obj.message === 'string' && obj.message.trim()) {
      message = obj.message.trim();
    }
    const rawList =
      (Array.isArray(obj.conflicting_slots) ? obj.conflicting_slots : null) ??
      (Array.isArray(obj.slots) ? obj.slots : null) ??
      (Array.isArray(obj.references) ? obj.references : null);
    if (rawList) {
      for (const item of rawList) {
        if (typeof item === 'string' && item.trim()) {
          const [scopePart, slotPart] = item.split(':');
          slots.push({
            scope_id: scopePart?.trim() || GLOBAL_SCOPE_ID,
            slot_name: slotPart?.trim() || item.trim(),
          });
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          const scopeId =
            typeof rec.scope_id === 'string' && rec.scope_id.trim()
              ? rec.scope_id.trim()
              : GLOBAL_SCOPE_ID;
          const slotName =
            typeof rec.slot_name === 'string' && rec.slot_name.trim()
              ? rec.slot_name.trim()
              : 'unknown';
          const modelId =
            typeof rec.model_id === 'string' && rec.model_id.trim()
              ? rec.model_id.trim()
              : undefined;
          slots.push({ scope_id: scopeId, slot_name: slotName, model_id: modelId });
        }
      }
    }
  }

  return { message, slots };
}

function formatConflictScopeLabel(scopeId: string): string {
  return scopeId === GLOBAL_SCOPE_ID ? '全局默认槽位' : `角色卡 ${scopeId}`;
}

function formatConflictSlotLabel(slotName: string): string {
  return SLOT_NAME_LABELS[slotName] ?? slotName;
}

// =============================================================================
// OpenAI / 协议 compat_json 可视化矩阵元数据
// =============================================================================

type TriStateBoolValue = 'unset' | 'true' | 'false';

interface CompatBoolOptionMeta {
  key: string;
  label: string;
  description: string;
  group: 'core' | 'ext';
}

interface CompatSelectOptionMeta {
  key: string;
  label: string;
  description: string;
  group: 'core' | 'ext';
  options: ReadonlyArray<{ value: string; label: string }>;
}

const OPENAI_COMPAT_BOOL_FIELDS: ReadonlyArray<CompatBoolOptionMeta> = [
  {
    key: 'supports_developer_role',
    label: 'supports_developer_role',
    description: '支持 developer 角色（关闭则自动降级为 system）',
    group: 'core',
  },
  {
    key: 'supports_reasoning_effort',
    label: 'supports_reasoning_effort',
    description: '支持 reasoning_effort 参数调节思考强度',
    group: 'core',
  },
  {
    key: 'supports_stream_usage',
    label: 'supports_stream_usage',
    description: '流式响应支持 stream_options.include_usage 统计',
    group: 'core',
  },
  {
    key: 'supports_store',
    label: 'supports_store',
    description: '支持传递 store 参数（部分兼容中转不识别该字段）',
    group: 'ext',
  },
  {
    key: 'requires_tool_result_name',
    label: 'requires_tool_result_name',
    description: 'tool 角色消息要求显式附带 name 字段',
    group: 'ext',
  },
];

const OPENAI_COMPAT_SELECT_FIELDS: ReadonlyArray<CompatSelectOptionMeta> = [
  {
    key: 'max_tokens_field',
    label: 'max_tokens_field',
    description: '输出上限字段名（新模型多用 max_completion_tokens）',
    group: 'core',
    options: [
      { value: '', label: '未设置 / 自动探测' },
      { value: 'max_completion_tokens', label: 'max_completion_tokens' },
      { value: 'max_tokens', label: 'max_tokens' },
    ],
  },
  {
    key: 'tool_call_id_format',
    label: 'tool_call_id_format',
    description: '工具调用 ID 规范化格式',
    group: 'core',
    options: [
      { value: '', label: '未设置 / 默认（default）' },
      { value: 'default', label: 'default（原样透传）' },
      { value: 'openai_40', label: 'openai_40（最多 40 字符）' },
      { value: 'alnum_64', label: 'alnum_64（字母数字最多 64 字符）' },
    ],
  },
  {
    key: 'thinking_format',
    label: 'thinking_format',
    description: '思考参数编码协议（适配 DeepSeek / ZAI / Qwen / OpenRouter 等）',
    group: 'ext',
    options: [
      { value: '', label: '未设置 / 自动探测' },
      { value: 'openai', label: 'openai' },
      { value: 'openrouter', label: 'openrouter' },
      { value: 'deepseek', label: 'deepseek' },
      { value: 'zai', label: 'zai' },
      { value: 'qwen', label: 'qwen' },
      { value: 'qwen-chat-template', label: 'qwen-chat-template' },
      { value: 'together', label: 'together' },
      { value: 'chat-template', label: 'chat-template' },
      { value: 'string-thinking', label: 'string-thinking' },
    ],
  },
];

const REASONING_CONTENT_FIELD_PRESETS: ReadonlyArray<{
  value: string;
  label: string;
}> = [
  { value: '', label: '未设置 / 自动识别' },
  { value: 'reasoning_content', label: 'reasoning_content（DeepSeek / 主流）' },
  { value: 'reasoning', label: 'reasoning（OpenRouter 等）' },
  { value: 'reasoning_text', label: 'reasoning_text' },
];

const OPENAI_RESPONSES_COMPAT_BOOL_FIELDS: ReadonlyArray<CompatBoolOptionMeta> = [
  {
    key: 'supports_developer_role',
    label: 'supports_developer_role',
    description: '支持 developer 角色指令',
    group: 'core',
  },
  {
    key: 'supports_store',
    label: 'supports_store',
    description: '支持 Responses API store 字段',
    group: 'core',
  },
  {
    key: 'supports_long_cache_retention',
    label: 'supports_long_cache_retention',
    description: '支持长时 Prompt 缓存保留策略',
    group: 'ext',
  },
];

const ANTHROPIC_COMPAT_BOOL_FIELDS: ReadonlyArray<CompatBoolOptionMeta> = [
  {
    key: 'supports_cache_control_on_tools',
    label: 'supports_cache_control_on_tools',
    description: '支持在工具定义上附带 cache_control 断点',
    group: 'core',
  },
  {
    key: 'supports_long_cache_retention',
    label: 'supports_long_cache_retention',
    description: '支持 1 小时扩展缓存周期',
    group: 'core',
  },
  {
    key: 'interleaved_thinking',
    label: 'interleaved_thinking',
    description: '允许工具调用与思考交错输出',
    group: 'core',
  },
  {
    key: 'supports_native_json_schema',
    label: 'supports_native_json_schema',
    description: '支持原生 JSON Schema 结构化输出',
    group: 'ext',
  },
];

const GOOGLE_COMPAT_BOOL_FIELDS: ReadonlyArray<CompatBoolOptionMeta> = [
  {
    key: 'supports_thinking_level',
    label: 'supports_thinking_level',
    description: '支持思考档位参数（thinking_level）',
    group: 'core',
  },
  {
    key: 'supports_strict_mode',
    label: 'supports_strict_mode',
    description: '支持严格结构化 Schema 模式',
    group: 'core',
  },
  {
    key: 'requires_tool_call_id',
    label: 'requires_tool_call_id',
    description: '函数响应要求显式携带工具调用 ID',
    group: 'ext',
  },
];

function readTriStateBool(
  obj: Record<string, unknown>,
  key: string,
): TriStateBoolValue {
  const val = obj[key];
  if (val === true) {
    return 'true';
  }
  if (val === false) {
    return 'false';
  }
  return 'unset';
}

function TriStateBoolControl({
  value,
  onChange,
  disabled,
  ariaLabel,
}: {
  value: TriStateBoolValue;
  onChange: (next: TriStateBoolValue) => void;
  disabled?: boolean;
  ariaLabel: string;
}) {
  const options: ReadonlyArray<{ val: TriStateBoolValue; label: string }> = [
    { val: 'unset', label: '未设置' },
    { val: 'true', label: '启用' },
    { val: 'false', label: '关闭' },
  ];
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="inline-flex shrink-0 overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-0.5 text-[11px]"
    >
      {options.map((opt) => {
        const active = value === opt.val;
        return (
          <button
            key={opt.val}
            type="button"
            disabled={disabled}
            onClick={() => onChange(opt.val)}
            className={cn(
              'rounded-md px-2 py-0.5 font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50',
              active
                ? opt.val === 'true'
                  ? 'bg-[var(--accent)] text-white dark:text-[#131314]'
                  : opt.val === 'false'
                    ? 'bg-[var(--danger-bg)] text-[var(--danger)]'
                    : 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

// =============================================================================
// 通用 Switch 封装
// =============================================================================

function ToggleSwitch({
  checked,
  onCheckedChange,
  disabled,
  id,
  ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  ariaLabel?: string;
}) {
  return (
    <Switch.Root
      id={id}
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={ariaLabel}
      className={cn(
        'relative inline-flex h-5.5 w-10 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'bg-[var(--accent)]' : 'bg-[var(--border-subtle)]',
      )}
    >
      <Switch.Thumb
        className={cn(
          'pointer-events-none block h-4 w-4 rounded-full bg-white shadow transition-transform',
          checked ? 'translate-x-5' : 'translate-x-0.5',
        )}
      />
    </Switch.Root>
  );
}

// =============================================================================
// 供应商表单（React Hook Form + Zod）
// =============================================================================

function createProviderFormSchema(isEdit: boolean) {
  return z.object({
    id: z
      .string()
      .trim()
      .min(1, '请输入供应商标识 ID')
      .max(64, '供应商 ID 不能超过 64 个字符')
      .regex(/^[a-zA-Z0-9._-]+$/, '仅支持字母、数字、点号、下划线与连字符'),
    display_name: z.string().trim().min(1, '请输入显示名称'),
    api_type: z.enum([
      'openai-completions',
      'openai-responses',
      'anthropic-messages',
      'google-genai',
    ]),
    base_url: z
      .string()
      .trim()
      .min(1, '请输入接口 Base URL')
      .refine(
        (val) => /^https?:\/\/.+/i.test(val),
        'Base URL 必须以 http:// 或 https:// 开头',
      ),
    api_key: z
      .string()
      .trim()
      .refine(
        (val) => isEdit || val.length > 0,
        '新增供应商时必须填写 API Key（支持明文或 env:VAR_NAME）',
      ),
    enabled: z.boolean(),
    extra_headers_text: z.string().superRefine((val, ctx) => {
      const parsed = parseExtraHeadersObjectString(val);
      if (!parsed.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: parsed.error,
        });
      }
    }),
    compat_json_text: z.string().superRefine((val, ctx) => {
      const parsed = parseJsonObjectString(val);
      if (!parsed.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: parsed.error,
        });
      }
    }),
  });
}

type ProviderFormValues = z.infer<ReturnType<typeof createProviderFormSchema>>;

function ProviderEditorCard({
  editingProvider,
  onClose,
  onSuccess,
}: {
  editingProvider: ProviderSafeRecord | null;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const isEdit = Boolean(editingProvider);
  const [showAdvanced, setShowAdvanced] = useState(
    Boolean(
      editingProvider &&
        (Object.keys(editingProvider.extra_headers ?? {}).length > 0 ||
          Object.keys(editingProvider.compat_json ?? {}).length > 0),
    ),
  );
  const [showKeyText, setShowKeyText] = useState(false);

  const schema = useMemo(() => createProviderFormSchema(isEdit), [isEdit]);

  const {
    register,
    control,
    handleSubmit,
    setValue,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<ProviderFormValues>({
    resolver: zodResolver(schema),
    defaultValues: editingProvider
      ? {
          id: editingProvider.id,
          display_name: editingProvider.display_name,
          api_type: editingProvider.api_type,
          base_url: editingProvider.base_url,
          api_key: '',
          enabled: editingProvider.enabled,
          extra_headers_text:
            Object.keys(editingProvider.extra_headers ?? {}).length > 0
              ? safeJsonStringify(editingProvider.extra_headers, 2)
              : '{}',
          compat_json_text:
            Object.keys(editingProvider.compat_json ?? {}).length > 0
              ? safeJsonStringify(editingProvider.compat_json, 2)
              : '{}',
        }
      : {
          id: '',
          display_name: '',
          api_type: 'openai-completions',
          base_url: API_TYPE_META['openai-completions'].defaultUrl,
          api_key: '',
          enabled: true,
          extra_headers_text: '{}',
          compat_json_text: '{}',
        },
  });

  const watchedApiType = watch('api_type');
  const watchedCompatJsonText = watch('compat_json_text');

  // 实时解析 compat_json_text 供可视化控件回显，保持与高级 JSON 文本框双向同步且保留未知键
  const parsedCompatResult = useMemo(
    () => parseJsonObjectString(watchedCompatJsonText),
    [watchedCompatJsonText],
  );
  const compatObj: Record<string, unknown> = parsedCompatResult.ok
    ? parsedCompatResult.value
    : {};

  const updateCompatField = (key: string, nextValue: unknown) => {
    const current = parseJsonObjectString(watchedCompatJsonText);
    if (!current.ok) {
      toast.warning('当前高级 JSON 存在语法错误，请先修正后再操作可视化开关');
      return;
    }
    const nextObj: Record<string, unknown> = { ...current.value };
    if (nextValue === undefined || nextValue === '') {
      delete nextObj[key];
    } else {
      nextObj[key] = nextValue;
    }
    const nextText =
      Object.keys(nextObj).length > 0 ? safeJsonStringify(nextObj, 2) : '{}';
    setValue('compat_json_text', nextText, {
      shouldDirty: true,
      shouldValidate: true,
    });
  };

  const handleTriStateChange = (key: string, next: TriStateBoolValue) => {
    if (next === 'unset') {
      updateCompatField(key, undefined);
    } else {
      updateCompatField(key, next === 'true');
    }
  };

  const currentReasoningField =
    typeof compatObj.reasoning_content_field === 'string'
      ? compatObj.reasoning_content_field
      : '';
  const isCustomReasoningField =
    currentReasoningField !== '' &&
    !REASONING_CONTENT_FIELD_PRESETS.some(
      (opt) => opt.value === currentReasoningField,
    );

  const onSubmit = async (values: ProviderFormValues) => {
    const extraRes = parseExtraHeadersObjectString(values.extra_headers_text);
    const compatRes = parseJsonObjectString(values.compat_json_text);
    if (!extraRes.ok) {
      toast.error(extraRes.error);
      return;
    }
    if (!compatRes.ok) {
      toast.error(compatRes.error);
      return;
    }

    try {
      if (isEdit && editingProvider) {
        const body: ProviderPatchRequest = {
          display_name: values.display_name,
          api_type: values.api_type,
          base_url: values.base_url,
          extra_headers: extraRes.value,
          compat_json: compatRes.value,
          enabled: values.enabled,
        };
        // 编辑时留空保持原密钥不覆盖
        if (values.api_key.trim()) {
          body.api_key = values.api_key.trim();
        }
        await patchProvider(editingProvider.id, body);
        toast.success(`已更新供应商「${values.display_name}」`);
      } else {
        const body: ProviderCreateRequest = {
          id: values.id,
          display_name: values.display_name,
          api_type: values.api_type,
          base_url: values.base_url,
          api_key: values.api_key.trim(),
          extra_headers: extraRes.value,
          compat_json: compatRes.value,
          enabled: values.enabled,
        };
        await createProvider(body);
        toast.success(`已新增供应商「${values.display_name}」`);
      }
      onSuccess();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存供应商失败');
    }
  };

  return (
    <form
      onSubmit={handleSubmit(onSubmit)}
      className="rounded-2xl border border-[color-mix(in_srgb,var(--accent)_40%,var(--border-subtle))] bg-[var(--bg-card)] p-4 sm:p-5"
    >
      <div className="mb-4 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
        <div>
          <h4 className="text-sm font-semibold text-[var(--text-primary)]">
            {isEdit ? `编辑供应商：${editingProvider?.display_name}` : '新增模型供应商'}
          </h4>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            明文 API Key 将由后端自动 Fernet 加密存储，也可使用 <code className="font-mono">env:VAR_NAME</code> 引用环境变量。
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="取消编辑供应商"
          className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            供应商 ID <span className="text-[var(--danger)]">*</span>
          </label>
          <input
            type="text"
            disabled={isEdit}
            placeholder="例如 openai / deepseek / claude"
            {...register('id')}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20 disabled:cursor-not-allowed disabled:opacity-60"
          />
          {errors.id && (
            <p className="mt-1 text-xs text-[var(--danger)]">{errors.id.message}</p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            显示名称 <span className="text-[var(--danger)]">*</span>
          </label>
          <input
            type="text"
            placeholder="例如 DeepSeek 官方 / Claude 中转"
            {...register('display_name')}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
          />
          {errors.display_name && (
            <p className="mt-1 text-xs text-[var(--danger)]">
              {errors.display_name.message}
            </p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            接口协议（api_type） <span className="text-[var(--danger)]">*</span>
          </label>
          <select
            {...register('api_type', {
              onChange: (e) => {
                const nextType = e.target.value as ApiType;
                if (!isEdit && API_TYPE_META[nextType]) {
                  setValue('base_url', API_TYPE_META[nextType].defaultUrl, {
                    shouldValidate: true,
                  });
                }
              },
            })}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
          >
            {(Object.keys(API_TYPE_META) as ApiType[]).map((type) => (
              <option key={type} value={type}>
                {API_TYPE_META[type].label}（{type}）
              </option>
            ))}
          </select>
          <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
            {API_TYPE_META[watchedApiType]?.desc}
          </p>
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            Base URL <span className="text-[var(--danger)]">*</span>
          </label>
          <input
            type="url"
            placeholder="https://api.openai.com/v1"
            {...register('base_url')}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
          />
          {errors.base_url && (
            <p className="mt-1 text-xs text-[var(--danger)]">{errors.base_url.message}</p>
          )}
        </div>

        <div className="sm:col-span-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <label className="text-xs font-medium text-[var(--text-secondary)]">
              API Key {!isEdit && <span className="text-[var(--danger)]">*</span>}
            </label>
            {isEdit && editingProvider?.api_key_hint && (
              <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                当前存储：{editingProvider.api_key_hint}
              </span>
            )}
          </div>
          <div className="relative">
            <input
              type={showKeyText ? 'text' : 'password'}
              autoComplete="new-password"
              placeholder={
                isEdit
                  ? '留空则保持原有密钥不变；填入新值将覆盖'
                  : '输入明文密钥或 env:OPENAI_API_KEY'
              }
              {...register('api_key')}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-2 pl-3 pr-10 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
            />
            <button
              type="button"
              onClick={() => setShowKeyText((v) => !v)}
              aria-label={showKeyText ? '隐藏密钥' : '显示密钥'}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {showKeyText ? (
                <EyeOff className="h-4 w-4" />
              ) : (
                <Eye className="h-4 w-4" />
              )}
            </button>
          </div>
          {errors.api_key && (
            <p className="mt-1 text-xs text-[var(--danger)]">{errors.api_key.message}</p>
          )}
        </div>

        <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 sm:col-span-2">
          <div>
            <div className="text-xs font-medium text-[var(--text-primary)]">
              启用该供应商
            </div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              停用后其下模型将不再被调度使用，但保留配置记录。
            </div>
          </div>
          <Controller
            control={control}
            name="enabled"
            render={({ field }) => (
              <ToggleSwitch
                checked={field.value}
                onCheckedChange={field.onChange}
                ariaLabel="启用该供应商"
              />
            )}
          />
        </div>
      </div>

      {/* 可选高级折叠区：extra_headers 与 compat_json */}
      <div className="mt-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <button
          type="button"
          onClick={() => setShowAdvanced((v) => !v)}
          className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
        >
          <span>高级参数（自定义请求头 extra_headers / OpenAI 兼容开关 compat_json）</span>
          {showAdvanced ? (
            <ChevronDown className="h-4 w-4" />
          ) : (
            <ChevronRight className="h-4 w-4" />
          )}
        </button>

        {showAdvanced && (
          <div className="space-y-4 border-t border-[var(--border-subtle)] p-3.5">
            {/* 1. 按所选 api_type 展示 compat_json 可视化开关矩阵 */}
            <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold text-[var(--text-primary)]">
                    兼容开关可视化矩阵（{API_TYPE_META[watchedApiType]?.label ?? watchedApiType}）
                  </div>
                  <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                    修改下方开关将实时写回底部 compat_json；手动编辑 JSON 合法后自动回显，未列出的扩展键会完整保留。
                  </p>
                </div>
                {!parsedCompatResult.ok && (
                  <span className="inline-flex items-center gap-1 rounded-md bg-[var(--danger-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--danger)]">
                    <AlertTriangle className="h-3 w-3" />
                    JSON 语法有误，已暂停联动
                  </span>
                )}
              </div>

              {watchedApiType === 'openai-completions' ? (
                <div className="space-y-3">
                  <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                    核心 6 项开关（未设置时由后端按供应商与地址自动探测）
                  </div>

                  {/* 核心 3 项布尔三态开关 */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {OPENAI_COMPAT_BOOL_FIELDS.filter((f) => f.group === 'core').map(
                      (field) => (
                        <div
                          key={field.key}
                          className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-mono text-[11px] font-medium text-[var(--text-primary)]">
                              {field.label}
                            </div>
                            <div className="text-[10px] leading-snug text-[var(--text-secondary)]">
                              {field.description}
                            </div>
                          </div>
                          <TriStateBoolControl
                            value={readTriStateBool(compatObj, field.key)}
                            disabled={!parsedCompatResult.ok}
                            onChange={(next) => handleTriStateChange(field.key, next)}
                            ariaLabel={field.label}
                          />
                        </div>
                      ),
                    )}
                  </div>

                  {/* 核心 3 项下拉/字段配置：max_tokens_field、tool_call_id_format、reasoning_content_field */}
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    {OPENAI_COMPAT_SELECT_FIELDS.filter((f) => f.group === 'core').map(
                      (field) => {
                        const rawVal =
                          typeof compatObj[field.key] === 'string'
                            ? (compatObj[field.key] as string)
                            : '';
                        const hasUnknownVal =
                          rawVal !== '' &&
                          !field.options.some((opt) => opt.value === rawVal);
                        return (
                          <div
                            key={field.key}
                            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
                          >
                            <label className="mb-1 block font-mono text-[11px] font-medium text-[var(--text-primary)]">
                              {field.label}
                            </label>
                            <select
                              value={rawVal}
                              disabled={!parsedCompatResult.ok}
                              onChange={(e) =>
                                updateCompatField(field.key, e.target.value)
                              }
                              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
                            >
                              {field.options.map((opt) => (
                                <option key={opt.value || '__unset'} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                              {hasUnknownVal && (
                                <option value={rawVal}>{rawVal}（自定义值）</option>
                              )}
                            </select>
                            <p className="mt-1 text-[10px] text-[var(--text-secondary)]">
                              {field.description}
                            </p>
                          </div>
                        );
                      },
                    )}

                    {/* reasoning_content_field 支持常用预设与自定义输入 */}
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                      <label className="mb-1 block font-mono text-[11px] font-medium text-[var(--text-primary)]">
                        reasoning_content_field
                      </label>
                      <select
                        value={
                          isCustomReasoningField ? '__custom__' : currentReasoningField
                        }
                        disabled={!parsedCompatResult.ok}
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val === '__custom__') {
                            updateCompatField(
                              'reasoning_content_field',
                              currentReasoningField || 'reasoning_content',
                            );
                          } else {
                            updateCompatField('reasoning_content_field', val);
                          }
                        }}
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
                      >
                        {REASONING_CONTENT_FIELD_PRESETS.map((opt) => (
                          <option key={opt.value || '__unset'} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                        {isCustomReasoningField && (
                          <option value="__custom__">
                            自定义（{currentReasoningField}）
                          </option>
                        )}
                      </select>
                      <input
                        type="text"
                        value={currentReasoningField}
                        disabled={!parsedCompatResult.ok}
                        onChange={(e) =>
                          updateCompatField(
                            'reasoning_content_field',
                            e.target.value.trim(),
                          )
                        }
                        placeholder="留空自动识别，或输入自定义字段名"
                        className="mt-1.5 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
                      />
                    </div>
                  </div>

                  {/* 扩展兼容开关：thinking_format、supports_store、requires_tool_result_name */}
                  <div className="pt-1 text-[11px] font-medium text-[var(--text-secondary)]">
                    常用扩展开关
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {OPENAI_COMPAT_BOOL_FIELDS.filter((f) => f.group === 'ext').map(
                      (field) => (
                        <div
                          key={field.key}
                          className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2"
                        >
                          <div className="min-w-0">
                            <div className="truncate font-mono text-[11px] font-medium text-[var(--text-primary)]">
                              {field.label}
                            </div>
                            <div className="text-[10px] leading-snug text-[var(--text-secondary)]">
                              {field.description}
                            </div>
                          </div>
                          <TriStateBoolControl
                            value={readTriStateBool(compatObj, field.key)}
                            disabled={!parsedCompatResult.ok}
                            onChange={(next) => handleTriStateChange(field.key, next)}
                            ariaLabel={field.label}
                          />
                        </div>
                      ),
                    )}
                    {OPENAI_COMPAT_SELECT_FIELDS.filter((f) => f.group === 'ext').map(
                      (field) => {
                        const rawVal =
                          typeof compatObj[field.key] === 'string'
                            ? (compatObj[field.key] as string)
                            : '';
                        const hasUnknownVal =
                          rawVal !== '' &&
                          !field.options.some((opt) => opt.value === rawVal);
                        return (
                          <div
                            key={field.key}
                            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 sm:col-span-2"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <label className="font-mono text-[11px] font-medium text-[var(--text-primary)]">
                                {field.label}
                              </label>
                              <span className="text-[10px] text-[var(--text-secondary)]">
                                {field.description}
                              </span>
                            </div>
                            <select
                              value={rawVal}
                              disabled={!parsedCompatResult.ok}
                              onChange={(e) =>
                                updateCompatField(field.key, e.target.value)
                              }
                              className="mt-1.5 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
                            >
                              {field.options.map((opt) => (
                                <option key={opt.value || '__unset'} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                              {hasUnknownVal && (
                                <option value={rawVal}>{rawVal}（自定义值）</option>
                              )}
                            </select>
                          </div>
                        );
                      },
                    )}
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {(watchedApiType === 'openai-responses'
                    ? OPENAI_RESPONSES_COMPAT_BOOL_FIELDS
                    : watchedApiType === 'anthropic-messages'
                      ? ANTHROPIC_COMPAT_BOOL_FIELDS
                      : GOOGLE_COMPAT_BOOL_FIELDS
                  ).map((field) => (
                    <div
                      key={field.key}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[11px] font-medium text-[var(--text-primary)]">
                          {field.label}
                        </div>
                        <div className="text-[10px] leading-snug text-[var(--text-secondary)]">
                          {field.description}
                        </div>
                      </div>
                      <TriStateBoolControl
                        value={readTriStateBool(compatObj, field.key)}
                        disabled={!parsedCompatResult.ok}
                        onChange={(next) => handleTriStateChange(field.key, next)}
                        ariaLabel={field.label}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 2. 高级 JSON 双向同步编辑区（extra_headers 与 compat_json） */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  自定义请求头（extra_headers JSON，值须为字符串或 null）
                </label>
                <textarea
                  rows={5}
                  spellCheck={false}
                  placeholder='{"HTTP-Referer": "https://example.com"}'
                  {...register('extra_headers_text')}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-2.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                {errors.extra_headers_text && (
                  <p className="mt-1 text-xs text-[var(--danger)]">
                    {errors.extra_headers_text.message}
                  </p>
                )}
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  高级 JSON（compat_json，与上方矩阵双向同步）
                </label>
                <textarea
                  rows={5}
                  spellCheck={false}
                  placeholder='{"supports_developer_role": false}'
                  {...register('compat_json_text')}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-2.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                {errors.compat_json_text && (
                  <p className="mt-1 text-xs text-[var(--danger)]">
                    {errors.compat_json_text.message}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="mt-4 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          disabled={isSubmitting}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          取消
        </button>
        <button
          type="submit"
          disabled={isSubmitting}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:opacity-50 dark:text-[#131314]"
        >
          {isSubmitting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          {isEdit ? '保存修改' : '确认添加'}
        </button>
      </div>
    </form>
  );
}

// =============================================================================
// 模型表单（React Hook Form + Zod）
// =============================================================================

// 禁止控制字符（0x00-0x1F 与 0x7F）以及空白字符
// eslint-disable-next-line no-control-regex
const MODEL_ID_FORBIDDEN_CHAR_RE = /[\s\u0000-\u001f\u007f]/;

const modelFormSchema = z.object({
  provider_id: z.string().trim().min(1, '请选择所属供应商'),
  model_name: z.string().trim().min(1, '请输入上游模型名称'),
  id: z
    .string()
    .optional()
    .superRefine((raw, ctx) => {
      if (!raw || raw.trim() === '') {
        return;
      }
      const trimmed = raw.trim();
      if (MODEL_ID_FORBIDDEN_CHAR_RE.test(trimmed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '自定义模型 ID 不能包含空白字符或控制字符',
        });
        return;
      }
      if (/\/probe-json$/i.test(trimmed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '自定义模型 ID 禁止以 /probe-json 结尾（与探测接口路径冲突）',
        });
      }
    }),
  context_window: z
    .number({ invalid_type_error: '请输入有效的正整数' })
    .int('上下文窗口必须为整数')
    .min(1024, '上下文窗口至少为 1024'),
  max_output_tokens: z
    .number({ invalid_type_error: '请输入有效的正整数' })
    .int('最大输出必须为整数')
    .min(128, '最大输出 Token 至少为 128'),
  supports_vision: z.boolean(),
  supports_reasoning: z.boolean(),
  default_thinking_level: z
    .string()
    .trim()
    .min(1, '请输入默认思考档位')
    .max(64, '思考档位长度不得超过 64 个字符'),
  cache_retention: z.enum(['none', 'short', 'long', 'auto']),
  json_output_mode: z.enum([
    'auto',
    'json_schema',
    'json_object',
    'tool_forcing',
    'prompt',
  ]),
  input_price_per_m: z
    .number({ invalid_type_error: '请输入有效价格' })
    .min(0, '价格不能为负数'),
  output_price_per_m: z
    .number({ invalid_type_error: '请输入有效价格' })
    .min(0, '价格不能为负数'),
});

type ModelFormValues = z.infer<typeof modelFormSchema>;

const JSON_OUTPUT_MODE_OPTIONS: ReadonlyArray<{
  value: JsonOutputMode;
  label: string;
}> = [
  { value: 'auto', label: '自动（遵循协议默认）' },
  { value: 'json_schema', label: '强化原生 JSON Schema（最高优先）' },
  { value: 'tool_forcing', label: '工具强制结构化 JSON（Anthropic 推荐）' },
  { value: 'json_object', label: '原生 JSON Object 模式' },
  { value: 'prompt', label: '仅提示词 JSON（跳过原生约束防 400）' },
];

const JSON_OUTPUT_BADGE_MAP: Record<
  JsonOutputMode,
  { label: string; className: string }
> = {
  auto: {
    label: 'JSON · 自动',
    className: 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
  },
  json_schema: {
    label: '强化 JSON Schema',
    className: 'bg-[var(--success-bg)] text-[var(--success)]',
  },
  tool_forcing: {
    label: '工具强化 JSON',
    className: 'bg-[var(--success-bg)] text-[var(--success)]',
  },
  json_object: {
    label: 'JSON Object',
    className: 'bg-[var(--accent-soft)] text-[var(--accent)]',
  },
  prompt: {
    label: 'Prompt JSON',
    className: 'bg-[var(--warning-bg)] text-[var(--warning)]',
  },
};

function ModelEditorCard({
  providers,
  initialProviderId,
  editingModel,
  onClose,
  onSuccess,
}: {
  providers: ProviderSafeRecord[];
  initialProviderId?: string;
  editingModel: ModelRecord | null;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const isEdit = Boolean(editingModel);
  const [probingJson, setProbingJson] = useState(false);
  const [probeSummary, setProbeSummary] = useState<string | null>(null);

  const {
    register,
    control,
    handleSubmit,
    setValue,
    getValues,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<ModelFormValues>({
    resolver: zodResolver(modelFormSchema),
    defaultValues: editingModel
      ? {
          provider_id: editingModel.provider_id,
          model_name: editingModel.model_name,
          id: editingModel.id,
          context_window: editingModel.context_window,
          max_output_tokens: editingModel.max_output_tokens,
          supports_vision: editingModel.supports_vision,
          supports_reasoning: editingModel.supports_reasoning,
          default_thinking_level: editingModel.default_thinking_level,
          cache_retention: editingModel.cache_retention,
          json_output_mode: editingModel.json_output_mode ?? 'auto',
          input_price_per_m: editingModel.input_price_per_m,
          output_price_per_m: editingModel.output_price_per_m,
        }
      : {
          provider_id: initialProviderId || providers[0]?.id || '',
          model_name: '',
          id: '',
          context_window: 128000,
          max_output_tokens: 8192,
          supports_vision: false,
          supports_reasoning: false,
          default_thinking_level: 'high',
          cache_retention: 'auto',
          json_output_mode: 'auto',
          input_price_per_m: 0,
          output_price_per_m: 0,
        },
  });

  const currentThinkingLevel = watch('default_thinking_level');

  const handleProbeJson = async () => {
    const providerId = getValues('provider_id')?.trim();
    const modelName = getValues('model_name')?.trim();
    if (!providerId || !modelName) {
      toast.warning('请先选择供应商并填写上游模型名称');
      return;
    }
    setProbingJson(true);
    setProbeSummary(null);
    try {
      const res: ProbeJsonResponse = await probeProviderModelJson(
        providerId,
        modelName,
      );
      setProbeSummary(res.summary);
      if (res.ok && res.recommended_mode) {
        setValue('json_output_mode', res.recommended_mode, {
          shouldDirty: true,
        });
        toast.success(res.summary);
      } else {
        toast.warning(res.summary);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '检测 JSON 输出能力失败';
      setProbeSummary(msg);
      toast.error(msg);
    } finally {
      setProbingJson(false);
    }
  };

  const onSubmit = async (values: ModelFormValues) => {
    try {
      if (isEdit && editingModel) {
        const body: ModelPatchRequest = {
          context_window: values.context_window,
          max_output_tokens: values.max_output_tokens,
          supports_vision: values.supports_vision,
          supports_reasoning: values.supports_reasoning,
          default_thinking_level: values.default_thinking_level,
          cache_retention: values.cache_retention,
          json_output_mode: values.json_output_mode,
          input_price_per_m: values.input_price_per_m,
          output_price_per_m: values.output_price_per_m,
        };
        await patchModel(editingModel.id, body);
        toast.success(`已更新模型「${editingModel.model_name}」`);
      } else {
        const body: ModelCreateRequest = {
          id: values.id?.trim() ? values.id.trim() : null,
          provider_id: values.provider_id,
          model_name: values.model_name,
          context_window: values.context_window,
          max_output_tokens: values.max_output_tokens,
          supports_vision: values.supports_vision,
          supports_reasoning: values.supports_reasoning,
          default_thinking_level: values.default_thinking_level,
          cache_retention: values.cache_retention,
          json_output_mode: values.json_output_mode,
          input_price_per_m: values.input_price_per_m,
          output_price_per_m: values.output_price_per_m,
        };
        await createModel(body);
        toast.success(`已注册模型「${values.model_name}」`);
      }
      onSuccess();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存模型失败');
    }
  };

  return (
    <form
      onSubmit={handleSubmit(onSubmit)}
      className="rounded-2xl border border-[color-mix(in_srgb,var(--accent)_40%,var(--border-subtle))] bg-[var(--bg-card)] p-4 sm:p-5"
    >
      <div className="mb-4 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
        <div>
          <h4 className="text-sm font-semibold text-[var(--text-primary)]">
            {isEdit ? `编辑模型：${editingModel?.id}` : '注册新模型'}
          </h4>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            配置上下文窗口、视觉/推理能力、缓存策略及计费单价。
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="取消编辑模型"
          className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            所属供应商 <span className="text-[var(--danger)]">*</span>
          </label>
          <select
            disabled={isEdit}
            {...register('provider_id')}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          >
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.display_name}（{p.id}）
              </option>
            ))}
          </select>
          {errors.provider_id && (
            <p className="mt-1 text-xs text-[var(--danger)]">
              {errors.provider_id.message}
            </p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            模型名称（model_name） <span className="text-[var(--danger)]">*</span>
          </label>
          <input
            type="text"
            disabled={isEdit}
            placeholder="例如 gpt-4.1 / claude-sonnet-4-5 / deepseek-chat"
            {...register('model_name')}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />
          {errors.model_name && (
            <p className="mt-1 text-xs text-[var(--danger)]">
              {errors.model_name.message}
            </p>
          )}
        </div>

        {!isEdit && (
          <div className="sm:col-span-2">
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              自定义模型标识 ID（可选）
            </label>
            <input
              type="text"
              placeholder="留空自动生成为「供应商ID/模型名称」"
              {...register('id')}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
            {errors.id && (
              <p className="mt-1 text-xs text-[var(--danger)]">{errors.id.message}</p>
            )}
          </div>
        )}

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            上下文窗口（Tokens） <span className="text-[var(--danger)]">*</span>
          </label>
          <input
            type="number"
            min={1024}
            step={1}
            {...register('context_window', { valueAsNumber: true })}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          <div className="mt-1.5 flex flex-wrap gap-1">
            {CONTEXT_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() =>
                  setValue('context_window', preset, { shouldValidate: true })
                }
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {formatTokenCount(preset)}
              </button>
            ))}
          </div>
          {errors.context_window && (
            <p className="mt-1 text-xs text-[var(--danger)]">
              {errors.context_window.message}
            </p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            最大输出 Token <span className="text-[var(--danger)]">*</span>
          </label>
          <input
            type="number"
            min={128}
            step={1}
            {...register('max_output_tokens', { valueAsNumber: true })}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          {errors.max_output_tokens && (
            <p className="mt-1 text-xs text-[var(--danger)]">
              {errors.max_output_tokens.message}
            </p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            默认思考档位
          </label>
          <input
            type="text"
            placeholder="例如 high / medium / low / off 或自定义值"
            {...register('default_thinking_level')}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          <div className="mt-1.5 flex flex-wrap gap-1">
            {MODEL_THINKING_OPTIONS.map((opt) => {
              const active =
                (currentThinkingLevel ?? '').trim().toLowerCase() === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() =>
                    setValue('default_thinking_level', opt.value, {
                      shouldDirty: true,
                      shouldValidate: true,
                    })
                  }
                  className={cn(
                    'rounded-md border px-1.5 py-0.5 font-mono text-[10px] transition-colors',
                    active
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {opt.value}
                </button>
              );
            })}
          </div>
          {errors.default_thinking_level && (
            <p className="mt-1 text-xs text-[var(--danger)]">
              {errors.default_thinking_level.message}
            </p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            Prompt 缓存策略（cache_retention）
          </label>
          <select
            {...register('cache_retention')}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          >
            {CACHE_RETENTION_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="sm:col-span-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <label className="text-xs font-medium text-[var(--text-secondary)]">
              强化 JSON 输出模式（支持时将优先用于做梦、导演评估等结构化输出）
            </label>
            <button
              type="button"
              onClick={() => void handleProbeJson()}
              disabled={probingJson}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-55"
            >
              {probingJson ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <ShieldCheck className="h-3 w-3" />
              )}
              {probingJson ? '实测检测中...' : '实时检测 JSON 支持'}
            </button>
          </div>
          <select
            {...register('json_output_mode')}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          >
            {JSON_OUTPUT_MODE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          {probeSummary && (
            <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
              {probeSummary}
            </p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            输入价格（USD / 百万 Tokens）
          </label>
          <input
            type="number"
            min={0}
            step="any"
            {...register('input_price_per_m', { valueAsNumber: true })}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          {errors.input_price_per_m && (
            <p className="mt-1 text-xs text-[var(--danger)]">
              {errors.input_price_per_m.message}
            </p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            输出价格（USD / 百万 Tokens）
          </label>
          <input
            type="number"
            min={0}
            step="any"
            {...register('output_price_per_m', { valueAsNumber: true })}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          {errors.output_price_per_m && (
            <p className="mt-1 text-xs text-[var(--danger)]">
              {errors.output_price_per_m.message}
            </p>
          )}
        </div>

        <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5">
          <div>
            <div className="text-xs font-medium text-[var(--text-primary)]">
              支持视觉（多模态识图）
            </div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              允许向该模型发送图片附件
            </div>
          </div>
          <Controller
            control={control}
            name="supports_vision"
            render={({ field }) => (
              <ToggleSwitch
                checked={field.value}
                onCheckedChange={field.onChange}
                ariaLabel="支持视觉"
              />
            )}
          />
        </div>

        <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5">
          <div>
            <div className="text-xs font-medium text-[var(--text-primary)]">
              支持深度推理（Reasoning）
            </div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              支持思考块输出与思考档位控制
            </div>
          </div>
          <Controller
            control={control}
            name="supports_reasoning"
            render={({ field }) => (
              <ToggleSwitch
                checked={field.value}
                onCheckedChange={field.onChange}
                ariaLabel="支持深度推理"
              />
            )}
          />
        </div>
      </div>

      <div className="mt-4 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          disabled={isSubmitting}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          取消
        </button>
        <button
          type="submit"
          disabled={isSubmitting}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:opacity-50 dark:text-[#131314]"
        >
          {isSubmitting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          {isEdit ? '保存模型参数' : '确认注册'}
        </button>
      </div>
    </form>
  );
}

// =============================================================================
// 上游拉取模型选择器（支持搜索过滤、单点添加与一键批量导入）
// =============================================================================

function RemoteModelPickerPanel({
  provider,
  existingModelNames,
  fetchResult,
  isFetching,
  fetchError,
  onRefetch,
  onClose,
  onImported,
}: {
  provider: ProviderSafeRecord;
  existingModelNames: Set<string>;
  fetchResult: FetchProviderModelsResponse | null;
  isFetching: boolean;
  fetchError: string | null;
  onRefetch: () => void;
  onClose: () => void;
  onImported: () => void;
}) {
  const [searchText, setSearchText] = useState('');
  const [onlyUnadded, setOnlyUnadded] = useState(false);
  const [selectedNames, setSelectedNames] = useState<Set<string>>(() => new Set());
  const [importingSingle, setImportingSingle] = useState<string | null>(null);

  const candidates = useMemo(() => {
    const raw = fetchResult?.models ?? [];
    const keyword = searchText.trim().toLowerCase();
    return raw
      .map((item) => ({
        ...item,
        already_added:
          item.already_added || existingModelNames.has(item.model_name),
      }))
      .filter((item) => {
        if (onlyUnadded && item.already_added) {
          return false;
        }
        if (!keyword) {
          return true;
        }
        return (
          item.model_name.toLowerCase().includes(keyword) ||
          (item.display_name?.toLowerCase().includes(keyword) ?? false) ||
          (item.owned_by?.toLowerCase().includes(keyword) ?? false)
        );
      });
  }, [fetchResult, existingModelNames, searchText, onlyUnadded]);

  const unaddedVisible = useMemo(
    () => candidates.filter((m) => !m.already_added),
    [candidates],
  );

  const toCreatePayload = (item: RemoteModelCandidate): ModelCreateRequest => ({
    provider_id: provider.id,
    model_name: item.model_name,
    context_window: item.suggested_context_window,
    max_output_tokens: item.suggested_max_output_tokens,
    supports_vision: item.supports_vision,
    supports_reasoning: item.supports_reasoning,
    default_thinking_level: item.default_thinking_level,
    cache_retention: 'auto',
    input_price_per_m: 0,
    output_price_per_m: 0,
  });

  const batchImportMutation = useMutation({
    mutationFn: (items: RemoteModelCandidate[]) =>
      batchCreateModels(items.map(toCreatePayload)),
    onSuccess: (res) => {
      toast.success(`已从「${provider.display_name}」成功导入 ${res.count} 个模型`);
      setSelectedNames(new Set());
      onImported();
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '批量导入模型失败');
    },
  });

  const handleToggleSelect = (modelName: string) => {
    setSelectedNames((prev) => {
      const next = new Set(prev);
      if (next.has(modelName)) {
        next.delete(modelName);
      } else {
        next.add(modelName);
      }
      return next;
    });
  };

  const handleSelectAllVisible = () => {
    setSelectedNames((prev) => {
      const next = new Set(prev);
      for (const item of unaddedVisible) {
        next.add(item.model_name);
      }
      return next;
    });
  };

  const handleSingleImport = async (item: RemoteModelCandidate) => {
    setImportingSingle(item.model_name);
    try {
      await createModel(toCreatePayload(item));
      toast.success(`已导入模型「${item.model_name}」`);
      setSelectedNames((prev) => {
        if (!prev.has(item.model_name)) {
          return prev;
        }
        const next = new Set(prev);
        next.delete(item.model_name);
        return next;
      });
      onImported();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导入模型失败');
    } finally {
      setImportingSingle(null);
    }
  };

  const selectedCandidates = useMemo(() => {
    const all = fetchResult?.models ?? [];
    return all.filter(
      (item) =>
        selectedNames.has(item.model_name) &&
        !existingModelNames.has(item.model_name),
    );
  }, [fetchResult, selectedNames, existingModelNames]);

  return (
    <div className="border-b border-[var(--border-subtle)]/80 bg-[var(--bg-surface-subtle)]/70 p-3.5 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
              <CloudDownload className="h-3.5 w-3.5 text-[var(--accent)]" />
              从上游拉取模型列表
            </span>
            {fetchResult && (
              <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--accent)]">
                共 {fetchResult.count} 个
              </span>
            )}
          </div>
          {fetchResult?.endpoint && (
            <p className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-secondary)]">
              端点：{fetchResult.endpoint}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={isFetching}
            onClick={onRefetch}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <RefreshCw className={cn('h-3 w-3', isFetching && 'animate-spin')} />
            重新拉取
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="收起上游模型选择器"
            className="rounded-lg p-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {isFetching ? (
        <div className="mt-3 flex items-center justify-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-8 text-xs text-[var(--text-secondary)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
          正在请求上游模型列表接口，请稍候…
        </div>
      ) : fetchError ? (
        <div className="mt-3 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/55 px-3.5 py-3 text-xs leading-relaxed text-[var(--danger)]">
          拉取失败：{fetchError}
        </div>
      ) : !fetchResult || fetchResult.models.length === 0 ? (
        <div className="mt-3 rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-6 text-center text-xs text-[var(--text-secondary)]">
          上游接口返回了空的模型清单，可点击「添加模型」手动注册。
        </div>
      ) : (
        <div className="mt-3 space-y-2.5">
          {/* 搜索与批量选择控制条 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="搜索模型名称（如 gpt / claude / deepseek / gemini）…"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1.5 pl-8 pr-3 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => setOnlyUnadded((v) => !v)}
                className={cn(
                  'rounded-lg border px-2.5 py-1 font-medium transition-colors',
                  onlyUnadded
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                仅看未添加
              </button>
              <button
                type="button"
                disabled={unaddedVisible.length === 0}
                onClick={handleSelectAllVisible}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
              >
                全选未添加 ({unaddedVisible.length})
              </button>
              {selectedNames.size > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedNames(new Set())}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  清空勾选
                </button>
              )}
            </div>
          </div>

          {/* 候选模型滚动列表 */}
          <div className="max-h-64 divide-y divide-[var(--border-subtle)]/70 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {candidates.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-[var(--text-secondary)]">
                没有匹配当前筛选条件的模型
              </div>
            ) : (
              candidates.map((item) => {
                const isSelected = selectedNames.has(item.model_name);
                const isAddingOne = importingSingle === item.model_name;
                return (
                  <div
                    key={item.model_name}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs transition-colors hover:bg-[var(--bg-hover)]/50"
                  >
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                      <input
                        type="checkbox"
                        disabled={item.already_added}
                        checked={item.already_added || isSelected}
                        onChange={() => handleToggleSelect(item.model_name)}
                        className="h-3.5 w-3.5 shrink-0 rounded accent-[var(--accent)] disabled:opacity-50"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="break-all font-mono font-medium text-[var(--text-primary)]">
                            {item.model_name}
                          </span>
                          <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                            {formatTokenCount(item.suggested_context_window)}
                          </span>
                          {item.supports_vision && (
                            <span className="rounded bg-[var(--success-bg)] px-1.5 py-0.5 text-[10px] text-[var(--success)]">
                              视觉
                            </span>
                          )}
                          {item.supports_reasoning && (
                            <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]">
                              推理
                            </span>
                          )}
                          {item.owned_by && (
                            <span className="text-[10px] text-[var(--text-secondary)]">
                              {item.owned_by}
                            </span>
                          )}
                        </div>
                      </div>
                    </label>

                    <div className="shrink-0">
                      {item.already_added ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-[var(--success-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--success)]">
                          <Check className="h-3 w-3" />
                          已注册
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={isAddingOne || batchImportMutation.isPending}
                          onClick={() => void handleSingleImport(item)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
                        >
                          {isAddingOne ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Plus className="h-3 w-3" />
                          )}
                          导入
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* 批量导入确认栏 */}
          {selectedCandidates.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[color-mix(in_srgb,var(--accent)_35%,var(--border-subtle))] bg-[var(--accent-soft)]/35 px-3.5 py-2">
              <span className="text-xs text-[var(--text-primary)]">
                已勾选 <strong className="font-mono">{selectedCandidates.length}</strong> 个模型，将按自动推断的上下文与能力参数批量注册
              </span>
              <button
                type="button"
                disabled={batchImportMutation.isPending}
                onClick={() => batchImportMutation.mutate(selectedCandidates)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:opacity-55 dark:text-[#131314]"
              >
                {batchImportMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CloudDownload className="h-3.5 w-3.5" />
                )}
                一键导入 ({selectedCandidates.length})
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// =============================================================================
// Tab 1：供应商与模型管理
// =============================================================================

function ProvidersAndModelsTab() {
  const queryClient = useQueryClient();

  const { data: providers = [], isLoading: loadingProviders } = useQuery({
    queryKey: queryKeys.providers,
    queryFn: listProviders,
    staleTime: 20_000,
  });

  const { data: models = [], isLoading: loadingModels } = useQuery({
    queryKey: queryKeys.models(),
    queryFn: () => listModels(),
    staleTime: 20_000,
  });

  const [providerFormState, setProviderFormState] = useState<
    { open: false } | { open: true; editing: ProviderSafeRecord | null }
  >({ open: false });

  const [modelFormState, setModelFormState] = useState<
    | { open: false }
    | { open: true; editing: ModelRecord | null; providerId?: string }
  >({ open: false });

  const [deletingProvider, setDeletingProvider] =
    useState<ProviderSafeRecord | null>(null);
  const [providerDeleteConflict, setProviderDeleteConflict] =
    useState<DeleteConflictDetail | null>(null);
  const [deletingModel, setDeletingModel] = useState<ModelRecord | null>(null);
  const [modelDeleteConflict, setModelDeleteConflict] =
    useState<DeleteConflictDetail | null>(null);

  // 顶部内嵌表单容器引用，供点击列表中的「编辑」或「手动添加」后自动滚动至可见区域
  const topEditorRef = useRef<HTMLDivElement | null>(null);
  const scrollToTopEditor = () => {
    window.requestAnimationFrame(() => {
      topEditorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  // 各供应商上游拉取模型面板状态
  const [openFetchProviderId, setOpenFetchProviderId] = useState<string | null>(
    null,
  );
  const [fetchedByProvider, setFetchedByProvider] = useState<
    Record<string, FetchProviderModelsResponse>
  >({});
  const [fetchingProviderId, setFetchingProviderId] = useState<string | null>(
    null,
  );
  const [fetchErrorByProvider, setFetchErrorByProvider] = useState<
    Record<string, string | null>
  >({});

  const handleFetchModels = async (provider: ProviderSafeRecord) => {
    setOpenFetchProviderId(provider.id);
    setFetchingProviderId(provider.id);
    setFetchErrorByProvider((prev) => ({ ...prev, [provider.id]: null }));
    try {
      const res = await fetchProviderModels(provider.id);
      setFetchedByProvider((prev) => ({ ...prev, [provider.id]: res }));
      if (res.count === 0) {
        toast.info(`「${provider.display_name}」上游未返回可用模型`);
      } else {
        toast.success(`已从「${provider.display_name}」拉取到 ${res.count} 个模型`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '拉取上游模型失败';
      setFetchErrorByProvider((prev) => ({ ...prev, [provider.id]: msg }));
      toast.error(msg);
    } finally {
      setFetchingProviderId((curr) => (curr === provider.id ? null : curr));
    }
  };

  const modelsByProvider = useMemo(() => {
    const map = new Map<string, ModelRecord[]>();
    for (const m of models) {
      const list = map.get(m.provider_id) ?? [];
      list.push(m);
      map.set(m.provider_id, list);
    }
    return map;
  }, [models]);

  const refreshCatalog = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.providers });
    void queryClient.invalidateQueries({ queryKey: queryKeys.models() });
  };

  const refreshCatalogAndSlots = () => {
    refreshCatalog();
    void queryClient.invalidateQueries({ queryKey: ['model-slots'] });
  };

  const deleteProviderMutation = useMutation({
    mutationFn: ({ providerId, force }: { providerId: string; force?: boolean }) =>
      deleteProvider(providerId, Boolean(force)),
    onSuccess: (_res, variables) => {
      toast.success(
        variables.force
          ? `已强制解除槽位绑定并删除供应商「${deletingProvider?.display_name ?? ''}」`
          : `已删除供应商「${deletingProvider?.display_name ?? ''}」`,
      );
      setDeletingProvider(null);
      setProviderDeleteConflict(null);
      refreshCatalogAndSlots();
    },
    onError: (err) => {
      const conflict = extractDeleteConflict(err);
      if (conflict) {
        setProviderDeleteConflict(conflict);
        return;
      }
      toast.error(err instanceof Error ? err.message : '删除供应商失败');
    },
  });

  const [probingModelId, setProbingModelId] = useState<string | null>(null);
  const [selectedApiType, setSelectedApiType] = useState<'all' | ApiType>('all');
  const [collapsedProviderIds, setCollapsedProviderIds] = useState<Set<string>>(
    () => new Set(),
  );

  const apiTypeTabs: ReadonlyArray<{
    id: 'all' | ApiType;
    label: string;
    count: number;
  }> = useMemo(() => {
    const counts: Record<ApiType, number> = {
      'openai-completions': 0,
      'openai-responses': 0,
      'anthropic-messages': 0,
      'google-genai': 0,
    };
    for (const p of providers) {
      counts[p.api_type] = (counts[p.api_type] ?? 0) + 1;
    }
    return [
      { id: 'all', label: '全部端口', count: providers.length },
      {
        id: 'openai-completions',
        label: 'OpenAI Completions',
        count: counts['openai-completions'],
      },
      {
        id: 'openai-responses',
        label: 'OpenAI Responses',
        count: counts['openai-responses'],
      },
      {
        id: 'anthropic-messages',
        label: 'Anthropic Messages',
        count: counts['anthropic-messages'],
      },
      {
        id: 'google-genai',
        label: 'Google Gemini',
        count: counts['google-genai'],
      },
    ];
  }, [providers]);

  const filteredProviders = useMemo(() => {
    if (selectedApiType === 'all') {
      return providers;
    }
    return providers.filter((p) => p.api_type === selectedApiType);
  }, [providers, selectedApiType]);

  const toggleProviderCollapsed = (providerId: string) => {
    setCollapsedProviderIds((prev) => {
      const next = new Set(prev);
      if (next.has(providerId)) {
        next.delete(providerId);
      } else {
        next.add(providerId);
      }
      return next;
    });
  };

  const allFilteredCollapsed =
    filteredProviders.length > 0 &&
    filteredProviders.every((p) => collapsedProviderIds.has(p.id));

  const handleToggleAllCollapsed = () => {
    setCollapsedProviderIds((prev) => {
      const next = new Set(prev);
      if (allFilteredCollapsed) {
        for (const p of filteredProviders) {
          next.delete(p.id);
        }
      } else {
        for (const p of filteredProviders) {
          next.add(p.id);
        }
      }
      return next;
    });
  };

  const probeModelMutation = useMutation({
    mutationFn: (modelId: string) => {
      setProbingModelId(modelId);
      return probeRegisteredModelJson(modelId, true);
    },
    onSuccess: (res) => {
      if (res.ok) {
        toast.success(`${res.model_name}：${res.summary}`);
      } else {
        toast.warning(`${res.model_name}：${res.summary}`);
      }
      refreshCatalog();
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '检测模型 JSON 能力失败');
    },
    onSettled: () => {
      setProbingModelId(null);
    },
  });

  const deleteModelMutation = useMutation({
    mutationFn: ({ modelId, force }: { modelId: string; force?: boolean }) =>
      deleteModel(modelId, Boolean(force)),
    onSuccess: (_res, variables) => {
      toast.success(
        variables.force
          ? `已强制解除槽位绑定并移除模型「${deletingModel?.model_name ?? ''}」`
          : `已移除模型「${deletingModel?.model_name ?? ''}」`,
      );
      setDeletingModel(null);
      setModelDeleteConflict(null);
      refreshCatalogAndSlots();
    },
    onError: (err) => {
      const conflict = extractDeleteConflict(err);
      if (conflict) {
        setModelDeleteConflict(conflict);
        return;
      }
      toast.error(err instanceof Error ? err.message : '删除模型失败');
    },
  });

  const isLoading = loadingProviders || loadingModels;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-[var(--text-primary)]">
            供应商与模型清单
          </h3>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            统一管理 LLM 接口供应商及旗下可用模型，所有变更即时热更新至运行池。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {providers.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setProviderFormState({ open: false });
                setModelFormState({ open: true, editing: null });
              }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              <Plus className="h-3.5 w-3.5" />
              注册模型
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setModelFormState({ open: false });
              setProviderFormState({ open: true, editing: null });
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 dark:text-[#131314]"
          >
            <Plus className="h-3.5 w-3.5" />
            新增供应商
          </button>
        </div>
      </div>

      {/* 按接口端口类型切换栏 + 一键全部折叠/展开 */}
      {providers.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
          <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="按接口端口类型筛选供应商">
            {apiTypeTabs.map((tab) => {
              const active = selectedApiType === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setSelectedApiType(tab.id)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition-colors',
                    active
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span>{tab.label}</span>
                  <span
                    className={cn(
                      'rounded-full px-1.5 py-0.5 font-mono text-[10px]',
                      active
                        ? 'bg-[var(--accent)]/15 text-[var(--accent)]'
                        : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                    )}
                  >
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          {filteredProviders.length > 0 && (
            <button
              type="button"
              onClick={handleToggleAllCollapsed}
              className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {allFilteredCollapsed ? (
                <>
                  <ChevronDown className="h-3.5 w-3.5" />
                  全部展开
                </>
              ) : (
                <>
                  <ChevronRight className="h-3.5 w-3.5" />
                  全部折叠
                </>
              )}
            </button>
          )}
        </div>
      )}

      {/* 顶部内嵌表单锚点：点击列表「编辑」或「手动添加」后自动滚动至此 */}
      <div ref={topEditorRef} className="scroll-mt-4 space-y-4">
        {/* 内嵌供应商表单 */}
        {providerFormState.open && (
          <ProviderEditorCard
            key={providerFormState.editing?.id ?? 'new-provider'}
            editingProvider={providerFormState.editing}
            onClose={() => setProviderFormState({ open: false })}
            onSuccess={() => {
              setProviderFormState({ open: false });
              refreshCatalog();
            }}
          />
        )}

        {/* 内嵌模型表单 */}
        {modelFormState.open && (
          <ModelEditorCard
            key={modelFormState.editing?.id ?? `new-model-${modelFormState.providerId ?? ''}`}
            providers={providers}
            initialProviderId={modelFormState.providerId}
            editingModel={modelFormState.editing}
            onClose={() => setModelFormState({ open: false })}
            onSuccess={() => {
              setModelFormState({ open: false });
              refreshCatalog();
            }}
          />
        )}
      </div>

      {/* 供应商与模型卡片列表 */}
      {isLoading ? (
        <div className="space-y-3">
          {[1, 2].map((idx) => (
            <div
              key={idx}
              className="h-36 animate-pulse rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]"
            />
          ))}
        </div>
      ) : providers.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/50 px-6 py-12 text-center">
          <Server className="h-8 w-8 text-[var(--text-secondary)]/70" />
          <div className="mt-3 text-sm font-semibold text-[var(--text-primary)]">
            暂未配置任何供应商
          </div>
          <p className="mt-1 max-w-sm text-xs leading-relaxed text-[var(--text-secondary)]">
            支持 OpenAI、Anthropic、Google Gemini 及各类兼容接口。点击上方「新增供应商」开始配置。
          </p>
        </div>
      ) : filteredProviders.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/50 px-6 py-10 text-center">
          <Server className="h-7 w-7 text-[var(--text-secondary)]/70" />
          <div className="mt-2.5 text-sm font-semibold text-[var(--text-primary)]">
            该端口类型下暂无供应商
          </div>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            可点击右上角「新增供应商」添加该协议接口，或切换至其他端口标签查看。
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredProviders.map((provider) => {
            const providerModels = modelsByProvider.get(provider.id) ?? [];
            const isCollapsed = collapsedProviderIds.has(provider.id);
            return (
              <div
                key={provider.id}
                className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)]"
              >
                {/* 供应商摘要头（点击左侧折叠/展开模型清单） */}
                <div
                  className={cn(
                    'flex flex-wrap items-start justify-between gap-3 bg-[var(--bg-surface)] px-4 py-3.5',
                    !isCollapsed && 'border-b border-[var(--border-subtle)]/80',
                  )}
                >
                  <button
                    type="button"
                    onClick={() => toggleProviderCollapsed(provider.id)}
                    aria-expanded={!isCollapsed}
                    className="group min-w-0 flex-1 text-left focus:outline-none"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]">
                        {isCollapsed ? (
                          <ChevronRight className="h-4 w-4" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                      </span>
                      <span className="text-sm font-semibold text-[var(--text-primary)]">
                        {provider.display_name}
                      </span>
                      <span className="rounded-md bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                        {provider.id}
                      </span>
                      <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                        {provider.api_type}
                      </span>
                      <span className="rounded-md bg-[var(--accent-soft)]/70 px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--accent)]">
                        {providerModels.length} 模型
                      </span>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                          provider.enabled
                            ? 'bg-[var(--success-bg)] text-[var(--success)]'
                            : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                        )}
                      >
                        <span
                          className={cn(
                            'h-1.5 w-1.5 rounded-full',
                            provider.enabled
                              ? 'bg-[var(--success)]'
                              : 'bg-[var(--text-secondary)]/60',
                          )}
                        />
                        {provider.enabled ? '已启用' : '已停用'}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 pl-7 text-xs text-[var(--text-secondary)]">
                      <span className="truncate font-mono" title={provider.base_url}>
                        {provider.base_url}
                      </span>
                      <span className="inline-flex items-center gap-1 font-mono text-[11px]">
                        <KeyRound className="h-3 w-3" />
                        {provider.has_api_key ? provider.api_key_hint : '未设置密钥'}
                      </span>
                    </div>
                  </button>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={fetchingProviderId === provider.id}
                      onClick={() => {
                        setCollapsedProviderIds((prev) => {
                          const next = new Set(prev);
                          next.delete(provider.id);
                          return next;
                        });
                        void handleFetchModels(provider);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-[color-mix(in_srgb,var(--accent)_40%,var(--border-subtle))] bg-[var(--accent-soft)]/50 px-2.5 py-1.5 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent-soft)] disabled:opacity-55"
                    >
                      {fetchingProviderId === provider.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <CloudDownload className="h-3.5 w-3.5" />
                      )}
                      拉取模型
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProviderFormState({ open: false });
                        setModelFormState({
                          open: true,
                          editing: null,
                          providerId: provider.id,
                        });
                        scrollToTopEditor();
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      手动添加
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setModelFormState({ open: false });
                        setProviderFormState({ open: true, editing: provider });
                        scrollToTopEditor();
                      }}
                      aria-label={`编辑供应商 ${provider.display_name}`}
                      className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Edit3 className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProviderDeleteConflict(null);
                        setDeletingProvider(provider);
                      }}
                      aria-label={`删除供应商 ${provider.display_name}`}
                      className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--danger-bg)] hover:text-[var(--danger)]"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {/* 上游模型拉取选择器（展开状态显示） */}
                {!isCollapsed && openFetchProviderId === provider.id && (
                  <RemoteModelPickerPanel
                    provider={provider}
                    existingModelNames={
                      new Set(providerModels.map((m) => m.model_name))
                    }
                    fetchResult={fetchedByProvider[provider.id] ?? null}
                    isFetching={fetchingProviderId === provider.id}
                    fetchError={fetchErrorByProvider[provider.id] ?? null}
                    onRefetch={() => void handleFetchModels(provider)}
                    onClose={() => setOpenFetchProviderId(null)}
                    onImported={refreshCatalog}
                  />
                )}

                {/* 供应商旗下的模型列表（展开状态显示） */}
                {!isCollapsed && (
                <div className="p-3 sm:p-4">
                  {providerModels.length === 0 ? (
                    <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-5 text-center text-xs text-[var(--text-secondary)]">
                      <span>该供应商下尚未注册模型，可直接从上游自动拉取或手动添加。</span>
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <button
                          type="button"
                          disabled={fetchingProviderId === provider.id}
                          onClick={() => void handleFetchModels(provider)}
                          className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:opacity-55 dark:text-[#131314]"
                        >
                          <CloudDownload className="h-3.5 w-3.5" />
                          从上游拉取模型
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setProviderFormState({ open: false });
                            setModelFormState({
                              open: true,
                              editing: null,
                              providerId: provider.id,
                            });
                            scrollToTopEditor();
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          手动添加
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="divide-y divide-[var(--border-subtle)]/70 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                      {providerModels.map((model) => (
                        <div
                          key={model.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-xs font-semibold text-[var(--text-primary)]">
                                {model.model_name}
                              </span>
                              {model.id !== `${model.provider_id}/${model.model_name}` && (
                                <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                  ID: {model.id}
                                </span>
                              )}
                              <span className="rounded-md bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]">
                                上下文 {formatTokenCount(model.context_window)}
                              </span>
                              <span className="rounded-md bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]">
                                输出 {formatTokenCount(model.max_output_tokens)}
                              </span>
                              {model.supports_vision && (
                                <span className="inline-flex items-center gap-0.5 rounded-md bg-[var(--success-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--success)]">
                                  <Eye className="h-3 w-3" />
                                  视觉
                                </span>
                              )}
                              {model.supports_reasoning && (
                                <span className="inline-flex items-center gap-0.5 rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent)]">
                                  <Brain className="h-3 w-3" />
                                  推理 · {model.default_thinking_level}
                                </span>
                              )}
                              {(() => {
                                const jMode: JsonOutputMode =
                                  model.json_output_mode ?? 'auto';
                                const badge = JSON_OUTPUT_BADGE_MAP[jMode];
                                return (
                                  <span
                                    className={cn(
                                      'inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium',
                                      badge.className,
                                    )}
                                  >
                                    <ShieldCheck className="h-3 w-3" />
                                    {badge.label}
                                  </span>
                                );
                              })()}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--text-secondary)]">
                              <span>缓存策略：{model.cache_retention}</span>
                              <span>
                                计费：输入 ${model.input_price_per_m}/M · 输出 $
                                {model.output_price_per_m}/M
                              </span>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={probingModelId === model.id}
                              onClick={() => probeModelMutation.mutate(model.id)}
                              title="实测并自动应用最优强化 JSON 输出模式"
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
                            >
                              {probingModelId === model.id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <ShieldCheck className="h-3 w-3" />
                              )}
                              检测 JSON
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setProviderFormState({ open: false });
                                setModelFormState({ open: true, editing: model });
                                scrollToTopEditor();
                              }}
                              aria-label={`编辑模型 ${model.model_name}`}
                              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setModelDeleteConflict(null);
                                setDeletingModel(model);
                              }}
                              aria-label={`删除模型 ${model.model_name}`}
                              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--danger-bg)] hover:text-[var(--danger)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* 删除供应商二次确认（兼容 409 Conflict 冲突槽位展示与 force=true 强制解绑删除） */}
      <ConfirmDialog
        open={Boolean(deletingProvider)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingProvider(null);
            setProviderDeleteConflict(null);
          }
        }}
        variant="danger"
        title={
          providerDeleteConflict
            ? '供应商正被槽位引用，确认强制删除？'
            : '确认删除供应商'
        }
        description={
          deletingProvider
            ? providerDeleteConflict
              ? providerDeleteConflict.message
              : `确定要删除供应商「${deletingProvider.display_name}」（${deletingProvider.id}）吗？此操作将级联删除其下所有模型且不可撤销。`
            : undefined
        }
        confirmText={
          providerDeleteConflict
            ? '强制解除槽位绑定并删除'
            : '确认删除'
        }
        loading={deleteProviderMutation.isPending}
        onConfirm={() => {
          if (deletingProvider) {
            deleteProviderMutation.mutate({
              providerId: deletingProvider.id,
              force: Boolean(providerDeleteConflict),
            });
          }
        }}
      >
        {providerDeleteConflict && (
          <div className="space-y-2.5 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/45 p-3 text-xs">
            <div className="font-medium text-[var(--danger)]">
              以下模型槽位正在引用该供应商下的模型（点击强制删除将自动解除这些槽位绑定）：
            </div>
            {providerDeleteConflict.slots.length > 0 ? (
              <ul className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
                {providerDeleteConflict.slots.map((slot, idx) => (
                  <li
                    key={`${slot.scope_id}-${slot.slot_name}-${slot.model_id ?? idx}`}
                    className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px]"
                  >
                    <span className="font-medium text-[var(--text-primary)]">
                      {formatConflictScopeLabel(slot.scope_id)} ·{' '}
                      {formatConflictSlotLabel(slot.slot_name)}
                    </span>
                    {slot.model_id && (
                      <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                        {slot.model_id}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[11px] text-[var(--text-secondary)]">
                存在活跃槽位引用，强制删除将一并清理相关槽位记录，随后请前往槽位配置重新指派模型。
              </p>
            )}
          </div>
        )}
      </ConfirmDialog>

      {/* 删除模型二次确认（兼容 409 Conflict 冲突槽位展示与 force=true 强制解绑删除） */}
      <ConfirmDialog
        open={Boolean(deletingModel)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingModel(null);
            setModelDeleteConflict(null);
          }
        }}
        variant="danger"
        title={
          modelDeleteConflict
            ? '模型正被槽位引用，确认强制删除？'
            : '确认删除模型'
        }
        description={
          deletingModel
            ? modelDeleteConflict
              ? modelDeleteConflict.message
              : `确定要移除已注册模型「${deletingModel.id}」吗？若模型正在被槽位引用，系统将提示冲突槽位清单。`
            : undefined
        }
        confirmText={
          modelDeleteConflict
            ? '强制解除槽位绑定并删除'
            : '确认删除'
        }
        loading={deleteModelMutation.isPending}
        onConfirm={() => {
          if (deletingModel) {
            deleteModelMutation.mutate({
              modelId: deletingModel.id,
              force: Boolean(modelDeleteConflict),
            });
          }
        }}
      >
        {modelDeleteConflict && (
          <div className="space-y-2.5 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/45 p-3 text-xs">
            <div className="font-medium text-[var(--danger)]">
              以下模型槽位正在引用此模型（点击强制删除将自动解除这些槽位绑定）：
            </div>
            {modelDeleteConflict.slots.length > 0 ? (
              <ul className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
                {modelDeleteConflict.slots.map((slot, idx) => (
                  <li
                    key={`${slot.scope_id}-${slot.slot_name}-${slot.model_id ?? idx}`}
                    className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px]"
                  >
                    <span className="font-medium text-[var(--text-primary)]">
                      {formatConflictScopeLabel(slot.scope_id)} ·{' '}
                      {formatConflictSlotLabel(slot.slot_name)}
                    </span>
                    {slot.model_id && (
                      <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                        {slot.model_id}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[11px] text-[var(--text-secondary)]">
                存在活跃槽位引用，强制删除将一并清理相关槽位记录，随后请重新分配模型。
              </p>
            )}
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}

// =============================================================================
// Tab 3：全局默认运行策略（React Hook Form + Zod）
// =============================================================================

const runtimeSettingsFormSchema = z.object({
  default_dream_cron: z
    .string()
    .trim()
    .min(1, '请输入 5 段标准 Cron 表达式（例如 0 2 * * *）')
    .refine(
      (val) => isStrictFivePartCron(val),
      '请输入合法的 5 段标准 Cron 表达式（分 时 日 月 周，例如 0 2 * * * 或 30 3 * * 1,4）',
    ),
  compact_ratio_percent: z
    .string()
    .trim()
    .min(1, '请输入上下文压缩比例（范围 0 < 比例 <= 100，建议 10–100%）')
    .refine((val) => /^\d+(\.\d+)?$/.test(val), '请输入有效的正数百分比（例如 90 或 85.5）')
    .refine((val) => {
      const n = Number(val);
      return Number.isFinite(n) && n > 0 && n <= 100;
    }, '压缩比例必须大于 0 且不超过 100%（建议设置在 10%–100% 之间）'),
  llm_timeout_seconds: z
    .string()
    .trim()
    .refine((val) => /^\d+$/.test(val), '请输入整数秒数（30–1800）')
    .refine((val) => {
      const n = Number(val);
      return Number.isInteger(n) && n >= 30 && n <= 1800;
    }, '模型单次请求超时需在 30 到 1800 秒之间'),
  state_agent_timeout_seconds: z
    .string()
    .trim()
    .refine((val) => /^\d+$/.test(val), '请输入整数秒数（15–600）')
    .refine((val) => {
      const n = Number(val);
      return Number.isInteger(n) && n >= 15 && n <= 600;
    }, '状态师结算超时需在 15 到 600 秒之间'),
});

type RuntimeSettingsFormValues = z.infer<typeof runtimeSettingsFormSchema>;

function ratioToPercentString(ratio: number | undefined | null): string {
  const safe =
    typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 && ratio <= 1
      ? ratio
      : 0.9;
  const pct = Number((safe * 100).toFixed(2));
  return String(pct);
}

function RuntimeSettingsTab({
  onDirtyChange,
}: {
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();

  const { data: runtimeSettings, isLoading } = useQuery({
    queryKey: queryKeys.runtimeSettings,
    queryFn: getRuntimeSettings,
    staleTime: 15_000,
  });

  const [dreamTime, setDreamTime] = useState('02:00');
  const [showRawCron, setShowRawCron] = useState(false);

  const {
    register,
    handleSubmit,
    reset,
    setValue,
    watch,
    formState: { errors, isDirty, isSubmitting },
  } = useForm<RuntimeSettingsFormValues>({
    resolver: zodResolver(runtimeSettingsFormSchema),
    mode: 'onBlur',
    reValidateMode: 'onChange',
    defaultValues: {
      default_dream_cron: '0 2 * * *',
      compact_ratio_percent: '90',
      llm_timeout_seconds: '300',
      state_agent_timeout_seconds: '120',
    },
  });

  // 向父弹窗同步未保存草稿状态，并在卸载时重置
  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  // 仅在表单未处于脏草稿态时用服务端最新数据同步表单，防止后台 refetch 冲掉用户草稿
  useEffect(() => {
    if (!runtimeSettings || isDirty) {
      return;
    }
    const cron = runtimeSettings.default_dream_cron || '0 2 * * *';
    const pctStr = ratioToPercentString(runtimeSettings.default_compact_ratio);
    const llmTimeoutStr = String(runtimeSettings.llm_timeout_seconds ?? 300);
    const stateTimeoutStr = String(runtimeSettings.state_agent_timeout_seconds ?? 120);
    reset({
      default_dream_cron: cron,
      compact_ratio_percent: pctStr,
      llm_timeout_seconds: llmTimeoutStr,
      state_agent_timeout_seconds: stateTimeoutStr,
    });
    setDreamTime(cronToTime(cron, '02:00'));
    if (!isStandardDailyCron(cron)) {
      setShowRawCron(true);
    }
  }, [runtimeSettings, isDirty, reset]);

  const watchedCron = watch('default_dream_cron');
  const watchedPercentText = watch('compact_ratio_percent');

  const isDailyCron = isStandardDailyCron(watchedCron);
  const parsedPercentNum = Number(watchedPercentText.trim());
  const isPercentFinitePositive =
    watchedPercentText.trim() !== '' &&
    Number.isFinite(parsedPercentNum) &&
    parsedPercentNum > 0 &&
    parsedPercentNum <= 100;
  const sliderValue = isPercentFinitePositive
    ? Math.min(100, Math.max(10, Math.round(parsedPercentNum)))
    : 90;
  const previewRatioText = isPercentFinitePositive
    ? (parsedPercentNum / 100).toFixed(4).replace(/\.?0+$/, '')
    : '--';
  const showLowRatioHint =
    isPercentFinitePositive && parsedPercentNum < 10;

  const saveMutation = useMutation({
    mutationFn: (values: RuntimeSettingsFormValues) => {
      const ratio = Number((Number(values.compact_ratio_percent.trim()) / 100).toFixed(4));
      return patchRuntimeSettings({
        default_dream_cron: values.default_dream_cron.trim(),
        default_compact_ratio: ratio,
        llm_timeout_seconds: Number.parseInt(values.llm_timeout_seconds.trim(), 10),
        state_agent_timeout_seconds: Number.parseInt(
          values.state_agent_timeout_seconds.trim(),
          10,
        ),
      });
    },
    onSuccess: (updated) => {
      const nextCron = updated.default_dream_cron || '0 2 * * *';
      const nextPctStr = ratioToPercentString(updated.default_compact_ratio);
      reset({
        default_dream_cron: nextCron,
        compact_ratio_percent: nextPctStr,
        llm_timeout_seconds: String(updated.llm_timeout_seconds ?? 300),
        state_agent_timeout_seconds: String(updated.state_agent_timeout_seconds ?? 120),
      });
      setDreamTime(cronToTime(nextCron, '02:00'));
      queryClient.setQueryData(queryKeys.runtimeSettings, updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.runtimeSettings });
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast.success('全局运行策略已保存，未覆写做梦时间的角色卡排期已同步更新');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存全局运行策略失败');
    },
  });

  const onSubmit = async (values: RuntimeSettingsFormValues) => {
    await saveMutation.mutateAsync(values);
  };

  if (isLoading) {
    return (
      <div className="space-y-4">
        <div className="h-36 animate-pulse rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]" />
        <div className="h-36 animate-pulse rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]" />
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-[var(--text-primary)]">
            全局默认运行策略
          </h3>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            作为全部角色卡的默认策略基准；可在单卡设置中对具体角色按需覆写。
          </p>
        </div>
        {isDirty && (
          <span className="rounded-full bg-[var(--warning-bg)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--warning)]">
            有未保存修改
          </span>
        )}
      </div>

      {/* 1. 全局默认每日做梦时间 */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
            <Clock className="h-4.5 w-4.5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold text-[var(--text-primary)]">
              全局默认每日做梦时间
            </div>
            <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
              系统将在每日指定时间自动唤醒记忆做梦任务，汇总对话日志并更新角色长期记忆档案。
            </p>

            <div className="mt-4 flex flex-wrap items-center gap-3">
              <div>
                <label
                  htmlFor="global-dream-time"
                  className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                >
                  每日执行时刻
                </label>
                <input
                  id="global-dream-time"
                  type="time"
                  value={dreamTime}
                  onChange={(e) => {
                    const nextTime = e.target.value;
                    setDreamTime(nextTime);
                    if (nextTime) {
                      setValue(
                        'default_dream_cron',
                        timeToCron(nextTime, watchedCron),
                        { shouldDirty: true, shouldValidate: true },
                      );
                    }
                  }}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
                />
              </div>

              <div className="min-w-[180px] flex-1">
                <div className="mb-1 text-xs font-medium text-[var(--text-secondary)]">
                  当前生效调度表达式
                </div>
                <div className="flex items-center gap-2">
                  <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 font-mono text-xs text-[var(--text-primary)]">
                    {watchedCron}
                  </span>
                  <span className="text-xs text-[var(--text-secondary)]">
                    {isDailyCron
                      ? `每日 ${dreamTime} 执行`
                      : '自定义 5 段 Cron 周期'}
                  </span>
                </div>
              </div>
            </div>

            <div className="mt-3">
              <button
                type="button"
                onClick={() => setShowRawCron((v) => !v)}
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent)] hover:underline"
              >
                {showRawCron ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                {showRawCron ? '收起高级 Cron 表达式' : '展开查看 / 自定义原始 5 段 Cron 表达式'}
              </button>

              {showRawCron && (
                <div className="mt-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                  <label
                    htmlFor="global-dream-raw-cron"
                    className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                  >
                    标准 5 段 Cron（分 时 日 月 周）
                  </label>
                  <input
                    id="global-dream-raw-cron"
                    type="text"
                    placeholder="0 2 * * *"
                    {...register('default_dream_cron', {
                      onChange: (e) => {
                        const val = String(e.target.value ?? '');
                        if (isStandardDailyCron(val)) {
                          setDreamTime(cronToTime(val, dreamTime));
                        }
                      },
                    })}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  {errors.default_dream_cron ? (
                    <p className="mt-1 text-xs text-[var(--danger)]">
                      {errors.default_dream_cron.message}
                    </p>
                  ) : (
                    <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                      示例：<code className="font-mono">0 2 * * *</code> 表示每天凌晨 02:00；
                      <code className="font-mono">30 3 * * 1,4</code> 表示每周一、四凌晨 03:30。
                    </p>
                  )}
                </div>
              )}
              {!showRawCron && errors.default_dream_cron && (
                <p className="mt-1.5 text-xs text-[var(--danger)]">
                  {errors.default_dream_cron.message}
                </p>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 2. 全局默认上下文压缩比例 */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
            <Layers className="h-4.5 w-4.5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-sm font-semibold text-[var(--text-primary)]">
                  全局默认上下文压缩比例
                </div>
                <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                  当对话上下文估算 Token 超过模型窗口的该比例时自动触发前情摘要压缩（后端允许范围 (0, 100]%，建议 10%–100%，默认 90%）。
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  inputMode="decimal"
                  {...register('compact_ratio_percent')}
                  aria-label="全局默认上下文压缩百分比"
                  placeholder="90"
                  className="w-20 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-right font-mono text-sm font-semibold text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  %（{previewRatioText}）
                </span>
              </div>
            </div>

            {errors.compact_ratio_percent && (
              <p className="mt-2 text-xs text-[var(--danger)]">
                {errors.compact_ratio_percent.message}
              </p>
            )}
            {!errors.compact_ratio_percent && showLowRatioHint && (
              <p className="mt-2 text-xs text-[var(--warning)]">
                提示：当前比例低于建议区间（10%–100%），可能导致对话非常频繁地触发上下文压缩。
              </p>
            )}

            <div className="mt-4">
              <input
                type="range"
                min={10}
                max={100}
                step={1}
                value={sliderValue}
                onChange={(e) => {
                  setValue('compact_ratio_percent', e.target.value, {
                    shouldDirty: true,
                    shouldValidate: true,
                  });
                }}
                aria-label="调整全局默认上下文压缩比例"
                className="h-1.5 w-full cursor-pointer accent-[var(--accent)]"
              />
              <div className="mt-1 flex justify-between text-[11px] text-[var(--text-secondary)]">
                <span>10%（建议下限）</span>
                <span>50%（省 Token）</span>
                <span>75%（平衡）</span>
                <span>90%（推荐默认）</span>
                <span>100%（极限）</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 3. 模型与状态师请求超时时长 */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
            <Clock className="h-4.5 w-4.5" />
          </div>
          <div className="min-w-0 flex-1 space-y-4">
            <div>
              <div className="text-sm font-semibold text-[var(--text-primary)]">
                模型与状态师请求超时时长
              </div>
              <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                当使用深度思考或响应较慢的模型时，可适当调高超时阈值，避免尚未思考完毕即提前超时中断（保存后立即生效）。
              </p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <label
                  htmlFor="global-llm-timeout"
                  className="block text-xs font-medium text-[var(--text-primary)]"
                >
                  模型单次请求超时（秒）
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="global-llm-timeout"
                    type="text"
                    inputMode="numeric"
                    {...register('llm_timeout_seconds')}
                    placeholder="300"
                    className="w-24 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1.5 font-mono text-sm font-semibold text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <span className="text-xs text-[var(--text-secondary)]">秒（30–1800）</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {[180, 300, 600, 900].map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      onClick={() =>
                        setValue('llm_timeout_seconds', String(sec), {
                          shouldDirty: true,
                          shouldValidate: true,
                        })
                      }
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {sec}s
                    </button>
                  ))}
                </div>
                {errors.llm_timeout_seconds && (
                  <p className="text-xs text-[var(--danger)]">
                    {errors.llm_timeout_seconds.message}
                  </p>
                )}
              </div>

              <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <label
                  htmlFor="global-state-timeout"
                  className="block text-xs font-medium text-[var(--text-primary)]"
                >
                  状态师结算超时（秒）
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="global-state-timeout"
                    type="text"
                    inputMode="numeric"
                    {...register('state_agent_timeout_seconds')}
                    placeholder="120"
                    className="w-24 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1.5 font-mono text-sm font-semibold text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <span className="text-xs text-[var(--text-secondary)]">秒（15–600）</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {[60, 120, 240, 360].map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      onClick={() =>
                        setValue('state_agent_timeout_seconds', String(sec), {
                          shouldDirty: true,
                          shouldValidate: true,
                        })
                      }
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {sec}s
                    </button>
                  ))}
                </div>
                {errors.state_agent_timeout_seconds && (
                  <p className="text-xs text-[var(--danger)]">
                    {errors.state_agent_timeout_seconds.message}
                  </p>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2">
        {isDirty && runtimeSettings && (
          <button
            type="button"
            disabled={isSubmitting || saveMutation.isPending}
            onClick={() => {
              const cron = runtimeSettings.default_dream_cron || '0 2 * * *';
              reset({
                default_dream_cron: cron,
                compact_ratio_percent: ratioToPercentString(
                  runtimeSettings.default_compact_ratio,
                ),
                llm_timeout_seconds: String(
                  runtimeSettings.llm_timeout_seconds ?? 300,
                ),
                state_agent_timeout_seconds: String(
                  runtimeSettings.state_agent_timeout_seconds ?? 120,
                ),
              });
              setDreamTime(cronToTime(cron, '02:00'));
            }}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            撤销更改
          </button>
        )}
        <button
          type="submit"
          disabled={!isDirty || isSubmitting || saveMutation.isPending}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
        >
          {isSubmitting || saveMutation.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          保存运行策略
        </button>
      </div>
    </form>
  );
}

// =============================================================================
// Tab 4：外观与连接
// =============================================================================

const THEME_CARDS: ReadonlyArray<{
  mode: ThemeMode;
  title: string;
  desc: string;
  icon: typeof Sun;
  previewBg: string;
  previewSidebar: string;
  previewLine: string;
}> = [
  {
    mode: 'light',
    title: '浅色（暖白）',
    desc: '柔和极简暖白画布，适合日间长时阅读',
    icon: Sun,
    previewBg: '#FFFFFF',
    previewSidebar: '#F0F4F9',
    previewLine: '#1A73E8',
  },
  {
    mode: 'dark',
    title: '深色（深灰护眼）',
    desc: '低眩光炭灰底色，减轻夜间对话视觉疲劳',
    icon: Moon,
    previewBg: '#131314',
    previewSidebar: '#1E1F20',
    previewLine: '#8AB4F8',
  },
  {
    mode: 'system',
    title: '跟随系统',
    desc: '自动同步操作系统深浅色外观偏好',
    icon: Monitor,
    previewBg: 'linear-gradient(135deg, #FFFFFF 50%, #131314 50%)',
    previewSidebar: 'linear-gradient(135deg, #F0F4F9 50%, #1E1F20 50%)',
    previewLine: '#1A73E8',
  },
];

const WS_STATUS_META: Record<
  WsConnectionStatus,
  { label: string; dotClass: string; badgeClass: string }
> = {
  connected: {
    label: '实时连接正常',
    dotClass: 'bg-[var(--success)]',
    badgeClass: 'bg-[var(--success-bg)] text-[var(--success)]',
  },
  connecting: {
    label: '正在建立连接',
    dotClass: 'bg-[var(--accent)] animate-pulse',
    badgeClass: 'bg-[var(--accent-soft)] text-[var(--accent)]',
  },
  reconnecting: {
    label: '断线重连中',
    dotClass: 'bg-[var(--warning)] animate-pulse',
    badgeClass: 'bg-[var(--warning-bg)] text-[var(--warning)]',
  },
  disconnected: {
    label: '已断开',
    dotClass: 'bg-[var(--danger)]',
    badgeClass: 'bg-[var(--danger-bg)] text-[var(--danger)]',
  },
};

function AppearanceAndConnectionTab({
  onDirtyChange,
}: {
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const theme = useUIStore((s) => s.theme);
  const resolvedTheme = useUIStore((s) => s.resolvedTheme);
  const setTheme = useUIStore((s) => s.setTheme);
  const closeGlobalSettings = useUIStore((s) => s.closeGlobalSettings);

  const wsStatus = useStreamStore((s) => s.wsStatus);

  const token = useAuthStore((s) => s.token);
  const authMode = useAuthStore((s) => s.authMode);
  const setToken = useAuthStore((s) => s.setToken);
  const clearToken = useAuthStore((s) => s.clearToken);

  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  const isOpenAuthMode = authMode === 'open';
  const originUrl =
    typeof window !== 'undefined' ? window.location.origin : '-';
  const wsMeta = WS_STATUS_META[wsStatus];

  const maskedToken = useMemo(() => {
    if (!token) {
      return isOpenAuthMode
        ? '未设置（当前服务未启用鉴权）'
        : '未设置（等待配置或自动探测中）';
    }
    if (token.length <= 8) {
      return `${token.slice(0, 2)}••••`;
    }
    return `${token.slice(0, 4)}••••••${token.slice(-4)}`;
  }, [token, isOpenAuthMode]);

  const handleSaveToken = async () => {
    const cleaned = tokenInput.trim();
    if (!cleaned) {
      toast.warning('请先输入新的访问 Token');
      return;
    }
    setVerifying(true);
    try {
      const ok = await verifyAuthToken(cleaned);
      if (!ok) {
        toast.error('令牌校验未通过（401），请核对服务端 RP_AUTH_TOKEN 配置');
        return;
      }
      setToken(cleaned);
      setTokenInput('');
      void queryClient.invalidateQueries();
      toast.success('访问 Token 校验通过并已保存到本地');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Token 校验请求失败');
    } finally {
      setVerifying(false);
    }
  };

  const handleConfirmClearToken = () => {
    setConfirmClearOpen(false);
    if (isOpenAuthMode) {
      // 免鉴权模式下仅清空本地缓存 Token，不关闭设置弹窗且不触发 AuthGate
      clearToken({ requireAuth: false });
      toast.info('已清除本地保存的 Token（当前服务未启用鉴权，无需重新验证）');
      return;
    }
    // 未知或令牌鉴权模式下交由 useAuthStore 自动探测（仅在后端返回 401 时切入 AuthGate）
    clearToken();
    if (authMode === 'token') {
      closeGlobalSettings();
    }
    toast.info('已清除本地访问令牌');
  };

  return (
    <div className="space-y-5">
      <div>
        <h3 className="text-base font-semibold text-[var(--text-primary)]">
          外观主题与服务连接
        </h3>
        <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
          内置精调浅色 / 深色双主题（不提供第三方自定义 CSS 注入），确保跨设备排版一致与安全。
        </p>
      </div>

      {/* 主题选择卡片 */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 sm:p-5">
        <div className="mb-3 flex items-center justify-between">
          <div className="text-sm font-semibold text-[var(--text-primary)]">
            界面外观
          </div>
          <span className="text-xs text-[var(--text-secondary)]">
            当前生效：{resolvedTheme === 'dark' ? '深色' : '浅色'}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {THEME_CARDS.map((card) => {
            const Icon = card.icon;
            const selected = theme === card.mode;
            return (
              <button
                key={card.mode}
                type="button"
                onClick={() => setTheme(card.mode)}
                className={cn(
                  'flex flex-col rounded-xl border p-3 text-left transition-all',
                  selected
                    ? 'border-[var(--accent)] bg-[var(--bg-surface)] ring-2 ring-[var(--accent)]/20'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]/50',
                )}
              >
                {/* 主题缩略示意图 */}
                <div
                  className="mb-3 flex h-14 w-full overflow-hidden rounded-lg border border-[var(--border-subtle)]"
                  style={{ background: card.previewBg }}
                >
                  <div
                    className="h-full w-1/3 border-r border-black/10"
                    style={{ background: card.previewSidebar }}
                  />
                  <div className="flex flex-1 flex-col justify-center gap-1.5 p-2">
                    <span
                      className="h-1.5 w-2/3 rounded-full"
                      style={{ backgroundColor: card.previewLine }}
                    />
                    <span className="h-1.5 w-4/5 rounded-full bg-gray-400/40" />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-1">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    <Icon className="h-3.5 w-3.5 text-[var(--accent)]" />
                    {card.title}
                  </span>
                  {selected && <Check className="h-4 w-4 text-[var(--accent)]" />}
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {card.desc}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* 同源连接状态 */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 sm:p-5">
        <div className="mb-3 text-sm font-semibold text-[var(--text-primary)]">
          同源服务连接状态
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
              <Globe className="h-3.5 w-3.5 text-[var(--accent)]" />
              当前直连服务地址
            </div>
            <div className="mt-1.5 truncate font-mono text-xs font-medium text-[var(--text-primary)]">
              {originUrl}
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
              {wsStatus === 'connected' ? (
                <Wifi className="h-3.5 w-3.5 text-[var(--success)]" />
              ) : (
                <WifiOff className="h-3.5 w-3.5 text-[var(--warning)]" />
              )}
              WebSocket 实时事件通道
            </div>
            <div className="mt-1.5">
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium',
                  wsMeta.badgeClass,
                )}
              >
                <span className={cn('h-1.5 w-1.5 rounded-full', wsMeta.dotClass)} />
                {wsMeta.label}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* 远程中转与移动设备配对 */}
      <RelayPairingCard onDirtyChange={onDirtyChange} />

      {/* 本地访问令牌管理 */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="h-4.5 w-4.5 text-[var(--accent)]" />
            <div className="text-sm font-semibold text-[var(--text-primary)]">
              本地访问令牌（Bearer Token）
            </div>
            {isOpenAuthMode ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--success-bg)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--success)]">
                当前服务未启用鉴权
              </span>
            ) : authMode === 'token' ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent)]">
                服务端已启用 Token 鉴权
              </span>
            ) : null}
          </div>
          <span className="font-mono text-xs text-[var(--text-secondary)]">
            {maskedToken}
          </span>
        </div>

        {isOpenAuthMode && (
          <div className="mt-2.5 rounded-xl border border-[color-mix(in_srgb,var(--success)_35%,var(--border-subtle))] bg-[var(--success-bg)]/45 px-3 py-2 text-xs leading-relaxed text-[var(--text-primary)]">
            当前服务未启用鉴权（服务端未设置 <code className="font-mono">RP_AUTH_TOKEN</code>），可直接免令牌访问全部功能；若后续后端开启鉴权，可在此提前配置或更新令牌。
          </div>
        )}

        <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
          仅存储于当前浏览器 localStorage。服务端开启 <code className="font-mono">RP_AUTH_TOKEN</code> 鉴权时，用于 REST API 与 WebSocket 身份认证。
        </p>

        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <div className="relative flex-1">
            <input
              type={showToken ? 'text' : 'password'}
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSaveToken();
                }
              }}
              placeholder={
                isOpenAuthMode
                  ? '当前服务免鉴权，可选填入 Token 备用'
                  : '输入新的访问 Token 并校验保存'
              }
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-2 pl-3 pr-10 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/20"
            />
            <button
              type="button"
              onClick={() => setShowToken((v) => !v)}
              aria-label={showToken ? '隐藏令牌' : '显示令牌'}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              {showToken ? (
                <EyeOff className="h-3.5 w-3.5" />
              ) : (
                <Eye className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
          <button
            type="button"
            disabled={verifying || !tokenInput.trim()}
            onClick={() => void handleSaveToken()}
            className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
          >
            {verifying ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
            校验并保存
          </button>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
          <span className="text-xs text-[var(--text-secondary)]">
            {isOpenAuthMode
              ? token
                ? '当前服务未启用鉴权，清除本地 Token 仅清理浏览器缓存，不会退出应用。'
                : '当前服务未启用鉴权且本地未存储 Token。'
              : '清除后将重新探测服务端鉴权状态；若服务端已启用鉴权则会弹出令牌验证门禁。'}
          </span>
          <button
            type="button"
            disabled={isOpenAuthMode && !token}
            onClick={() => setConfirmClearOpen(true)}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 px-3 py-1.5 text-xs font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger-bg)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <LogOut className="h-3.5 w-3.5" />
            清除本地 Token
          </button>
        </div>
      </div>

      <ConfirmDialog
        open={confirmClearOpen}
        onOpenChange={setConfirmClearOpen}
        variant="danger"
        title="确认清除本地访问令牌"
        description={
          isOpenAuthMode
            ? '当前服务未启用鉴权，清除后仅移除浏览器本地缓存的 Token，不会中断使用或切出应用界面。'
            : '清除后将移除浏览器本地保存的 Token；若服务端开启了鉴权，将自动切换至令牌验证界面要求重新输入。'
        }
        confirmText="确认清除"
        onConfirm={handleConfirmClearToken}
      />
    </div>
  );
}

// =============================================================================
// 全局设置主弹窗组件
// =============================================================================

/**
 * 全局设置弹窗：
 * - 桌面端：居中宽弹窗 + 左侧垂直 Tab 导航 + 右侧独立滚动区；
 * - 移动端（< 768px）：全屏弹窗 + 顶栏横向滑动 Tab。
 */
export function GlobalSettingsModal() {
  const open = useUIStore((s) => s.globalSettingsOpen);
  const activeTab = useUIStore((s) => s.globalSettingsTab);
  const openGlobalSettings = useUIStore((s) => s.openGlobalSettings);
  const closeGlobalSettings = useUIStore((s) => s.closeGlobalSettings);

  // 跟踪模型槽位 / 运行策略 / 置顶提示词 / 外观与连接 Tab 是否有未保存草稿，用于切换 Tab 或关闭弹窗时二次确认
  const [slotsDirty, setSlotsDirty] = useState(false);
  const [runtimeDirty, setRuntimeDirty] = useState(false);
  const [promptsDirty, setPromptsDirty] = useState(false);
  const [appearanceDirty, setAppearanceDirty] = useState(false);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<
    { type: 'close' } | { type: 'tab'; tab: GlobalSettingsTab } | null
  >(null);

  const desktopNavRef = useRef<HTMLElement | null>(null);
  const mobileNavRef = useRef<HTMLElement | null>(null);
  const contentScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      setSlotsDirty(false);
      setRuntimeDirty(false);
      setPromptsDirty(false);
      setAppearanceDirty(false);
      setPendingLeaveAction(null);
    }
  }, [open]);

  // 切换标签页或重新打开弹窗时，右侧内容区重置至顶部并确保当前激活导航项处于可见视野内
  useEffect(() => {
    if (!open) {
      return;
    }
    contentScrollRef.current?.scrollTo({ top: 0 });
    const rafId = window.requestAnimationFrame(() => {
      desktopNavRef.current
        ?.querySelector<HTMLElement>('[data-active="true"]')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      mobileNavRef.current
        ?.querySelector<HTMLElement>('[data-active="true"]')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [open, activeTab]);

  const hasCurrentTabDirty =
    (activeTab === 'slots' && slotsDirty) ||
    (activeTab === 'runtime' && runtimeDirty) ||
    (activeTab === 'prompts' && promptsDirty) ||
    (activeTab === 'appearance' && appearanceDirty);

  const leaveConfirmMeta =
    activeTab === 'slots'
      ? {
          title: '放弃未保存的模型槽位修改？',
          description:
            '当前「默认模型槽位」标签页存在尚未保存的草稿，离开后这些修改将丢失。',
        }
      : activeTab === 'prompts'
        ? {
            title: '放弃未保存的置顶提示词修改？',
            description:
              '当前「置顶提示词」标签页存在尚未保存的草稿，离开后这些修改将丢失。',
          }
        : activeTab === 'appearance'
          ? {
              title: '放弃未保存的远程中转配置修改？',
              description:
                '当前「外观与连接」标签页中的远程中转配置存在尚未保存的草稿，离开后这些修改将丢失。',
            }
          : {
              title: '放弃未保存的运行策略修改？',
              description:
                '当前「运行策略」标签页存在尚未保存的草稿，离开后这些修改将丢失。',
            };

  const requestClose = () => {
    if (hasCurrentTabDirty) {
      setPendingLeaveAction({ type: 'close' });
      return;
    }
    closeGlobalSettings();
  };

  const requestSwitchTab = (nextTab: GlobalSettingsTab) => {
    if (nextTab === activeTab) {
      return;
    }
    if (hasCurrentTabDirty) {
      setPendingLeaveAction({ type: 'tab', tab: nextTab });
      return;
    }
    openGlobalSettings(nextTab);
  };

  const handleConfirmDiscardDraft = () => {
    const action = pendingLeaveAction;
    setPendingLeaveAction(null);
    setSlotsDirty(false);
    setRuntimeDirty(false);
    setPromptsDirty(false);
    setAppearanceDirty(false);
    if (!action) {
      return;
    }
    if (action.type === 'close') {
      closeGlobalSettings();
    } else {
      openGlobalSettings(action.tab);
    }
  };

  return (
    <>
      <Dialog.Root
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            requestClose();
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/45 backdrop-blur-[1px]" />
          <Dialog.Content
            aria-describedby={undefined}
            className="fixed inset-0 z-[61] flex h-[100dvh] w-full flex-col overflow-hidden bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-floating)] focus:outline-none md:inset-auto md:left-1/2 md:top-1/2 md:h-[84vh] md:max-h-[780px] md:w-[92vw] md:max-w-5xl md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-2xl md:border md:border-[var(--border-subtle)]"
          >
            {/* 顶部标题栏 */}
            <div className="flex h-14 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-4 sm:px-5">
              <Dialog.Title className="text-base font-semibold text-[var(--text-primary)]">
                全局设置
              </Dialog.Title>
              <button
                type="button"
                onClick={requestClose}
                aria-label="关闭全局设置"
                className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4.5 w-4.5" />
              </button>
            </div>

            {/* 移动端顶栏横滑 Tab */}
            <nav
              ref={mobileNavRef}
              aria-label="全局设置导航"
              className="flex shrink-0 gap-1.5 overflow-x-auto overscroll-x-contain border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 md:hidden"
            >
              {NAV_TABS.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    data-active={isActive ? 'true' : 'false'}
                    onClick={() => requestSwitchTab(tab.id)}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors',
                      isActive
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {tab.shortLabel}
                  </button>
                );
              })}
            </nav>

            {/* 主体：桌面端左右分栏 / 移动端单栏 */}
            <div className="flex min-h-0 flex-1 overflow-hidden">
              {/* 桌面端左侧垂直导航（支持在较矮视口下独立纵向滑动） */}
              <nav
                ref={desktopNavRef}
                aria-label="全局设置导航"
                className="hidden min-h-0 w-[224px] shrink-0 flex-col gap-1 overflow-y-auto overscroll-contain border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/65 p-3 md:flex"
              >
                {NAV_TABS.map((tab) => {
                  const Icon = tab.icon;
                  const isActive = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      data-active={isActive ? 'true' : 'false'}
                      onClick={() => requestSwitchTab(tab.id)}
                      className={cn(
                        'flex w-full shrink-0 items-start gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors',
                        isActive
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <Icon className="mt-0.5 h-4 w-4 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-sm font-medium leading-tight">
                          {tab.label}
                        </div>
                        <div
                          className={cn(
                            'mt-0.5 line-clamp-2 text-[11px] leading-snug',
                            isActive
                              ? 'text-[var(--accent)]/85'
                              : 'text-[var(--text-secondary)]/85',
                          )}
                        >
                          {tab.description}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </nav>

              {/* 右侧独立滚动内容区 */}
              <div
                ref={contentScrollRef}
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 sm:px-6"
              >
                {activeTab === 'providers' && <ProvidersAndModelsTab />}

                {activeTab === 'slots' && (
                  <div className="space-y-4">
                    <div>
                      <h3 className="text-base font-semibold text-[var(--text-primary)]">
                        全局默认模型槽位
                      </h3>
                      <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                        所有未进行单卡覆写的角色卡将自动继承此处的 7 个模型槽位配置。
                      </p>
                    </div>
                    <ModelSlotSelector
                      mode="global"
                      scopeId={GLOBAL_SCOPE_ID}
                      onDirtyChange={setSlotsDirty}
                    />
                  </div>
                )}

                {activeTab === 'presets' && <StylePresetsTab />}

                {activeTab === 'prompts' && (
                  <AgentPinnedPromptsTab onDirtyChange={setPromptsDirty} />
                )}

                {activeTab === 'runtime' && (
                  <RuntimeSettingsTab onDirtyChange={setRuntimeDirty} />
                )}

                {activeTab === 'usage' && <UsageStatsTab />}

                {activeTab === 'backup' && <BackupMigrationTab />}

                {activeTab === 'appearance' && (
                  <AppearanceAndConnectionTab
                    onDirtyChange={setAppearanceDirty}
                  />
                )}
              </div>
            </div>

            {/* 弹窗底栏：补充安全区底部留白以适配移动端手势条 */}
            <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/70 pb-[env(safe-area-inset-bottom)]">
              <div className="flex items-center justify-between px-4 py-2.5 sm:px-6">
                <span
                  className={cn(
                    'text-[11px]',
                    hasCurrentTabDirty
                      ? 'font-medium text-[var(--warning)]'
                      : 'text-[var(--text-secondary)]',
                  )}
                >
                  {activeTab === 'slots' && slotsDirty
                    ? '默认模型槽位有未保存更改，请先点击上方「保存槽位配置」。'
                    : activeTab === 'runtime' && runtimeDirty
                      ? '运行策略有未保存更改，请记得点击保存。'
                      : activeTab === 'prompts' && promptsDirty
                        ? '置顶提示词有未保存更改，请记得点击保存。'
                        : activeTab === 'appearance' && appearanceDirty
                          ? '远程中转配置有未保存更改，请记得点击保存。'
                          : '配置变更将即时同步至本地运行池。'}
                </span>
                <button
                  type="button"
                  onClick={requestClose}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  关闭
                </button>
              </div>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 未保存草稿离开确认弹窗 */}
      <ConfirmDialog
        open={Boolean(pendingLeaveAction)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setPendingLeaveAction(null);
          }
        }}
        variant="danger"
        title={leaveConfirmMeta.title}
        description={leaveConfirmMeta.description}
        confirmText="放弃修改并离开"
        cancelText="继续编辑"
        onConfirm={handleConfirmDiscardDraft}
      />
    </>
  );
}
