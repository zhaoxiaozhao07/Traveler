/**
 * 新增 / 编辑模型供应商底部抽屉（ProviderEditorSheet）。
 * 100% 对齐 Traveler-web/src/components/settings/GlobalSettingsModal.tsx 中的供应商表单与 compat_json 双向同步矩阵。
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Save,
} from 'lucide-react-native';
import { createProvider, patchProvider } from '@/api/endpoints';
import {
  GLOBAL_SCOPE_ID,
  type ApiType,
  type ProviderCreateRequest,
  type ProviderPatchRequest,
  type ProviderSafeRecord,
} from '@/api/types';
import { toast } from '@/components/common';
import {
  BottomSheetModal,
  FormField,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
  SwitchRow,
} from '@/components/ui';
import { safeJsonStringify } from '@/lib/utils';
import { useTheme } from '@/theme';
import { ApiError } from '@/transport/types';

// =============================================================================
// 协议元数据、409 冲突解析工具与 compat_json 矩阵定义（供全局设置页复用）
// =============================================================================

export const API_TYPE_META: Record<
  ApiType,
  { label: string; shortLabel: string; defaultUrl: string; desc: string }
> = {
  'openai-completions': {
    label: 'OpenAI Chat Completions',
    shortLabel: 'OpenAI Completions',
    defaultUrl: 'https://api.openai.com/v1',
    desc: '兼容 OpenAI / DeepSeek / OpenRouter / 本地 vLLM 等标准接口',
  },
  'openai-responses': {
    label: 'OpenAI Responses API',
    shortLabel: 'OpenAI Responses',
    defaultUrl: 'https://api.openai.com/v1',
    desc: '支持 OpenAI 新版 Responses 协议与推理签名透传',
  },
  'anthropic-messages': {
    label: 'Anthropic Messages API',
    shortLabel: 'Anthropic Messages',
    defaultUrl: 'https://api.anthropic.com',
    desc: '适用于 Claude 系列模型，原生支持 Prompt 缓存与扩展思考',
  },
  'google-genai': {
    label: 'Google Gemini API',
    shortLabel: 'Google Gemini',
    defaultUrl: 'https://generativelanguage.googleapis.com/v1beta',
    desc: '适用于 Gemini 系列原生接口，支持大上下文与多模态理解',
  },
};

export interface ConflictingSlotItem {
  scope_id: string;
  slot_name: string;
  model_id?: string;
}

export interface DeleteConflictDetail {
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
 * 从删除供应商/模型触发的 409 Conflict ApiError 中提取冲突槽位清单。
 */
