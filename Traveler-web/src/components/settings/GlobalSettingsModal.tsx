import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import * as Switch from '@radix-ui/react-switch';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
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
import { verifyAuthToken } from '@/api/client';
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
import { ModelSlotSelector } from '@/components/settings/ModelSlotSelector';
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
    description: '管理全局 5 个角色分工的默认模型',
    icon: Cpu,
  },
  {
    id: 'runtime',
    label: '运行策略',
    shortLabel: '运行策略',
    description: '每日做梦时间与默认上下文压缩水位',
    icon: SlidersHorizontal,
  },
  {
    id: 'appearance',
    label: '外观与连接',
    shortLabel: '外观连接',
    description: '主题模式、服务连接状态与访问令牌',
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
    extra_headers_text: z.string().refine((val) => parseJsonObjectString(val).ok, {
      message: '自定义请求头必须为合法的 JSON 对象',
    }),
    compat_json_text: z.string().refine((val) => parseJsonObjectString(val).ok, {
      message: '兼容参数配置必须为合法的 JSON 对象',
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

  const onSubmit = async (values: ProviderFormValues) => {
    const extraRes = parseJsonObjectString(values.extra_headers_text);
    const compatRes = parseJsonObjectString(values.compat_json_text);
    if (!extraRes.ok || !compatRes.ok) {
      toast.error('高级 JSON 字段格式有误，请修正后保存');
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
          <div className="grid grid-cols-1 gap-3 border-t border-[var(--border-subtle)] p-3.5 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                自定义请求头（extra_headers JSON）
              </label>
              <textarea
                rows={4}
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
                兼容开关配置（compat_json JSON）
              </label>
              <textarea
                rows={4}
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

const modelFormSchema = z.object({
  provider_id: z.string().trim().min(1, '请选择所属供应商'),
  model_name: z.string().trim().min(1, '请输入上游模型名称'),
  id: z.string().trim().optional(),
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
  default_thinking_level: z.enum([
    'off',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ]),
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
          default_thinking_level: 'off',
          cache_retention: 'auto',
          json_output_mode: 'auto',
          input_price_per_m: 0,
          output_price_per_m: 0,
        },
  });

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
          </div>
        )}

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            上下文窗口（Tokens） <span className="text-[var(--danger)]">*</span>
          </label>
          <input
            type="number"
            min={1024}
            step={1024}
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
            step={512}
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
          <select
            {...register('default_thinking_level')}
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          >
            {MODEL_THINKING_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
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
            step={0.01}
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
            step={0.01}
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
  const [deletingModel, setDeletingModel] = useState<ModelRecord | null>(null);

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

  const deleteProviderMutation = useMutation({
    mutationFn: (providerId: string) => deleteProvider(providerId),
    onSuccess: () => {
      toast.success(`已删除供应商「${deletingProvider?.display_name ?? ''}」`);
      setDeletingProvider(null);
      refreshCatalog();
    },
    onError: (err) => {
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
    mutationFn: (modelId: string) => deleteModel(modelId),
    onSuccess: () => {
      toast.success(`已移除模型「${deletingModel?.model_name ?? ''}」`);
      setDeletingModel(null);
      refreshCatalog();
    },
    onError: (err) => {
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
                      }}
                      aria-label={`编辑供应商 ${provider.display_name}`}
                      className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Edit3 className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeletingProvider(provider)}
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
                              }}
                              aria-label={`编辑模型 ${model.model_name}`}
                              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeletingModel(model)}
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

      {/* 删除供应商二次确认 */}
      <ConfirmDialog
        open={Boolean(deletingProvider)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingProvider(null);
          }
        }}
        variant="danger"
        title="确认删除供应商"
        description={
          deletingProvider
            ? `确定要删除供应商「${deletingProvider.display_name}」（${deletingProvider.id}）吗？此操作不可撤销，依赖该供应商的模型槽位将无法正常调度。`
            : undefined
        }
        confirmText="确认删除"
        loading={deleteProviderMutation.isPending}
        onConfirm={() => {
          if (deletingProvider) {
            deleteProviderMutation.mutate(deletingProvider.id);
          }
        }}
      />

      {/* 删除模型二次确认 */}
      <ConfirmDialog
        open={Boolean(deletingModel)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingModel(null);
          }
        }}
        variant="danger"
        title="确认删除模型"
        description={
          deletingModel
            ? `确定要移除已注册模型「${deletingModel.id}」吗？若全局或单卡槽位正在使用此模型，请随后重新分配槽位。`
            : undefined
        }
        confirmText="确认删除"
        loading={deleteModelMutation.isPending}
        onConfirm={() => {
          if (deletingModel) {
            deleteModelMutation.mutate(deletingModel.id);
          }
        }}
      />
    </div>
  );
}

