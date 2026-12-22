/**
 * 手动新增 / 编辑模型参数底部抽屉（ModelEditorSheet）。
 * 100% 对齐 Traveler-web/src/components/settings/GlobalSettingsModal.tsx 中的模型表单校验与实时 JSON 能力探测。
 */

import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Save, ShieldCheck } from 'lucide-react-native';
import {
  createModel,
  patchModel,
  probeProviderModelJson,
} from '@/api/endpoints';
import type {
  CacheRetention,
  JsonOutputMode,
  ModelCreateRequest,
  ModelPatchRequest,
  ModelRecord,
  ProviderSafeRecord,
  ThinkingLevel,
} from '@/api/types';
import { toast } from '@/components/common';
import {
  BottomSheetModal,
  FormField,
  PrimaryButton,
  SurfaceCard,
  SwitchRow,
  type PillBadgeTone,
} from '@/components/ui';
import { formatTokenCount } from '@/lib/utils';
import { useTheme } from '@/theme';

// =============================================================================
// 模型元数据常量（同步导出供全局设置页复用）
// =============================================================================

export const JSON_OUTPUT_BADGE_META: Record<
  JsonOutputMode,
  { label: string; tone: PillBadgeTone }
> = {
  auto: { label: 'JSON · 自动', tone: 'neutral' },
  json_schema: { label: '强化 JSON Schema', tone: 'online' },
  tool_forcing: { label: '工具强化 JSON', tone: 'online' },
  json_object: { label: 'JSON Object', tone: 'accent' },
  prompt: { label: 'Prompt JSON', tone: 'warn' },
};

const JSON_OUTPUT_MODE_OPTIONS: ReadonlyArray<{
  value: JsonOutputMode;
  label: string;
}> = [
  { value: 'auto', label: '自动（auto）' },
  { value: 'json_schema', label: 'JSON Schema' },
  { value: 'tool_forcing', label: '工具强化（tool_forcing）' },
  { value: 'json_object', label: 'JSON Object' },
  { value: 'prompt', label: '仅提示词（prompt）' },
];

const CACHE_RETENTION_OPTIONS: ReadonlyArray<{
  value: CacheRetention;
  label: string;
}> = [
  { value: 'auto', label: '自动（auto）' },
  { value: 'none', label: '禁用（none）' },
  { value: 'short', label: '短时（short）' },
  { value: 'long', label: '长时（long）' },
];