export function extractDeleteConflict(err: unknown): DeleteConflictDetail | null {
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

export function formatConflictScopeLabel(scopeId: string): string {
  return scopeId === GLOBAL_SCOPE_ID ? '全局默认槽位' : `角色卡 ${scopeId}`;
}

export function formatConflictSlotLabel(slotName: string): string {
  return SLOT_NAME_LABELS[slotName] ?? slotName;
}

type TriStateBoolValue = 'unset' | 'true' | 'false';

interface CompatBoolFieldMeta {
  key: string;
  label: string;
  description: string;
}

interface CompatSelectFieldMeta {
  key: string;
  label: string;
  description: string;
  options: ReadonlyArray<{ value: string; label: string }>;
}

const OPENAI_COMPAT_BOOL_FIELDS: ReadonlyArray<CompatBoolFieldMeta> = [
  {
    key: 'supports_developer_role',
    label: 'supports_developer_role',
    description: '支持 developer 角色（关闭则降级为 system）',
  },
  {
    key: 'supports_reasoning_effort',
    label: 'supports_reasoning_effort',
    description: '支持 reasoning_effort 调节思考强度',
  },
  {
    key: 'supports_stream_usage',
    label: 'supports_stream_usage',
    description: '流式响应支持 stream_options.include_usage',
  },
  {
    key: 'supports_store',
    label: 'supports_store',
    description: '支持传递 store 参数（部分兼容中转不识别）',
  },
  {
    key: 'requires_tool_result_name',
    label: 'requires_tool_result_name',
    description: 'tool 角色消息要求显式附带 name 字段',
  },
];

const OPENAI_COMPAT_SELECT_FIELDS: ReadonlyArray<CompatSelectFieldMeta> = [
  {
    key: 'max_tokens_field',
    label: 'max_tokens_field',
    description: '输出上限字段名',
    options: [
      { value: '', label: '自动' },
      { value: 'max_completion_tokens', label: 'max_completion_tokens' },
      { value: 'max_tokens', label: 'max_tokens' },
    ],
  },
  {
    key: 'tool_call_id_format',
    label: 'tool_call_id_format',
    description: '工具调用 ID 规范化格式',
    options: [
      { value: '', label: '默认' },
      { value: 'default', label: 'default' },
      { value: 'openai_40', label: 'openai_40' },
      { value: 'alnum_64', label: 'alnum_64' },
    ],
  },
  {
    key: 'thinking_format',
    label: 'thinking_format',
    description: '思考参数编码协议',
    options: [
      { value: '', label: '自动' },
      { value: 'openai', label: 'openai' },
      { value: 'openrouter', label: 'openrouter' },
      { value: 'deepseek', label: 'deepseek' },
      { value: 'zai', label: 'zai' },
      { value: 'qwen', label: 'qwen' },
      { value: 'together', label: 'together' },
    ],
  },
];

const OPENAI_RESPONSES_BOOL_FIELDS: ReadonlyArray<CompatBoolFieldMeta> = [
  {
    key: 'supports_developer_role',
    label: 'supports_developer_role',
    description: '支持 developer 角色指令',
  },
  {
    key: 'supports_store',
    label: 'supports_store',
    description: '支持 Responses API store 字段',
  },
  {
    key: 'supports_long_cache_retention',
    label: 'supports_long_cache_retention',
    description: '支持长时 Prompt 缓存保留策略',
  },
];

const ANTHROPIC_BOOL_FIELDS: ReadonlyArray<CompatBoolFieldMeta> = [
  {
    key: 'supports_cache_control_on_tools',
    label: 'supports_cache_control_on_tools',
    description: '支持工具定义附带 cache_control 断点',
  },
  {
    key: 'supports_long_cache_retention',
    label: 'supports_long_cache_retention',
    description: '支持 1 小时扩展缓存周期',
  },
  {
    key: 'interleaved_thinking',
    label: 'interleaved_thinking',
    description: '允许工具调用与思考交错输出',
  },
  {
    key: 'supports_native_json_schema',
    label: 'supports_native_json_schema',
    description: '支持原生 JSON Schema 结构化输出',
  },
];

const GOOGLE_BOOL_FIELDS: ReadonlyArray<CompatBoolFieldMeta> = [
  {
    key: 'supports_thinking_level',
    label: 'supports_thinking_level',
    description: '支持思考档位参数（thinking_level）',
  },
  {
    key: 'supports_strict_mode',
    label: 'supports_strict_mode',
    description: '支持严格结构化 Schema 模式',
  },
  {
    key: 'requires_tool_call_id',
    label: 'requires_tool_call_id',
    description: '函数响应要求显式携带工具调用 ID',
  },
];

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

export interface ProviderEditorSheetProps {
  visible: boolean;
  editingProvider: ProviderSafeRecord | null;
  onClose: () => void;
  onSaved: (provider: ProviderSafeRecord) => void;
}

export function ProviderEditorSheet({
  visible,
  editingProvider,
  onClose,
  onSaved,
}: ProviderEditorSheetProps) {
  const { colors, radii } = useTheme();
  const isEdit = Boolean(editingProvider);

  const [id, setId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [apiType, setApiType] = useState<ApiType>('openai-completions');
  const [baseUrl, setBaseUrl] = useState(API_TYPE_META['openai-completions'].defaultUrl);
  const [apiKey, setApiKey] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [extraHeadersText, setExtraHeadersText] = useState('{}');
  const [compatJsonText, setCompatJsonText] = useState('{}');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!visible) {
      return;
    }
    setErrors({});
    if (editingProvider) {
      setId(editingProvider.id);
      setDisplayName(editingProvider.display_name);
      setApiType(editingProvider.api_type);
      setBaseUrl(editingProvider.base_url);
      setApiKey('');
      setEnabled(editingProvider.enabled);
      const hasExtra = Object.keys(editingProvider.extra_headers ?? {}).length > 0;
      const hasCompat = Object.keys(editingProvider.compat_json ?? {}).length > 0;
      setExtraHeadersText(
        hasExtra ? safeJsonStringify(editingProvider.extra_headers, 2) : '{}',
      );
      setCompatJsonText(
        hasCompat ? safeJsonStringify(editingProvider.compat_json, 2) : '{}',
      );
      setShowAdvanced(hasExtra || hasCompat);
    } else {
      setId('');
      setDisplayName('');
      setApiType('openai-completions');
      setBaseUrl(API_TYPE_META['openai-completions'].defaultUrl);
      setApiKey('');
      setEnabled(true);
      setExtraHeadersText('{}');
      setCompatJsonText('{}');
      setShowAdvanced(false);
    }
  }, [visible, editingProvider]);

  const parsedCompat = useMemo(
    () => parseJsonObjectString(compatJsonText),
    [compatJsonText],
  );
  const compatObj = parsedCompat.ok ? parsedCompat.value : {};

  const updateCompatField = (key: string, nextValue: unknown) => {
    const current = parseJsonObjectString(compatJsonText);
    if (!current.ok) {
      toast.warn('当前 compat_json 存在语法错误，请先修正后再切换可视化开关');
      return;
    }
    const nextObj: Record<string, unknown> = { ...current.value };
    if (nextValue === undefined || nextValue === '') {
      delete nextObj[key];
    } else {
      nextObj[key] = nextValue;
    }
    setCompatJsonText(
      Object.keys(nextObj).length > 0 ? safeJsonStringify(nextObj, 2) : '{}',
    );
  };

  const handleSelectApiType = (nextType: ApiType) => {
    const prevDefault = API_TYPE_META[apiType].defaultUrl;
    setApiType(nextType);
    if (!isEdit && (!baseUrl.trim() || baseUrl.trim() === prevDefault)) {
      setBaseUrl(API_TYPE_META[nextType].defaultUrl);
    }
  };

  const handleSubmit = async () => {
    const nextErrors: Record<string, string> = {};
    const trimmedId = id.trim();
    const trimmedName = displayName.trim();
    const trimmedUrl = baseUrl.trim();
    const trimmedKey = apiKey.trim();

    if (!isEdit) {
      if (!trimmedId) {
        nextErrors.id = '请输入供应商标识 ID';
      } else if (trimmedId.length > 64) {
        nextErrors.id = '供应商 ID 不能超过 64 个字符';
      } else if (!/^[a-zA-Z0-9._-]+$/.test(trimmedId)) {
        nextErrors.id = '仅支持字母、数字、点号、下划线与连字符';
      }
    }
    if (!trimmedName) {
      nextErrors.displayName = '请输入显示名称';
    }
    if (!trimmedUrl) {
      nextErrors.baseUrl = '请输入接口 Base URL';
    } else if (!/^https?:\/\/.+/i.test(trimmedUrl)) {
      nextErrors.baseUrl = 'Base URL 必须以 http:// 或 https:// 开头';
    }
    if (!isEdit && !trimmedKey) {
      nextErrors.apiKey = '新增供应商时必须填写 API Key（支持明文或 env:VAR_NAME）';
    }

    const extraRes = parseExtraHeadersObjectString(extraHeadersText);
    if (!extraRes.ok) {
      nextErrors.extraHeaders = extraRes.error;
    }
    const compatRes = parseJsonObjectString(compatJsonText);
    if (!compatRes.ok) {
      nextErrors.compatJson = compatRes.error;
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      if (nextErrors.extraHeaders || nextErrors.compatJson) {
        setShowAdvanced(true);
      }
      toast.warn('请检查表单校验提示后重试');
      return;
    }

    setErrors({});
    setSubmitting(true);
    try {
      let saved: ProviderSafeRecord;
      if (isEdit && editingProvider) {
        const body: ProviderPatchRequest = {
          display_name: trimmedName,
          api_type: apiType,
          base_url: trimmedUrl,
          extra_headers: extraRes.ok ? extraRes.value : {},
          compat_json: compatRes.ok ? compatRes.value : {},
          enabled,
        };
        if (trimmedKey) {
          body.api_key = trimmedKey;
        }
        saved = await patchProvider(editingProvider.id, body);
        toast.success(`已更新供应商「${trimmedName}」`);
      } else {
        const body: ProviderCreateRequest = {
          id: trimmedId,
          display_name: trimmedName,
          api_type: apiType,
          base_url: trimmedUrl,
          api_key: trimmedKey,
          extra_headers: extraRes.ok ? extraRes.value : {},
          compat_json: compatRes.ok ? compatRes.value : {},
          enabled,
        };
        saved = await createProvider(body);
        toast.success(`已新增供应商「${trimmedName}」`);
      }
      onSaved(saved);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存供应商失败');
    } finally {
      setSubmitting(false);
    }
  };

  const activeBoolFields =
    apiType === 'openai-completions'
      ? OPENAI_COMPAT_BOOL_FIELDS
      : apiType === 'openai-responses'
        ? OPENAI_RESPONSES_BOOL_FIELDS
        : apiType === 'anthropic-messages'
          ? ANTHROPIC_BOOL_FIELDS
          : GOOGLE_BOOL_FIELDS;

  const currentReasoningField =
    typeof compatObj.reasoning_content_field === 'string'
      ? compatObj.reasoning_content_field
      : '';

  return (
    <BottomSheetModal
      visible={visible}
      onClose={onClose}
      title={isEdit ? `编辑供应商：${editingProvider?.display_name}` : '新增模型供应商'}
      subtitle="明文 API Key 由后端自动 Fernet 加密存储，也可使用 env:VAR_NAME"
      maxHeightRatio={0.92}
      testID="provider-editor-sheet"
      footer={
        <View style={styles.footerRow}>
          <PrimaryButton
            label="取消"
            variant="secondary"
            size="md"
            disabled={submitting}
            onPress={onClose}
            style={{ flex: 1 }}
          />
          <PrimaryButton
            testID="provider-save-btn"
            label={isEdit ? '保存修改' : '确认添加'}
            variant="primary"
            size="md"
            loading={submitting}
            icon={<Save size={16} color={colors.primaryFg} />}
            onPress={() => void handleSubmit()}
            style={{ flex: 2 }}
          />
        </View>
      }
    >
      <View style={styles.formBody}>
        <FormField
          testID="provider-id-input"
          label="供应商 ID"
          required={!isEdit}
          editable={!isEdit}
          monospace
          autoCapitalize="none"
          autoCorrect={false}
          value={id}
          onChangeText={setId}
          placeholder="例如 openai / deepseek / claude"
          error={errors.id}
        />

        <FormField
          testID="provider-name-input"
          label="显示名称"
          required
          value={displayName}
          onChangeText={setDisplayName}
          placeholder="例如 DeepSeek 官方 / Claude 中转"
          error={errors.displayName}
        />

        {/* 4 类协议选择器 */}
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>
            接口协议（api_type）<Text style={{ color: colors.danger }}> *</Text>
          </Text>
          <View style={styles.protocolGrid}>
            {(Object.keys(API_TYPE_META) as ApiType[]).map((type) => {
              const active = apiType === type;
              return (
                <Pressable
                  key={type}
                  testID={`provider-protocol-${type}`}
                  onPress={() => handleSelectApiType(type)}
                  style={[
                    styles.protocolCard,
                    {
                      backgroundColor: active
                        ? colors.accentSoft
                        : colors.card,
                      borderColor: active ? colors.accent : colors.border,
                      borderRadius: radii.md,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: '600',
                      color: active ? colors.accent : colors.foreground,
                    }}
                  >
                    {API_TYPE_META[type].shortLabel}
                  </Text>
                  <Text
                    style={{
                      marginTop: 2,
                      fontSize: 11,
                      fontFamily: 'monospace',
                      color: colors.foregroundMuted,
                    }}
                  >
                    {type}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text
            style={{
              marginTop: 6,
              fontSize: 12,
              lineHeight: 17,
              color: colors.foregroundMuted,
            }}
          >
            {API_TYPE_META[apiType].desc}
          </Text>
        </View>

        <FormField
          testID="provider-url-input"
          label="Base URL"
          required
          monospace
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          value={baseUrl}
          onChangeText={setBaseUrl}
          placeholder="https://api.openai.com/v1"
          error={errors.baseUrl}
        />

        <FormField
          testID="provider-key-input"
          label="API Key"
          required={!isEdit}
          monospace
          passwordToggle
          autoCapitalize="none"
          autoCorrect={false}
          value={apiKey}
          onChangeText={setApiKey}
          placeholder={
            isEdit
              ? '留空保持原有密钥不变；填入新值将覆盖'
              : '输入明文密钥或 env:OPENAI_API_KEY'
          }
          hint={
            isEdit && editingProvider?.api_key_hint
              ? `当前存储：${editingProvider.api_key_hint}`
              : undefined
          }
          error={errors.apiKey}
        />

        <SurfaceCard variant="card" padded={false} style={{ paddingHorizontal: 12 }}>
          <SwitchRow
            testID="provider-enabled-switch"
            title="启用该供应商"
            description="停用后其下模型将不再被调度使用，但保留配置记录"
            value={enabled}
            onValueChange={setEnabled}
          />
        </SurfaceCard>

        {/* 高级折叠区：compat_json 可视化开关 + extra_headers & compat_json JSON */}
        <SurfaceCard variant="card" padded={false}>
          <Pressable
            testID="provider-advanced-toggle"
            onPress={() => setShowAdvanced((v) => !v)}
            style={styles.advancedHeader}
          >
            <Text
              style={{
                flex: 1,
                fontSize: 13,
                fontWeight: '600',
                color: colors.foreground,
              }}
            >
              高级参数（extra_headers / compat_json 兼容开关）
            </Text>
            {showAdvanced ? (
              <ChevronDown size={16} color={colors.foregroundMuted} />
            ) : (
              <ChevronRight size={16} color={colors.foregroundMuted} />
            )}
          </Pressable>

          {showAdvanced ? (
            <View
              style={[
                styles.advancedBody,
                { borderTopColor: colors.borderSubtle },
              ]}
            >
              {/* 兼容开关可视化矩阵 */}
              <View style={styles.compatHeaderRow}>
                <Text
                  style={{
                    fontSize: 12.5,
                    fontWeight: '600',
                    color: colors.foreground,
                  }}
                >
                  兼容开关矩阵（与下方 JSON 双向同步）
                </Text>
                {!parsedCompat.ok ? (
                  <PillBadge
                    label="JSON 语法有误"
                    tone="danger"
                    icon={<AlertTriangle size={11} color={colors.danger} />}
                  />
                ) : null}
              </View>

              {activeBoolFields.map((field) => {
                const currentVal = readTriStateBool(compatObj, field.key);
                return (
                  <View
                    key={field.key}
                    style={[
                      styles.triRow,
                      {
                        backgroundColor: colors.background,
                        borderColor: colors.border,
                        borderRadius: radii.md,
                      },
                    ]}
                  >
                    <View style={{ flex: 1 }}>
                      <Text
                        style={{
                          fontSize: 12,
                          fontFamily: 'monospace',
                          fontWeight: '600',
                          color: colors.foreground,
                        }}
                      >
                        {field.label}
                      </Text>
                      <Text
                        style={{
                          marginTop: 2,
                          fontSize: 11,
                          color: colors.foregroundMuted,
                        }}
                      >
                        {field.description}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.triTrack,
                        {
                          backgroundColor: colors.sidebar,
                          borderColor: colors.borderSubtle,
                          borderRadius: radii.sm,
                        },
                      ]}
                    >
                      {(
                        [
                          { val: 'unset', label: '默认' },
                          { val: 'true', label: '开' },
                          { val: 'false', label: '关' },
                        ] as const
                      ).map((opt) => {
                        const active = currentVal === opt.val;
                        return (
                          <Pressable
                            key={opt.val}
                            disabled={!parsedCompat.ok}
                            onPress={() =>
                              updateCompatField(
                                field.key,
                                opt.val === 'unset'
                                  ? undefined
                                  : opt.val === 'true',
                              )
                            }
                            style={[
                              styles.triItem,
                              {
                                backgroundColor: active
                                  ? opt.val === 'true'
                                    ? colors.accent
                                    : opt.val === 'false'
                                      ? colors.dangerSoft
                                      : colors.background
                                  : 'transparent',
                                borderRadius: radii.xs,
                              },
                            ]}
                          >
                            <Text
                              style={{
                                fontSize: 11,
                                fontWeight: '600',
                                color: active
                                  ? opt.val === 'true'
                                    ? '#FFFFFF'
                                    : opt.val === 'false'
                                      ? colors.danger
                                      : colors.foreground
                                  : colors.foregroundMuted,
                              }}
                            >
                              {opt.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                );
              })}

              {apiType === 'openai-completions' ? (
                <>
                  {OPENAI_COMPAT_SELECT_FIELDS.map((field) => {
                    const currentVal =
                      typeof compatObj[field.key] === 'string'
                        ? (compatObj[field.key] as string)
                        : '';
                    return (
                      <View key={field.key} style={{ gap: 6 }}>
                        <Text
                          style={{
                            fontSize: 12,
                            fontFamily: 'monospace',
                            fontWeight: '600',
                            color: colors.foreground,
                          }}
                        >
                          {field.label}
                        </Text>
                        <ScrollView
                          horizontal
                          showsHorizontalScrollIndicator={false}
                          contentContainerStyle={{ gap: 6 }}
                        >
                          {field.options.map((opt) => {
                            const active = currentVal === opt.value;
                            return (
                              <Pressable
                                key={opt.value || '__unset'}
                                disabled={!parsedCompat.ok}
                                onPress={() =>
                                  updateCompatField(field.key, opt.value)
                                }
                                style={[
                                  styles.chipBtn,
                                  {
                                    backgroundColor: active
                                      ? colors.accentSoft
                                      : colors.background,
                                    borderColor: active
                                      ? colors.accent
                                      : colors.border,
                                    borderRadius: radii.pill,
                                  },
                                ]}
                              >
                                <Text
                                  style={{
                                    fontSize: 11.5,
                                    fontFamily: opt.value
                                      ? 'monospace'
                                      : undefined,
                                    fontWeight: active ? '600' : '500',
                                    color: active
                                      ? colors.accent
                                      : colors.foregroundMuted,
                                  }}
                                >
                                  {opt.label}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </ScrollView>
                      </View>
                    );
                  })}

                  <FormField
                    label="reasoning_content_field"
                    monospace
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={parsedCompat.ok}
                    value={currentReasoningField}
                    onChangeText={(text) =>
                      updateCompatField('reasoning_content_field', text.trim())
                    }
                    placeholder="留空自动识别，例如 reasoning_content / reasoning"
                  />
                </>
              ) : null}

              <FormField
                label="自定义请求头（extra_headers JSON）"
                monospace
                multiline
                autoCapitalize="none"
                autoCorrect={false}
                value={extraHeadersText}
                onChangeText={setExtraHeadersText}
                placeholder='{"HTTP-Referer": "https://example.com"}'
                hint="所有值须为字符串或 null"
                error={errors.extraHeaders}
              />

              <FormField
                label="高级兼容 JSON（compat_json）"
                monospace
                multiline
                autoCapitalize="none"
                autoCorrect={false}
                value={compatJsonText}
                onChangeText={setCompatJsonText}
                placeholder='{"supports_developer_role": false}'
                hint="与上方可视化开关双向同步，未列出的自定义键将完整保留"
                error={errors.compatJson}
              />
            </View>
          ) : null}
        </SurfaceCard>
      </View>
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  formBody: {
    gap: 14,
    paddingBottom: 16,
  },
  sectionBlock: {
    gap: 6,
  },
  sectionLabel: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  protocolGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  protocolCard: {
    width: '48.5%',
    borderWidth: 1,
    padding: 10,
  },
  advancedHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 8,
  },
  advancedBody: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    padding: 12,
    gap: 10,
  },
  compatHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  triRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
  },
  triTrack: {
    flexDirection: 'row',
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  triItem: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  chipBtn: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
  },
});