// =============================================================================
// Tab 3：全局默认运行策略
// =============================================================================

function RuntimeSettingsTab() {
  const queryClient = useQueryClient();

  const { data: runtimeSettings, isLoading } = useQuery({
    queryKey: queryKeys.runtimeSettings,
    queryFn: getRuntimeSettings,
    staleTime: 15_000,
  });

  const [dreamCron, setDreamCron] = useState('0 2 * * *');
  const [dreamTime, setDreamTime] = useState('02:00');
  const [showRawCron, setShowRawCron] = useState(false);
  const [compactRatioPercent, setCompactRatioPercent] = useState(90);

  useEffect(() => {
    if (!runtimeSettings) {
      return;
    }
    const cron = runtimeSettings.default_dream_cron || '0 2 * * *';
    setDreamCron(cron);
    setDreamTime(cronToTime(cron, '02:00'));
    if (!isStandardDailyCron(cron)) {
      setShowRawCron(true);
    }
    const pct = Math.round(
      Math.min(1, Math.max(0.5, runtimeSettings.default_compact_ratio || 0.9)) *
        100,
    );
    setCompactRatioPercent(pct);
  }, [runtimeSettings]);

  const isDailyCron = isStandardDailyCron(dreamCron);
  const isCronFormatValid = isBasicFivePartCron(dreamCron);

  const isDirty = useMemo(() => {
    if (!runtimeSettings) {
      return false;
    }
    const currentRatio = Number((compactRatioPercent / 100).toFixed(2));
    return (
      dreamCron.trim() !== runtimeSettings.default_dream_cron.trim() ||
      Math.abs(currentRatio - runtimeSettings.default_compact_ratio) > 0.004
    );
  }, [runtimeSettings, dreamCron, compactRatioPercent]);

  const saveMutation = useMutation({
    mutationFn: () =>
      patchRuntimeSettings({
        default_dream_cron: dreamCron.trim(),
        default_compact_ratio: Number((compactRatioPercent / 100).toFixed(2)),
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.runtimeSettings, updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.runtimeSettings });
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast.success('全局运行策略已保存，未覆写做梦时间的角色卡排期已同步更新');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存全局运行策略失败');
    },
  });

  if (isLoading) {
    return (
      <div className="space-y-4">
        <div className="h-36 animate-pulse rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]" />
        <div className="h-36 animate-pulse rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div>
        <h3 className="text-base font-semibold text-[var(--text-primary)]">
          全局默认运行策略
        </h3>
        <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
          作为全部角色卡的默认策略基准；可在单卡设置中对具体角色按需覆写。
        </p>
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
                      setDreamCron(timeToCron(nextTime, dreamCron));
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
                    {dreamCron}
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
                    value={dreamCron}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDreamCron(val);
                      if (isStandardDailyCron(val)) {
                        setDreamTime(cronToTime(val, dreamTime));
                      }
                    }}
                    placeholder="0 2 * * *"
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  {!isCronFormatValid ? (
                    <p className="mt-1 text-xs text-[var(--danger)]">
                      请输入由空格分隔的 5 段标准 Cron 表达式（例如 0 2 * * *）
                    </p>
                  ) : (
                    <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                      示例：<code className="font-mono">0 2 * * *</code> 表示每天凌晨 02:00；
                      <code className="font-mono">30 3 * * 1,4</code> 表示每周一、四凌晨 03:30。
                    </p>
                  )}
                </div>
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
                  当对话上下文估算 Token 超过模型窗口的该比例时自动触发前情摘要压缩（默认 90%）。
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min={50}
                  max={100}
                  step={1}
                  value={compactRatioPercent}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10);
                    if (!Number.isNaN(parsed)) {
                      setCompactRatioPercent(Math.min(100, Math.max(50, parsed)));
                    }
                  }}
                  aria-label="全局默认上下文压缩百分比"
                  className="w-16 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-right font-mono text-sm font-semibold text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  %（{(compactRatioPercent / 100).toFixed(2)}）
                </span>
              </div>
            </div>

            <div className="mt-4">
              <input
                type="range"
                min={50}
                max={100}
                step={1}
                value={compactRatioPercent}
                onChange={(e) =>
                  setCompactRatioPercent(Number.parseInt(e.target.value, 10))
                }
                aria-label="调整全局默认上下文压缩比例"
                className="h-1.5 w-full cursor-pointer accent-[var(--accent)]"
              />
              <div className="mt-1 flex justify-between text-[11px] text-[var(--text-secondary)]">
                <span>50%（激进省 Token）</span>
                <span>75%（平衡）</span>
                <span>90%（推荐默认）</span>
                <span>100%（极限窗口）</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={!isDirty || !isCronFormatValid || saveMutation.isPending}
          onClick={() => saveMutation.mutate()}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
        >
          {saveMutation.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          保存运行策略
        </button>
      </div>
    </div>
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

function AppearanceAndConnectionTab() {
  const queryClient = useQueryClient();
  const theme = useUIStore((s) => s.theme);
  const resolvedTheme = useUIStore((s) => s.resolvedTheme);
  const setTheme = useUIStore((s) => s.setTheme);
  const closeGlobalSettings = useUIStore((s) => s.closeGlobalSettings);

  const wsStatus = useStreamStore((s) => s.wsStatus);

  const token = useAuthStore((s) => s.token);
  const setToken = useAuthStore((s) => s.setToken);
  const clearToken = useAuthStore((s) => s.clearToken);

  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  const originUrl =
    typeof window !== 'undefined' ? window.location.origin : '-';
  const wsMeta = WS_STATUS_META[wsStatus];

  const maskedToken = useMemo(() => {
    if (!token) {
      return '未设置（本地免鉴权或等待配置）';
    }
    if (token.length <= 8) {
      return `${token.slice(0, 2)}••••`;
    }
    return `${token.slice(0, 4)}••••••${token.slice(-4)}`;
  }, [token]);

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
    closeGlobalSettings();
    clearToken();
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

      {/* 本地访问令牌管理 */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4.5 w-4.5 text-[var(--accent)]" />
            <div className="text-sm font-semibold text-[var(--text-primary)]">
              本地访问令牌（Bearer Token）
            </div>
          </div>
          <span className="font-mono text-xs text-[var(--text-secondary)]">
            {maskedToken}
          </span>
        </div>
        <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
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
              placeholder="输入新的访问 Token 并校验保存"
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

        <div className="mt-4 flex items-center justify-between border-t border-[var(--border-subtle)] pt-3">
          <span className="text-xs text-[var(--text-secondary)]">
            清除后将退出当前浏览器鉴权态并弹出令牌验证门禁。
          </span>
          <button
            type="button"
            onClick={() => setConfirmClearOpen(true)}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 px-3 py-1.5 text-xs font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger-bg)]"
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
        description="清除后将断开当前鉴权状态并切换至令牌验证界面。若后端开启了鉴权，需要重新输入 Token 方可访问。"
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

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          closeGlobalSettings();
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
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="关闭全局设置"
                className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4.5 w-4.5" />
              </button>
            </Dialog.Close>
          </div>

          {/* 移动端顶栏横滑 Tab */}
          <nav
            aria-label="全局设置导航"
            className="flex shrink-0 gap-1.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 md:hidden"
          >
            {NAV_TABS.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => openGlobalSettings(tab.id)}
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
            {/* 桌面端左侧垂直导航 */}
            <nav
              aria-label="全局设置导航"
              className="hidden w-[224px] shrink-0 flex-col gap-1 border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/65 p-3 md:flex"
            >
              {NAV_TABS.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => openGlobalSettings(tab.id)}
                    className={cn(
                      'flex w-full items-start gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors',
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
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
              {activeTab === 'providers' && <ProvidersAndModelsTab />}

              {activeTab === 'slots' && (
                <div className="space-y-4">
                  <div>
                    <h3 className="text-base font-semibold text-[var(--text-primary)]">
                      全局默认模型槽位
                    </h3>
                    <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                      所有未进行单卡覆写的角色卡将自动继承此处的 5 个模型槽位配置。
                    </p>
                  </div>
                  <ModelSlotSelector mode="global" scopeId={GLOBAL_SCOPE_ID} />
                </div>
              )}

              {activeTab === 'runtime' && <RuntimeSettingsTab />}

              {activeTab === 'appearance' && <AppearanceAndConnectionTab />}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