const MODEL_THINKING_OPTIONS: ReadonlyArray<{
  value: ThinkingLevel;
  label: string;
}> = [
  { value: 'off', label: 'off' },
  { value: 'minimal', label: 'minimal' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' },
];

const CONTEXT_PRESETS = [32768, 65536, 128000, 200000, 1000000] as const;
const MAX_OUTPUT_PRESETS = [4096, 8192, 16384, 32768] as const;

// 禁止空白与控制字符（0x00-0x1F 与 0x7F）
// eslint-disable-next-line no-control-regex
const MODEL_ID_FORBIDDEN_CHAR_RE = /[\s\u0000-\u001f\u007f]/;

export interface ModelEditorSheetProps {
  visible: boolean;
  providers: ProviderSafeRecord[];
  initialProviderId?: string;
  editingModel: ModelRecord | null;
  onClose: () => void;
  onSaved: (model: ModelRecord) => void;
}

export function ModelEditorSheet({
  visible,
  providers,
  initialProviderId,
  editingModel,
  onClose,
  onSaved,
}: ModelEditorSheetProps) {
  const { colors, radii } = useTheme();
  const isEdit = Boolean(editingModel);

  const [providerId, setProviderId] = useState('');
  const [modelName, setModelName] = useState('');
  const [customId, setCustomId] = useState('');
  const [contextWindowText, setContextWindowText] = useState('128000');
  const [maxOutputText, setMaxOutputText] = useState('8192');
  const [supportsVision, setSupportsVision] = useState(false);
  const [supportsReasoning, setSupportsReasoning] = useState(false);
  const [defaultThinkingLevel, setDefaultThinkingLevel] =
    useState<ThinkingLevel>('high');
  const [cacheRetention, setCacheRetention] = useState<CacheRetention>('auto');
  const [jsonOutputMode, setJsonOutputMode] = useState<JsonOutputMode>('auto');
  const [inputPriceText, setInputPriceText] = useState('0');
  const [outputPriceText, setOutputPriceText] = useState('0');

  const [probingJson, setProbingJson] = useState(false);
  const [probeSummary, setProbeSummary] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!visible) {
      return;
    }
    setErrors({});
    setProbeSummary(null);
    if (editingModel) {
      setProviderId(editingModel.provider_id);
      setModelName(editingModel.model_name);
      setCustomId(editingModel.id);
      setContextWindowText(String(editingModel.context_window));
      setMaxOutputText(String(editingModel.max_output_tokens));
      setSupportsVision(editingModel.supports_vision);
      setSupportsReasoning(editingModel.supports_reasoning);
      setDefaultThinkingLevel(editingModel.default_thinking_level);
      setCacheRetention(editingModel.cache_retention);
      setJsonOutputMode(editingModel.json_output_mode ?? 'auto');
      setInputPriceText(String(editingModel.input_price_per_m));
      setOutputPriceText(String(editingModel.output_price_per_m));
    } else {
      setProviderId(initialProviderId || providers[0]?.id || '');
      setModelName('');
      setCustomId('');
      setContextWindowText('128000');
      setMaxOutputText('8192');
      setSupportsVision(false);
      setSupportsReasoning(false);
      setDefaultThinkingLevel('high');
      setCacheRetention('auto');
      setJsonOutputMode('auto');
      setInputPriceText('0');
      setOutputPriceText('0');
    }
  }, [visible, editingModel, initialProviderId, providers]);

  const handleInlineProbeJson = async () => {
    const pid = providerId.trim();
    const mName = modelName.trim();
    if (!pid || !mName) {
      toast.warn('请先选择所属供应商并填写上游模型名称');
      return;
    }
    setProbingJson(true);
    setProbeSummary(null);
    try {
      const res = await probeProviderModelJson(pid, mName);
      setProbeSummary(res.summary);
      if (res.ok && res.recommended_mode) {
        setJsonOutputMode(res.recommended_mode);
        toast.success(res.summary);
      } else {
        toast.warn(res.summary);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '检测 JSON 输出能力失败';
      setProbeSummary(msg);
      toast.error(msg);
    } finally {
      setProbingJson(false);
    }
  };

  const handleSubmit = async () => {
    const nextErrors: Record<string, string> = {};
    const pid = providerId.trim();
    const mName = modelName.trim();
    const cId = customId.trim();

    if (!pid) {
      nextErrors.providerId = '请选择所属供应商';
    }
    if (!mName) {
      nextErrors.modelName = '请输入上游模型名称';
    }
    if (!isEdit && cId) {
      if (MODEL_ID_FORBIDDEN_CHAR_RE.test(cId)) {
        nextErrors.customId = '自定义模型 ID 不能包含空白或控制字符';
      } else if (/\/probe-json$/i.test(cId)) {
        nextErrors.customId = '自定义模型 ID 禁止以 /probe-json 结尾';
      }
    }

    const ctxWin = Number.parseInt(contextWindowText.trim(), 10);
    if (!/^\d+$/.test(contextWindowText.trim()) || Number.isNaN(ctxWin) || ctxWin < 1024) {
      nextErrors.contextWindow = '上下文窗口必须为不小于 1024 的整数';
    }

    const maxOut = Number.parseInt(maxOutputText.trim(), 10);
    if (!/^\d+$/.test(maxOutputText.trim()) || Number.isNaN(maxOut) || maxOut < 128) {
      nextErrors.maxOutput = '最大输出 Token 必须为不小于 128 的整数';
    }

    const inPrice = Number(inputPriceText.trim() || '0');
    if (!Number.isFinite(inPrice) || inPrice < 0) {
      nextErrors.inputPrice = '请输入有效的非负输入价格';
    }

    const outPrice = Number(outputPriceText.trim() || '0');
    if (!Number.isFinite(outPrice) || outPrice < 0) {
      nextErrors.outputPrice = '请输入有效的非负输出价格';
    }

    const trimmedThinking = defaultThinkingLevel.trim();
    if (!trimmedThinking) {
      nextErrors.defaultThinkingLevel = '请输入默认思考档位';
    } else if (trimmedThinking.length > 64) {
      nextErrors.defaultThinkingLevel = '思考档位长度不得超过 64 个字符';
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      toast.warn('请检查模型参数校验提示');
      return;
    }

    setErrors({});
    setSubmitting(true);
    try {
      let saved: ModelRecord;
      if (isEdit && editingModel) {
        const body: ModelPatchRequest = {
          context_window: ctxWin,
          max_output_tokens: maxOut,
          supports_vision: supportsVision,
          supports_reasoning: supportsReasoning,
          default_thinking_level: trimmedThinking,
          cache_retention: cacheRetention,
          json_output_mode: jsonOutputMode,
          input_price_per_m: inPrice,
          output_price_per_m: outPrice,
        };
        saved = await patchModel(editingModel.id, body);
        toast.success(`已更新模型「${editingModel.model_name}」`);
      } else {
        const body: ModelCreateRequest = {
          id: cId || null,
          provider_id: pid,
          model_name: mName,
          context_window: ctxWin,
          max_output_tokens: maxOut,
          supports_vision: supportsVision,
          supports_reasoning: supportsReasoning,
          default_thinking_level: trimmedThinking,
          cache_retention: cacheRetention,
          json_output_mode: jsonOutputMode,
          input_price_per_m: inPrice,
          output_price_per_m: outPrice,
        };
        saved = await createModel(body);
        toast.success(`已注册模型「${mName}」`);
      }
      onSaved(saved);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存模型失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <BottomSheetModal
      visible={visible}
      onClose={onClose}
      title={isEdit ? `编辑模型：${editingModel?.model_name}` : '手动添加模型'}
      subtitle="配置上下文窗口、最大输出、视觉/推理能力、缓存策略及计费单价"
      maxHeightRatio={0.92}
      testID="model-editor-sheet"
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
            testID="model-save-btn"
            label={isEdit ? '保存模型参数' : '确认注册'}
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
        {/* 所属供应商 */}
        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: colors.foreground }]}>
            所属供应商<Text style={{ color: colors.danger }}> *</Text>
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 8 }}
          >
            {providers.map((p) => {
              const active = providerId === p.id;
              return (
                <Pressable
                  key={p.id}
                  disabled={isEdit}
                  onPress={() => setProviderId(p.id)}
                  style={[
                    styles.pillOption,
                    {
                      backgroundColor: active
                        ? colors.accentSoft
                        : colors.card,
                      borderColor: active ? colors.accent : colors.border,
                      borderRadius: radii.pill,
                      opacity: isEdit && !active ? 0.45 : 1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: active ? '600' : '500',
                      color: active ? colors.accent : colors.foreground,
                    }}
                  >
                    {p.display_name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
          {errors.providerId ? (
            <Text style={[styles.errText, { color: colors.danger }]}>
              {errors.providerId}
            </Text>
          ) : null}
        </View>

        <FormField
          testID="model-name-input"
          label="模型名称（model_name）"
          required={!isEdit}
          editable={!isEdit}
          monospace
          autoCapitalize="none"
          autoCorrect={false}
          value={modelName}
          onChangeText={setModelName}
          placeholder="例如 gpt-4.1 / claude-sonnet-4-5 / deepseek-chat"
          error={errors.modelName}
        />

        {!isEdit ? (
          <FormField
            label="自定义模型标识 ID（可选）"
            monospace
            autoCapitalize="none"
            autoCorrect={false}
            value={customId}
            onChangeText={setCustomId}
            placeholder="留空自动生成为 供应商ID/模型名称"
            error={errors.customId}
          />
        ) : null}

        {/* 上下文窗口 + 快捷预设 */}
        <View style={{ gap: 6 }}>
          <FormField
            label="上下文窗口（Tokens）"
            required
            monospace
            keyboardType="number-pad"
            value={contextWindowText}
            onChangeText={setContextWindowText}
            placeholder="128000"
            error={errors.contextWindow}
          />
          <View style={styles.presetRow}>
            {CONTEXT_PRESETS.map((preset) => (
              <Pressable
                key={preset}
                onPress={() => setContextWindowText(String(preset))}
                style={[
                  styles.presetBtn,
                  {
                    backgroundColor: colors.card,
                    borderColor: colors.border,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 11.5,
                    fontFamily: 'monospace',
                    color: colors.foregroundMuted,
                  }}
                >
                  {formatTokenCount(preset)}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>

        {/* 最大输出 + 快捷预设 */}
        <View style={{ gap: 6 }}>
          <FormField
            label="最大输出 Token"
            required
            monospace
            keyboardType="number-pad"
            value={maxOutputText}
            onChangeText={setMaxOutputText}
            placeholder="8192"
            error={errors.maxOutput}
          />
          <View style={styles.presetRow}>
            {MAX_OUTPUT_PRESETS.map((preset) => (
              <Pressable
                key={preset}
                onPress={() => setMaxOutputText(String(preset))}
                style={[
                  styles.presetBtn,
                  {
                    backgroundColor: colors.card,
                    borderColor: colors.border,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 11.5,
                    fontFamily: 'monospace',
                    color: colors.foregroundMuted,
                  }}
                >
                  {formatTokenCount(preset)}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>

        {/* 能力开关 */}
        <SurfaceCard variant="card" padded={false} style={{ paddingHorizontal: 12 }}>
          <SwitchRow
            title="支持视觉（多模态识图）"
            description="允许向该模型发送图片附件"
            value={supportsVision}
            onValueChange={setSupportsVision}
            showDivider
          />
          <SwitchRow
            title="支持深度推理（Reasoning）"
            description="支持思考块输出与思考档位控制"
            value={supportsReasoning}
            onValueChange={setSupportsReasoning}
          />
        </SurfaceCard>

        {/* 默认思考档位（支持手动输入与预设快捷选择） */}
        <View style={{ gap: 6 }}>
          <FormField
            label="默认思考档位（default_thinking_level）"
            monospace
            autoCapitalize="none"
            autoCorrect={false}
            value={defaultThinkingLevel}
            onChangeText={setDefaultThinkingLevel}
            placeholder="例如 high / medium / low / off 或自定义值"
            error={errors.defaultThinkingLevel}
          />
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 6 }}
          >
            {MODEL_THINKING_OPTIONS.map((opt) => {
              const active =
                defaultThinkingLevel.trim().toLowerCase() === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  onPress={() => setDefaultThinkingLevel(opt.value)}
                  style={[
                    styles.pillOption,
                    {
                      backgroundColor: active ? colors.accentSoft : colors.card,
                      borderColor: active ? colors.accent : colors.border,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12.5,
                      fontFamily: 'monospace',
                      fontWeight: active ? '600' : '500',
                      color: active ? colors.accent : colors.foregroundMuted,
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>

        {/* 缓存策略 */}
        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: colors.foreground }]}>
            Prompt 缓存策略（cache_retention）
          </Text>
          <View style={styles.wrapRow}>
            {CACHE_RETENTION_OPTIONS.map((opt) => {
              const active = cacheRetention === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  onPress={() => setCacheRetention(opt.value)}
                  style={[
                    styles.pillOption,
                    {
                      backgroundColor: active ? colors.accentSoft : colors.card,
                      borderColor: active ? colors.accent : colors.border,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12.5,
                      fontWeight: active ? '600' : '500',
                      color: active ? colors.accent : colors.foregroundMuted,
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* JSON 结构化输出模式 + 实时检测按钮 */}
        <View style={styles.fieldGroup}>
          <View style={styles.inlineHeader}>
            <Text style={[styles.label, { color: colors.foreground }]}>
              结构化 JSON 输出模式
            </Text>
            <Pressable
              testID="model-inline-probe-btn"
              disabled={probingJson}
              onPress={() => void handleInlineProbeJson()}
              style={[
                styles.probeBtn,
                {
                  backgroundColor: colors.accentSoft,
                  borderColor: colors.accent,
                  borderRadius: radii.pill,
                  opacity: probingJson ? 0.6 : 1,
                },
              ]}
            >
              {probingJson ? (
                <ActivityIndicator size="small" color={colors.accent} />
              ) : (
                <ShieldCheck size={13} color={colors.accent} />
              )}
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: '600',
                  color: colors.accent,
                }}
              >
                {probingJson ? '检测中...' : '实时检测 JSON 支持'}
              </Text>
            </Pressable>
          </View>
          <View style={styles.wrapRow}>
            {JSON_OUTPUT_MODE_OPTIONS.map((opt) => {
              const active = jsonOutputMode === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  onPress={() => setJsonOutputMode(opt.value)}
                  style={[
                    styles.pillOption,
                    {
                      backgroundColor: active ? colors.accentSoft : colors.card,
                      borderColor: active ? colors.accent : colors.border,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12.5,
                      fontWeight: active ? '600' : '500',
                      color: active ? colors.accent : colors.foregroundMuted,
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {probeSummary ? (
            <Text
              style={{
                marginTop: 4,
                fontSize: 12,
                lineHeight: 17,
                color: colors.foregroundMuted,
              }}
            >
              {probeSummary}
            </Text>
          ) : null}
        </View>

        {/* 输入/输出价格 */}
        <View style={styles.twoColRow}>
          <View style={{ flex: 1 }}>
            <FormField
              label="输入价格 ($/M)"
              monospace
              keyboardType="decimal-pad"
              value={inputPriceText}
              onChangeText={setInputPriceText}
              placeholder="0"
              error={errors.inputPrice}
            />
          </View>
          <View style={{ flex: 1 }}>
            <FormField
              label="输出价格 ($/M)"
              monospace
              keyboardType="decimal-pad"
              value={outputPriceText}
              onChangeText={setOutputPriceText}
              placeholder="0"
              error={errors.outputPrice}
            />
          </View>
        </View>
      </View>
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  formBody: {
    gap: 14,
    paddingBottom: 16,
  },
  fieldGroup: {
    gap: 8,
  },
  label: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  pillOption: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  wrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  presetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  presetBtn: {
    borderWidth: 1,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  inlineHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  probeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  twoColRow: {
    flexDirection: 'row',
    gap: 10,
  },
  errText: {
    fontSize: 12,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
  },
});
