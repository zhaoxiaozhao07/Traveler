/**
 * 全局设置全屏页（src/app/(drawer)/settings.tsx）。
 * 顶部横滑 4 个胶囊页签，100% 对齐 Traveler-web 与移动端开发手册 4.7 节：
 * 1. 供应商与模型（4 类协议 CRUD、上游批量拉取、手动添加/编辑、JSON 预检、409 槽位冲突强制删除）
 * 2. 默认模型槽位（__global__ 全部 7 个分工槽位）
 * 3. 运行策略（全局每日默认做梦时间 Cron 双向转换 + 默认上下文压缩比例）
 * 4. 外观、连接与通知（三态主题、多主机连接档案管理、后台保活与通知权限、服务端 Relay 与配对管理）
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  Archive,
  ArrowLeft,
  BarChart3,
  Bell,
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
  KeyRound,
  Layers,
  Minus,
  Monitor,
  Moon,
  Palette,
  Pin,
  Plus,
  Radio,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Trash2,
  Wifi,
} from 'lucide-react-native';
import {
  deleteModel,
  deleteProvider,
  getRuntimeSettings,
  listModels,
  listProviders,
  patchRuntimeSettings,
  probeRegisteredModelJson,
  queryKeys,
} from '@/api/endpoints';
import { mediaCache, type MediaCacheStats } from '@/api/mediaCache';
import {
  GLOBAL_SCOPE_ID,
  type ApiType,
  type JsonOutputMode,
  type ModelRecord,
  type ProbeJsonResponse,
  type ProviderSafeRecord,
} from '@/api/types';
import {
  getNotificationPermissionStatus,
  requestNotificationPermission,
  type NotificationPermissionState,
} from '@/background';
import { ConfirmDialog, LoadingSpinner, toast } from '@/components/common';
import {
  API_TYPE_META,
  AgentPinnedPromptsPanel,
  BackupMigrationPanel,
  JSON_OUTPUT_BADGE_META,
  ModelBatchPickerSheet,
  ModelEditorSheet,
  ModelSlotSelector,
  ProbeJsonResultSheet,
  ProviderEditorSheet,
  RelayServerCard,
  StylePresetsPanel,
  UsageStatsPanel,
  extractDeleteConflict,
  formatConflictScopeLabel,
  formatConflictSlotLabel,
  type DeleteConflictDetail,
} from '@/components/settings';
import {
  EmptyState,
  FormField,
  PillBadge,
  PrimaryButton,
  SliderField,
  SurfaceCard,
  SwitchRow,
  TimeWheelPicker,
} from '@/components/ui';
import { cronToTime, formatTokenCount, timeToCron } from '@/lib/utils';
import { useHostStore } from '@/stores/useHostStore';
import { useUIStore, type GlobalSettingsTab } from '@/stores/useUIStore';
import { useTheme, useThemeMode, type ThemeMode } from '@/theme';
import { transportManager } from '@/transport/TransportManager';
import type { HostProfile } from '@/transport/types';

// =============================================================================
// 常量与 Cron 校验辅助
// =============================================================================

const GLOBAL_TABS: ReadonlyArray<{
  id: GlobalSettingsTab;
  label: string;
  testID: string;
  icon: typeof Server;
}> = [
  {
    id: 'providers',
    label: '供应商与模型',
    testID: 'settings-tab-providers',
    icon: Server,
  },
  {
    id: 'slots',
    label: '默认模型槽位',
    testID: 'settings-tab-slots',
    icon: Cpu,
  },
  {
    id: 'prompts',
    label: '置顶提示词',
    testID: 'settings-tab-prompts',
    icon: Pin,
  },
  {
    id: 'presets',
    label: '文风预设',
    testID: 'settings-tab-presets',
    icon: BookOpen,
  },
  {
    id: 'runtime',
    label: '运行策略',
    testID: 'settings-tab-runtime',
    icon: SlidersHorizontal,
  },
  {
    id: 'usage',
    label: '用量统计',
    testID: 'settings-tab-usage',
    icon: BarChart3,
  },
  {
    id: 'backup',
    label: '数据与备份',
    testID: 'settings-tab-backup',
    icon: Archive,
  },
  {
    id: 'appearance',
    label: '外观、连接与通知',
    testID: 'settings-tab-appearance',
    icon: Palette,
  },
];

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

function isValidCronField(field: string, min: number, max: number): boolean {
  if (!field) {
    return false;
  }
  for (const rawItem of field.split(',')) {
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
      if (
        rangeParts.length !== 2 ||
        !/^\d+$/.test(rangeParts[0]) ||
        !/^\d+$/.test(rangeParts[1])
      ) {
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

function isStrictFivePartCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5 || parts.some((p) => !p)) {
    return false;
  }
  return (
    isValidCronField(parts[0], 0, 59) &&
    isValidCronField(parts[1], 0, 23) &&
    isValidCronField(parts[2], 1, 31) &&
    isValidCronField(parts[3], 1, 12) &&
    isValidCronField(parts[4], 0, 7)
  );
}

function parseHHMM(hhmm: string): { hour: number; minute: number } {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) {
    return { hour: 2, minute: 0 };
  }
  return {
    hour: Number.parseInt(match[1], 10),
    minute: Number.parseInt(match[2], 10),
  };
}

function formatHHMM(hour: number, minute: number): string {
  const h = ((hour % 24) + 24) % 24;
  const m = ((minute % 60) + 60) % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// =============================================================================
// 页签 1：供应商与模型
// =============================================================================

function ProvidersAndModelsTab() {
  const { colors, radii, touchTarget } = useTheme();
  const queryClient = useQueryClient();

  const {
    data: providers = [],
    isLoading: loadingProviders,
    refetch: refetchProviders,
  } = useQuery({
    queryKey: queryKeys.providers,
    queryFn: listProviders,
    staleTime: 20_000,
  });

  const {
    data: models = [],
    isLoading: loadingModels,
    refetch: refetchModels,
  } = useQuery({
    queryKey: queryKeys.models(),
    queryFn: () => listModels(),
    staleTime: 20_000,
  });

  const [selectedApiType, setSelectedApiType] = useState<'all' | ApiType>('all');
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [refreshing, setRefreshing] = useState(false);

  // 编辑器与抽屉状态
  const [providerSheetOpen, setProviderSheetOpen] = useState(false);
  const [editingProvider, setEditingProvider] =
    useState<ProviderSafeRecord | null>(null);

  const [modelSheetOpen, setModelSheetOpen] = useState(false);
  const [editingModel, setEditingModel] = useState<ModelRecord | null>(null);
  const [initialModelProviderId, setInitialModelProviderId] = useState<
    string | undefined
  >(undefined);

  const [batchPickerProvider, setBatchPickerProvider] =
    useState<ProviderSafeRecord | null>(null);

  // JSON 预检结果抽屉状态
  const [probeSheetVisible, setProbeSheetVisible] = useState(false);
  const [probeTargetModel, setProbeTargetModel] = useState<ModelRecord | null>(
    null,
  );
  const [probeLoading, setProbeLoading] = useState(false);
  const [probeResult, setProbeResult] = useState<ProbeJsonResponse | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  // 删除与 409 冲突状态
  const [deletingProvider, setDeletingProvider] =
    useState<ProviderSafeRecord | null>(null);
  const [providerConflict, setProviderConflict] =
    useState<DeleteConflictDetail | null>(null);

  const [deletingModel, setDeletingModel] = useState<ModelRecord | null>(null);
  const [modelConflict, setModelConflict] =
    useState<DeleteConflictDetail | null>(null);

  const refreshCatalog = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.providers });
    void queryClient.invalidateQueries({ queryKey: queryKeys.models() });
  }, [queryClient]);

  const refreshCatalogAndSlots = useCallback(() => {
    refreshCatalog();
    void queryClient.invalidateQueries({ queryKey: ['model-slots'] });
  }, [queryClient, refreshCatalog]);

  const handlePullRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refetchProviders(), refetchModels()]);
    } finally {
      setRefreshing(false);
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

  const filteredProviders = useMemo(() => {
    if (selectedApiType === 'all') {
      return providers;
    }
    return providers.filter((p) => p.api_type === selectedApiType);
  }, [providers, selectedApiType]);

  const runProbeRegisteredModel = async (model: ModelRecord) => {
    setProbeTargetModel(model);
    setProbeSheetVisible(true);
    setProbeLoading(true);
    setProbeResult(null);
    setProbeError(null);
    try {
      const res = await probeRegisteredModelJson(model.id, true);
      setProbeResult(res);
      refreshCatalog();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '检测 JSON 输出能力失败';
      setProbeError(msg);
      toast.error(msg);
    } finally {
      setProbeLoading(false);
    }
  };

  const deleteProviderMutation = useMutation({
    mutationFn: ({ providerId, force }: { providerId: string; force: boolean }) =>
      deleteProvider(providerId, force),
    onSuccess: (_res, vars) => {
      toast.success(
        vars.force
          ? `已强制解除槽位绑定并删除供应商「${deletingProvider?.display_name ?? ''}」`
          : `已删除供应商「${deletingProvider?.display_name ?? ''}」`,
      );
      setDeletingProvider(null);
      setProviderConflict(null);
      refreshCatalogAndSlots();
    },
    onError: (err) => {
      const conflict = extractDeleteConflict(err);
      if (conflict) {
        setProviderConflict(conflict);
        return;
      }
      toast.error(err instanceof Error ? err.message : '删除供应商失败');
    },
  });

  const deleteModelMutation = useMutation({
    mutationFn: ({ modelId, force }: { modelId: string; force: boolean }) =>
      deleteModel(modelId, force),
    onSuccess: (_res, vars) => {
      toast.success(
        vars.force
          ? `已强制解除槽位绑定并移除模型「${deletingModel?.model_name ?? ''}」`
          : `已移除模型「${deletingModel?.model_name ?? ''}」`,
      );
      setDeletingModel(null);
      setModelConflict(null);
      refreshCatalogAndSlots();
    },
    onError: (err) => {
      const conflict = extractDeleteConflict(err);
      if (conflict) {
        setModelConflict(conflict);
        return;
      }
      toast.error(err instanceof Error ? err.message : '删除模型失败');
    },
  });

  const toggleCollapsed = (providerId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(providerId)) {
        next.delete(providerId);
      } else {
        next.add(providerId);
      }
      return next;
    });
  };

  const renderConflictList = (conflict: DeleteConflictDetail) => (
    <SurfaceCard variant="danger" style={{ gap: 8 }}>
      <Text style={{ fontSize: 12, fontWeight: '600', color: colors.danger }}>
        以下模型槽位正在引用此资源（强制删除将自动解绑）：
      </Text>
      {conflict.slots.length > 0 ? (
        <View style={{ gap: 6 }}>
          {conflict.slots.map((slot, idx) => (
            <View
              key={`${slot.scope_id}-${slot.slot_name}-${idx}`}
              style={[
                styles.conflictRow,
                {
                  backgroundColor: colors.background,
                  borderRadius: radii.sm,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                {formatConflictScopeLabel(slot.scope_id)} ·{' '}
                {formatConflictSlotLabel(slot.slot_name)}
              </Text>
              {slot.model_id ? (
                <Text
                  style={{
                    fontSize: 11,
                    fontFamily: 'monospace',
                    color: colors.foregroundMuted,
                  }}
                >
                  {slot.model_id}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : (
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          存在活跃槽位引用，强制删除将一并清理相关槽位记录。
        </Text>
      )}
    </SurfaceCard>
  );

  // 用于为首条供应商和首条模型赋予默认便捷 testID，确保 UI 自动化稳定命中
  let hasAssignedModelProbeTestId = false;

  return (
    <>
      <ScrollView
        style={styles.tabScroll}
        contentContainerStyle={styles.tabContent}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void handlePullRefresh()}
            tintColor={colors.accent}
          />
        }
      >
        {/* 顶部操作按钮行 */}
        <View style={styles.sectionActionBar}>
          <PrimaryButton
            testID="settings-add-provider-btn"
            label="新增供应商"
            variant="primary"
            size="md"
            icon={<Plus size={16} color={colors.primaryFg} />}
            onPress={() => {
              setEditingProvider(null);
              setProviderSheetOpen(true);
            }}
            style={{ flex: 1 }}
          />
          {providers.length > 0 ? (
            <PrimaryButton
              testID="settings-add-model-btn"
              label="手动添加模型"
              variant="secondary"
              size="md"
              icon={<Plus size={16} color={colors.foreground} />}
              onPress={() => {
                setEditingModel(null);
                setInitialModelProviderId(providers[0]?.id);
                setModelSheetOpen(true);
              }}
              style={{ flex: 1 }}
            />
          ) : null}
        </View>

        {/* 按 4 类协议筛选胶囊条 */}
        {providers.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterPillsRow}
          >
            {(
              [
                { id: 'all', label: `全部 (${providers.length})` },
                ...(Object.keys(API_TYPE_META) as ApiType[]).map((type) => ({
                  id: type,
                  label: `${API_TYPE_META[type].shortLabel} (${providers.filter((p) => p.api_type === type).length})`,
                })),
              ] as Array<{ id: 'all' | ApiType; label: string }>
            ).map((opt) => {
              const active = selectedApiType === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  onPress={() => setSelectedApiType(opt.id)}
                  style={[
                    styles.filterPill,
                    {
                      backgroundColor: active
                        ? colors.accentSoft
                        : colors.card,
                      borderColor: active ? colors.accent : colors.border,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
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
        ) : null}

        {loadingProviders || loadingModels ? (
          <LoadingSpinner label="正在加载供应商与模型清单..." />
        ) : providers.length === 0 ? (
          <EmptyState
            icon={<Server size={24} color={colors.foregroundMuted} />}
            title="暂未配置任何供应商"
            description="支持 OpenAI Completions / Responses、Anthropic Messages 与 Google Gemini 接口，添加后即可批量拉取或注册模型。"
            actionLabel="新增第一个供应商"
            onAction={() => {
              setEditingProvider(null);
              setProviderSheetOpen(true);
            }}
          />
        ) : filteredProviders.length === 0 ? (
          <EmptyState
            icon={<Server size={22} color={colors.foregroundMuted} />}
            title="该协议类型下暂无供应商"
            description="可切换筛选标签，或点击上方「新增供应商」添加该协议接口。"
          />
        ) : (
          <View style={{ gap: 14 }}>
            {filteredProviders.map((provider, providerIdx) => {
              const providerModels = modelsByProvider.get(provider.id) ?? [];
              const isCollapsed = collapsedIds.has(provider.id);

              return (
                <SurfaceCard
                  key={provider.id}
                  testID={`provider-card-${provider.id}`}
                  variant="card"
                  padded={false}
                >
                  {/* 供应商头部摘要 */}
                  <Pressable
                    onPress={() => toggleCollapsed(provider.id)}
                    style={styles.providerHeader}
                  >
                    <View style={styles.providerTitleRow}>
                      {isCollapsed ? (
                        <ChevronRight size={16} color={colors.foregroundMuted} />
                      ) : (
                        <ChevronDown size={16} color={colors.foregroundMuted} />
                      )}
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 15,
                          fontWeight: '600',
                          color: colors.foreground,
                          flexShrink: 1,
                        }}
                      >
                        {provider.display_name}
                      </Text>
                      <PillBadge
                        label={provider.enabled ? '已启用' : '已停用'}
                        tone={provider.enabled ? 'online' : 'neutral'}
                        dot
                      />
                    </View>

                    <View style={styles.providerMetaBadges}>
                      <PillBadge label={provider.api_type} tone="neutral" />
                      <PillBadge
                        label={`${providerModels.length} 模型`}
                        tone="accent"
                      />
                      <PillBadge label={provider.id} tone="neutral" />
                    </View>

                    <Text
                      numberOfLines={1}
                      style={{
                        marginTop: 6,
                        fontSize: 12,
                        fontFamily: 'monospace',
                        color: colors.foregroundMuted,
                      }}
                    >
                      {provider.base_url}
                    </Text>

                    <View style={styles.keyHintRow}>
                      <KeyRound size={12} color={colors.foregroundMuted} />
                      <Text
                        style={{
                          fontSize: 11.5,
                          fontFamily: 'monospace',
                          color: colors.foregroundMuted,
                        }}
                      >
                        {provider.has_api_key
                          ? provider.api_key_hint
                          : '未设置密钥'}
                      </Text>
                    </View>
                  </Pressable>

                  {/* 供应商操作按钮条 */}
                  <View
                    style={[
                      styles.providerActionsBar,
                      {
                        borderTopColor: colors.borderSubtle,
                        borderBottomColor: colors.borderSubtle,
                        borderBottomWidth: isCollapsed
                          ? 0
                          : StyleSheet.hairlineWidth * 2,
                      },
                    ]}
                  >
                    <Pressable
                      testID={
                        providerIdx === 0
                          ? 'provider-fetch-models-btn'
                          : `provider-fetch-models-btn-${provider.id}`
                      }
                      accessibilityRole="button"
                      accessibilityLabel={`从 ${provider.display_name} 拉取模型`}
                      onPress={() => setBatchPickerProvider(provider)}
                      style={[
                        styles.providerActionChip,
                        {
                          backgroundColor: colors.accentSoft,
                          borderColor: colors.accent,
                          borderRadius: radii.md,
                        },
                      ]}
                    >
                      <CloudDownload size={14} color={colors.accent} />
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '600',
                          color: colors.accent,
                        }}
                      >
                        拉取模型
                      </Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`为 ${provider.display_name} 手动添加模型`}
                      onPress={() => {
                        setEditingModel(null);
                        setInitialModelProviderId(provider.id);
                        setModelSheetOpen(true);
                      }}
                      style={[
                        styles.providerActionChip,
                        {
                          backgroundColor: colors.background,
                          borderColor: colors.border,
                          borderRadius: radii.md,
                        },
                      ]}
                    >
                      <Plus size={14} color={colors.foreground} />
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '500',
                          color: colors.foreground,
                        }}
                      >
                        手动添加
                      </Text>
                    </Pressable>

                    <View style={styles.iconActionsRight}>
                      <Pressable
                        hitSlop={touchTarget.hitSlop}
                        accessibilityRole="button"
                        accessibilityLabel={`编辑供应商 ${provider.display_name}`}
                        onPress={() => {
                          setEditingProvider(provider);
                          setProviderSheetOpen(true);
                        }}
                        style={[
                          styles.iconBtn,
                          {
                            backgroundColor: colors.background,
                            borderColor: colors.border,
                            borderRadius: radii.sm,
                          },
                        ]}
                      >
                        <Edit3 size={14} color={colors.foregroundMuted} />
                      </Pressable>

                      <Pressable
                        hitSlop={touchTarget.hitSlop}
                        accessibilityRole="button"
                        accessibilityLabel={`删除供应商 ${provider.display_name}`}
                        onPress={() => {
                          setProviderConflict(null);
                          setDeletingProvider(provider);
                        }}
                        style={[
                          styles.iconBtn,
                          {
                            backgroundColor: colors.dangerSoft,
                            borderColor: colors.dangerSoft,
                            borderRadius: radii.sm,
                          },
                        ]}
                      >
                        <Trash2 size={14} color={colors.danger} />
                      </Pressable>
                    </View>
                  </View>

                  {/* 旗下已注册模型列表 */}
                  {!isCollapsed ? (
                    <View style={styles.modelsListWrap}>
                      {providerModels.length === 0 ? (
                        <Text
                          style={{
                            textAlign: 'center',
                            paddingVertical: 16,
                            fontSize: 12.5,
                            color: colors.foregroundMuted,
                          }}
                        >
                          尚未注册模型，可点击上方「拉取模型」批量导入或「手动添加」。
                        </Text>
                      ) : (
                        providerModels.map((model, mIdx) => {
                          const jMode: JsonOutputMode =
                            model.json_output_mode ?? 'auto';
                          const jBadge = JSON_OUTPUT_BADGE_META[jMode];
                          const isProbingThis =
                            probeLoading && probeTargetModel?.id === model.id;
                          const probeTestId = !hasAssignedModelProbeTestId
                            ? 'model-probe-json-btn'
                            : `model-probe-json-btn-${model.id}`;
                          hasAssignedModelProbeTestId = true;

                          return (
                            <View
                              key={model.id}
                              style={[
                                styles.modelRow,
                                {
                                  backgroundColor: colors.background,
                                  borderColor: colors.borderSubtle,
                                  borderRadius: radii.md,
                                  marginTop: mIdx === 0 ? 0 : 8,
                                },
                              ]}
                            >
                              <Text
                                style={{
                                  fontSize: 13.5,
                                  fontFamily: 'monospace',
                                  fontWeight: '600',
                                  color: colors.foreground,
                                }}
                              >
                                {model.model_name}
                              </Text>

                              <View style={styles.modelBadgesRow}>
                                <PillBadge
                                  label={`上下文 ${formatTokenCount(model.context_window)}`}
                                  tone="neutral"
                                />
                                <PillBadge
                                  label={`输出 ${formatTokenCount(model.max_output_tokens)}`}
                                  tone="neutral"
                                />
                                <PillBadge
                                  label={jBadge.label}
                                  tone={jBadge.tone}
                                />
                                {model.supports_vision ? (
                                  <PillBadge
                                    label="视觉"
                                    tone="online"
                                    icon={
                                      <Eye
                                        size={10}
                                        color={colors.statusDotOnline}
                                      />
                                    }
                                  />
                                ) : null}
                                {model.supports_reasoning ? (
                                  <PillBadge
                                    label={`推理 · ${model.default_thinking_level}`}
                                    tone="accent"
                                    icon={
                                      <Brain size={10} color={colors.accent} />
                                    }
                                  />
                                ) : null}
                              </View>

                              <View style={styles.modelFooterRow}>
                                <Text
                                  style={{
                                    fontSize: 11.5,
                                    color: colors.foregroundMuted,
                                    flex: 1,
                                  }}
                                >
                                  缓存 {model.cache_retention} · $
                                  {model.input_price_per_m}/${model.output_price_per_m}/M
                                </Text>

                                <View style={styles.modelActions}>
                                  <Pressable
                                    testID={probeTestId}
                                    accessibilityRole="button"
                                    accessibilityLabel={`预检模型 ${model.model_name} 的 JSON 输出能力`}
                                    disabled={isProbingThis}
                                    onPress={() =>
                                      void runProbeRegisteredModel(model)
                                    }
                                    style={[
                                      styles.probePillBtn,
                                      {
                                        backgroundColor: colors.sidebar,
                                        borderColor: colors.border,
                                        borderRadius: radii.sm,
                                      },
                                    ]}
                                  >
                                    {isProbingThis ? (
                                      <ActivityIndicator
                                        size="small"
                                        color={colors.accent}
                                      />
                                    ) : (
                                      <ShieldCheck
                                        size={12}
                                        color={colors.accent}
                                      />
                                    )}
                                    <Text
                                      style={{
                                        fontSize: 11.5,
                                        fontWeight: '600',
                                        color: colors.foreground,
                                      }}
                                    >
                                      JSON 预检
                                    </Text>
                                  </Pressable>

                                  <Pressable
                                    hitSlop={touchTarget.hitSlop}
                                    accessibilityRole="button"
                                    accessibilityLabel={`编辑模型 ${model.model_name}`}
                                    onPress={() => {
                                      setEditingModel(model);
                                      setInitialModelProviderId(model.provider_id);
                                      setModelSheetOpen(true);
                                    }}
                                    style={[
                                      styles.miniIconBtn,
                                      {
                                        backgroundColor: colors.sidebar,
                                        borderRadius: radii.sm,
                                      },
                                    ]}
                                  >
                                    <Edit3
                                      size={13}
                                      color={colors.foregroundMuted}
                                    />
                                  </Pressable>

                                  <Pressable
                                    hitSlop={touchTarget.hitSlop}
                                    accessibilityRole="button"
                                    accessibilityLabel={`删除模型 ${model.model_name}`}
                                    onPress={() => {
                                      setModelConflict(null);
                                      setDeletingModel(model);
                                    }}
                                    style={[
                                      styles.miniIconBtn,
                                      {
                                        backgroundColor: colors.dangerSoft,
                                        borderRadius: radii.sm,
                                      },
                                    ]}
                                  >
                                    <Trash2 size={13} color={colors.danger} />
                                  </Pressable>
                                </View>
                              </View>
                            </View>
                          );
                        })
                      )}
                    </View>
                  ) : null}
                </SurfaceCard>
              );
            })}
          </View>
        )}
      </ScrollView>

      {/* 供应商新增/编辑抽屉 */}
      <ProviderEditorSheet
        visible={providerSheetOpen}
        editingProvider={editingProvider}
        onClose={() => setProviderSheetOpen(false)}
        onSaved={() => {
          setProviderSheetOpen(false);
          refreshCatalog();
        }}
      />

      {/* 模型手动添加/编辑抽屉 */}
      <ModelEditorSheet
        visible={modelSheetOpen}
        providers={providers}
        initialProviderId={initialModelProviderId}
        editingModel={editingModel}
        onClose={() => setModelSheetOpen(false)}
        onSaved={() => {
          setModelSheetOpen(false);
          refreshCatalog();
        }}
      />

      {/* 上游模型拉取与批量导入抽屉 */}
      <ModelBatchPickerSheet
        visible={batchPickerProvider !== null}
        provider={batchPickerProvider}
        existingModelNames={
          new Set(
            (
              modelsByProvider.get(batchPickerProvider?.id ?? '') ?? []
            ).map((m) => m.model_name),
          )
        }
        onClose={() => setBatchPickerProvider(null)}
        onImported={refreshCatalog}
      />

      {/* JSON 预检结果详情抽屉 */}
      <ProbeJsonResultSheet
        visible={probeSheetVisible}
        loading={probeLoading}
        modelName={probeTargetModel?.model_name}
        result={probeResult}
        error={probeError}
        onRetry={
          probeTargetModel
            ? () => void runProbeRegisteredModel(probeTargetModel)
            : undefined
        }
        onClose={() => setProbeSheetVisible(false)}
      />

      {/* 删除供应商二次确认（支持 409 冲突清单与强制删除） */}
      <ConfirmDialog
        visible={Boolean(deletingProvider)}
        destructive
        loading={deleteProviderMutation.isPending}
        title={
          providerConflict
            ? '供应商正被槽位引用，确认强制删除？'
            : '确认删除供应商'
        }
        description={
          deletingProvider
            ? providerConflict
              ? providerConflict.message
              : `确定要删除供应商「${deletingProvider.display_name}」（${deletingProvider.id}）吗？此操作将级联删除其下所有模型且不可撤销。`
            : undefined
        }
        confirmLabel={
          providerConflict ? '强制解除槽位绑定并删除' : '确认删除'
        }
        onCancel={() => {
          setDeletingProvider(null);
          setProviderConflict(null);
        }}
        onConfirm={() => {
          if (deletingProvider) {
            deleteProviderMutation.mutate({
              providerId: deletingProvider.id,
              force: Boolean(providerConflict),
            });
          }
        }}
      >
        {providerConflict ? renderConflictList(providerConflict) : null}
      </ConfirmDialog>

      {/* 删除模型二次确认（支持 409 冲突清单与强制删除） */}
      <ConfirmDialog
        visible={Boolean(deletingModel)}
        destructive
        loading={deleteModelMutation.isPending}
        title={
          modelConflict ? '模型正被槽位引用，确认强制删除？' : '确认删除模型'
        }
        description={
          deletingModel
            ? modelConflict
              ? modelConflict.message
              : `确定要移除已注册模型「${deletingModel.id}」吗？若模型正在被槽位引用，系统将展示冲突槽位清单。`
            : undefined
        }
        confirmLabel={modelConflict ? '强制解除槽位绑定并删除' : '确认删除'}
        onCancel={() => {
          setDeletingModel(null);
          setModelConflict(null);
        }}
        onConfirm={() => {
          if (deletingModel) {
            deleteModelMutation.mutate({
              modelId: deletingModel.id,
              force: Boolean(modelConflict),
            });
          }
        }}
      >
        {modelConflict ? renderConflictList(modelConflict) : null}
      </ConfirmDialog>
    </>
  );
}

// =============================================================================
// 页签 3：运行策略（每日做梦时间 + 默认上下文压缩比例）
// =============================================================================

const DREAM_TIME_PRESETS = ['02:00', '03:00', '04:00', '05:00'] as const;
const COMPACT_RATIO_PRESETS = [50, 75, 85, 90, 95, 100] as const;

function RuntimeSettingsTab({
  onDirtyChange,
}: {
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { colors, radii } = useTheme();
  const queryClient = useQueryClient();

  const { data: runtimeSettings, isLoading } = useQuery({
    queryKey: queryKeys.runtimeSettings,
    queryFn: getRuntimeSettings,
    staleTime: 15_000,
  });

  const [cronText, setCronText] = useState('0 2 * * *');
  const [dreamTimeText, setDreamTimeText] = useState('02:00');
  const [ratioPercentText, setRatioPercentText] = useState('90');
  const [llmTimeoutText, setLlmTimeoutText] = useState('300');
  const [stateTimeoutText, setStateTimeoutText] = useState('120');
  const [showRawCron, setShowRawCron] = useState(false);
  const [cronError, setCronError] = useState<string | null>(null);
  const [ratioError, setRatioError] = useState<string | null>(null);
  const [timeoutError, setTimeoutError] = useState<string | null>(null);

  useEffect(() => {
    if (!runtimeSettings) {
      return;
    }
    const cron = runtimeSettings.default_dream_cron || '0 2 * * *';
    setCronText(cron);
    setDreamTimeText(cronToTime(cron, '02:00'));
    setShowRawCron(!isStandardDailyCron(cron));
    const safeRatio =
      Number.isFinite(runtimeSettings.default_compact_ratio) &&
      runtimeSettings.default_compact_ratio > 0 &&
      runtimeSettings.default_compact_ratio <= 1
        ? runtimeSettings.default_compact_ratio
        : 0.9;
    setRatioPercentText(String(Number((safeRatio * 100).toFixed(1))));
    setLlmTimeoutText(String(runtimeSettings.llm_timeout_seconds ?? 300));
    setStateTimeoutText(String(runtimeSettings.state_agent_timeout_seconds ?? 120));
  }, [runtimeSettings]);

  const isDirty = useMemo(() => {
    if (!runtimeSettings) {
      return false;
    }
    const baselineCron = (runtimeSettings.default_dream_cron || '0 2 * * *').trim();
    const baselinePct = Number(
      (
        (Number.isFinite(runtimeSettings.default_compact_ratio)
          ? runtimeSettings.default_compact_ratio
          : 0.9) * 100
      ).toFixed(1),
    );
    const currentPct = Number(ratioPercentText.trim());
    const baselineLlmTimeout = runtimeSettings.llm_timeout_seconds ?? 300;
    const baselineStateTimeout = runtimeSettings.state_agent_timeout_seconds ?? 120;
    const currentLlmTimeout = Number(llmTimeoutText.trim());
    const currentStateTimeout = Number(stateTimeoutText.trim());
    return (
      cronText.trim() !== baselineCron ||
      !Number.isFinite(currentPct) ||
      Math.abs(currentPct - baselinePct) > 0.05 ||
      currentLlmTimeout !== baselineLlmTimeout ||
      currentStateTimeout !== baselineStateTimeout
    );
  }, [cronText, llmTimeoutText, ratioPercentText, runtimeSettings, stateTimeoutText]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  const saveMutation = useMutation({
    mutationFn: patchRuntimeSettings,
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.runtimeSettings, updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success('全局运行策略已保存并同步排期');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存运行策略失败');
    },
  });

  const applyTime = (nextHHMM: string) => {
    setDreamTimeText(nextHHMM);
    const nextCron = timeToCron(nextHHMM, cronText);
    setCronText(nextCron);
    setCronError(null);
  };

  const stepRatio = (deltaPct: number) => {
    const cur = Number(ratioPercentText);
    const base = Number.isFinite(cur) ? cur : 90;
    const next = Math.min(100, Math.max(10, Math.round(base + deltaPct)));
    void Haptics.selectionAsync().catch(() => {});
    setRatioPercentText(String(next));
    setRatioError(null);
  };

  const handleSave = () => {
    let valid = true;
    const trimmedCron = cronText.trim();
    if (!isStrictFivePartCron(trimmedCron)) {
      setCronError(
        '请输入合法的 5 段标准 Cron 表达式（分 时 日 月 周，例如 0 2 * * *）',
      );
      valid = false;
    } else {
      setCronError(null);
    }

    const trimmedPct = ratioPercentText.trim();
    const pctNum = Number(trimmedPct);
    if (
      !/^\d+(\.\d+)?$/.test(trimmedPct) ||
      !Number.isFinite(pctNum) ||
      pctNum < 10 ||
      pctNum > 100
    ) {
      setRatioError('上下文压缩比例必须在 10% ~ 100%（0.10 ~ 1.00）之间');
      valid = false;
    } else {
      setRatioError(null);
    }

    const trimmedLlmTimeout = llmTimeoutText.trim();
    const llmTimeoutNum = Number.parseInt(trimmedLlmTimeout, 10);
    const trimmedStateTimeout = stateTimeoutText.trim();
    const stateTimeoutNum = Number.parseInt(trimmedStateTimeout, 10);
    if (
      !/^\d+$/.test(trimmedLlmTimeout) ||
      llmTimeoutNum < 30 ||
      llmTimeoutNum > 1800
    ) {
      setTimeoutError('模型单次请求超时需在 30 ~ 1800 秒之间');
      valid = false;
    } else if (
      !/^\d+$/.test(trimmedStateTimeout) ||
      stateTimeoutNum < 15 ||
      stateTimeoutNum > 600
    ) {
      setTimeoutError('状态师结算超时需在 15 ~ 600 秒之间');
      valid = false;
    } else {
      setTimeoutError(null);
    }

    if (!valid) {
      return;
    }

    saveMutation.mutate({
      default_dream_cron: trimmedCron,
      default_compact_ratio: Number((pctNum / 100).toFixed(4)),
      llm_timeout_seconds: llmTimeoutNum,
      state_agent_timeout_seconds: stateTimeoutNum,
    });
  };

  const parsedPct = Number(ratioPercentText);
  const progressPct = Number.isFinite(parsedPct)
    ? Math.min(100, Math.max(0, parsedPct))
    : 90;

  if (isLoading) {
    return <LoadingSpinner label="正在加载全局运行策略..." />;
  }

  return (
    <ScrollView
      style={styles.tabScroll}
      contentContainerStyle={styles.tabContent}
      showsVerticalScrollIndicator={false}
    >
      {/* 卡片一：全局每日默认做梦时间 */}
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <View style={styles.cardHeaderRow}>
          <View
            style={[
              styles.cardIconBox,
              { backgroundColor: colors.accentSoft, borderRadius: radii.md },
            ]}
          >
            <Clock size={17} color={colors.accent} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>
              全局默认每日做梦时间
            </Text>
            <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
              系统在每日指定时刻自动汇总对话日志并沉淀角色长期记忆档案。
            </Text>
          </View>
        </View>

        {/* 双列滚动时间滚轮选择器（支持 00-23 / 00-59 精准选择） */}
        <TimeWheelPicker
          testID="settings-dream-time-wheel"
          hour={parseHHMM(dreamTimeText).hour}
          minute={parseHHMM(dreamTimeText).minute}
          onChange={(nextHour, nextMinute) =>
            applyTime(formatHHMM(nextHour, nextMinute))
          }
        />

        <View style={styles.presetRow}>
          {DREAM_TIME_PRESETS.map((preset) => {
            const active =
              isStandardDailyCron(cronText) && dreamTimeText === preset;
            return (
              <Pressable
                key={preset}
                onPress={() => applyTime(preset)}
                style={[
                  styles.presetChip,
                  {
                    backgroundColor: active
                      ? colors.accentSoft
                      : colors.background,
                    borderColor: active ? colors.accent : colors.border,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontFamily: 'monospace',
                    fontWeight: active ? '600' : '500',
                    color: active ? colors.accent : colors.foregroundMuted,
                  }}
                >
                  {preset}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.cronPreviewRow}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            生效 Cron：
          </Text>
          <PillBadge label={cronText} tone="neutral" />
          <Pressable onPress={() => setShowRawCron((v) => !v)}>
            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.accent }}>
              {showRawCron ? '收起高级 Cron' : '高级 Cron 编辑'}
            </Text>
          </Pressable>
        </View>

        {showRawCron ? (
          <FormField
            label="原始 5 段 Cron 表达式（分 时 日 月 周）"
            monospace
            autoCapitalize="none"
            autoCorrect={false}
            value={cronText}
            onChangeText={(val) => {
              setCronText(val);
              setCronError(null);
              if (isStandardDailyCron(val)) {
                setDreamTimeText(cronToTime(val, dreamTimeText));
              }
            }}
            placeholder="0 2 * * *"
            error={cronError}
          />
        ) : cronError ? (
          <Text style={{ fontSize: 12, color: colors.danger }}>{cronError}</Text>
        ) : null}
      </SurfaceCard>

      {/* 卡片二：默认上下文压缩比例 */}
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <View style={styles.cardHeaderRow}>
          <View
            style={[
              styles.cardIconBox,
              { backgroundColor: colors.accentSoft, borderRadius: radii.md },
            ]}
          >
            <Layers size={17} color={colors.accent} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>
              默认上下文压缩比例
            </Text>
            <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
              对话估算 Token 超过模型窗口该比例时自动生成前情摘要（0.10 ~ 1.00）。
            </Text>
          </View>
        </View>

        {/* 比例步进控制与直观百分比提示 */}
        <View style={styles.ratioCtrlRow}>
          <Pressable
            onPress={() => stepRatio(-5)}
            style={[
              styles.ratioStepBtn,
              {
                backgroundColor: colors.background,
                borderColor: colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <Text style={{ fontSize: 12.5, fontWeight: '600', color: colors.foreground }}>
              -5%
            </Text>
          </Pressable>

          <View style={styles.ratioInputWrap}>
            <TextInput
              testID="settings-compact-ratio-input"
              keyboardType="decimal-pad"
              value={ratioPercentText}
              onChangeText={(val) => {
                setRatioPercentText(val);
                setRatioError(null);
              }}
              style={[
                styles.ratioInput,
                {
                  backgroundColor: colors.background,
                  borderColor: ratioError ? colors.danger : colors.border,
                  borderRadius: radii.md,
                  color: colors.foreground,
                },
              ]}
            />
            <Text
              style={{
                fontSize: 13,
                fontWeight: '600',
                color: colors.foregroundMuted,
              }}
            >
              % ({(progressPct / 100).toFixed(2)})
            </Text>
          </View>

          <Pressable
            onPress={() => stepRatio(5)}
            style={[
              styles.ratioStepBtn,
              {
                backgroundColor: colors.background,
                borderColor: colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            <Text style={{ fontSize: 12.5, fontWeight: '600', color: colors.foreground }}>
              +5%
            </Text>
          </Pressable>
        </View>

        {/* 可拖动压缩比例滑块 */}
        <SliderField
          testID="settings-compact-ratio-slider"
          min={10}
          max={100}
          step={1}
          value={progressPct}
          onChange={(nextPct) => {
            setRatioPercentText(String(nextPct));
            setRatioError(null);
          }}
        />

        <View style={styles.presetRow}>
          {COMPACT_RATIO_PRESETS.map((pct) => {
            const active = Math.abs(progressPct - pct) < 0.5;
            return (
              <Pressable
                key={pct}
                onPress={() => {
                  setRatioPercentText(String(pct));
                  setRatioError(null);
                }}
                style={[
                  styles.presetChip,
                  {
                    backgroundColor: active
                      ? colors.accentSoft
                      : colors.background,
                    borderColor: active ? colors.accent : colors.border,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontFamily: 'monospace',
                    fontWeight: active ? '600' : '500',
                    color: active ? colors.accent : colors.foregroundMuted,
                  }}
                >
                  {pct}%
                </Text>
              </Pressable>
            );
          })}
        </View>

        {ratioError ? (
          <Text style={{ fontSize: 12, color: colors.danger }}>{ratioError}</Text>
        ) : null}
      </SurfaceCard>

      {/* 卡片三：模型与状态师请求超时时长 */}
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <View style={styles.cardHeaderRow}>
          <View
            style={[
              styles.cardIconBox,
              { backgroundColor: colors.accentSoft, borderRadius: radii.md },
            ]}
          >
            <Clock size={17} color={colors.accent} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>
              模型与状态师超时时长
            </Text>
            <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
              适配深度思考或响应较慢的模型，保存后立即生效。
            </Text>
          </View>
        </View>

        <FormField
          testID="settings-llm-timeout-input"
          label="模型单次请求超时（秒，30 ~ 1800）"
          keyboardType="number-pad"
          value={llmTimeoutText}
          onChangeText={(val) => {
            setLlmTimeoutText(val);
            setTimeoutError(null);
          }}
          placeholder="300"
        />
        <View style={styles.presetRow}>
          {[180, 300, 600, 900].map((sec) => {
            const active = llmTimeoutText.trim() === String(sec);
            return (
              <Pressable
                key={sec}
                onPress={() => {
                  setLlmTimeoutText(String(sec));
                  setTimeoutError(null);
                }}
                style={[
                  styles.presetChip,
                  {
                    backgroundColor: active
                      ? colors.accentSoft
                      : colors.background,
                    borderColor: active ? colors.accent : colors.border,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontFamily: 'monospace',
                    fontWeight: active ? '600' : '500',
                    color: active ? colors.accent : colors.foregroundMuted,
                  }}
                >
                  {sec}s
                </Text>
              </Pressable>
            );
          })}
        </View>

        <FormField
          testID="settings-state-timeout-input"
          label="状态师结算超时（秒，15 ~ 600）"
          keyboardType="number-pad"
          value={stateTimeoutText}
          onChangeText={(val) => {
            setStateTimeoutText(val);
            setTimeoutError(null);
          }}
          placeholder="120"
        />
        <View style={styles.presetRow}>
          {[60, 120, 240, 360].map((sec) => {
            const active = stateTimeoutText.trim() === String(sec);
            return (
              <Pressable
                key={sec}
                onPress={() => {
                  setStateTimeoutText(String(sec));
                  setTimeoutError(null);
                }}
                style={[
                  styles.presetChip,
                  {
                    backgroundColor: active
                      ? colors.accentSoft
                      : colors.background,
                    borderColor: active ? colors.accent : colors.border,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontFamily: 'monospace',
                    fontWeight: active ? '600' : '500',
                    color: active ? colors.accent : colors.foregroundMuted,
                  }}
                >
                  {sec}s
                </Text>
              </Pressable>
            );
          })}
        </View>

        {timeoutError ? (
          <Text style={{ fontSize: 12, color: colors.danger }}>{timeoutError}</Text>
        ) : null}
      </SurfaceCard>

      <PrimaryButton
        testID="settings-save-runtime-btn"
        label="保存运行策略"
        variant="primary"
        size="lg"
        fullWidth
        loading={saveMutation.isPending}
        icon={<Save size={16} color={colors.primaryFg} />}
        onPress={handleSave}
      />
    </ScrollView>
  );
}

// =============================================================================
// 页签 4：外观、连接与通知
// =============================================================================

const THEME_OPTIONS: ReadonlyArray<{
  mode: ThemeMode;
  title: string;
  desc: string;
  icon: typeof Sun;
  previewBg: string;
  previewSidebar: string;
  previewBar: string;
}> = [
  {
    mode: 'light',
    title: '明亮',
    desc: '清透纯净',
    icon: Sun,
    previewBg: '#FFFFFF',
    previewSidebar: '#F4F4F5',
    previewBar: '#2563EB',
  },
  {
    mode: 'dark',
    title: '深色',
    desc: '深灰护眼',
    icon: Moon,
    previewBg: '#121214',
    previewSidebar: '#1F1F23',
    previewBar: '#60A5FA',
  },
  {
    mode: 'system',
    title: '跟随系统',
    desc: '自动切换',
    icon: Monitor,
    previewBg: '#E4E4E7',
    previewSidebar: '#27272A',
    previewBar: '#2563EB',
  },
];

function AppearanceAndConnectionTab() {
  const { colors, radii } = useTheme();
  const { mode: themeMode, resolvedMode, setMode: setThemeMode } = useThemeMode();
  const router = useRouter();
  const queryClient = useQueryClient();

  const setUITheme = useUIStore((s) => s.setTheme);
  const keepAliveEnabled = useUIStore((s) => s.backgroundKeepAliveEnabled);
  const setKeepAliveEnabled = useUIStore((s) => s.setBackgroundKeepAliveEnabled);

  const profiles = useHostStore((s) => s.profiles);
  const activeProfileId = useHostStore((s) => s.activeProfileId);
  const connectionStatus = useHostStore((s) => s.connectionStatus);
  const setActiveProfile = useHostStore((s) => s.setActiveProfile);
  const removeProfile = useHostStore((s) => s.removeProfile);

  const [switchingProfileId, setSwitchingProfileId] = useState<string | null>(
    null,
  );
  const [deletingProfile, setDeletingProfile] = useState<HostProfile | null>(
    null,
  );
  const [permStatus, setPermStatus] =
    useState<NotificationPermissionState>('undetermined');
  const [checkingPerm, setCheckingPerm] = useState(false);

  const refreshPermissionState = useCallback(async () => {
    setCheckingPerm(true);
    try {
      const next = await getNotificationPermissionStatus();
      setPermStatus(next);
    } finally {
      setCheckingPerm(false);
    }
  }, []);

  useEffect(() => {
    void refreshPermissionState();
  }, [refreshPermissionState]);

  const handleSelectTheme = (next: ThemeMode) => {
    void Haptics.selectionAsync().catch(() => {});
    setThemeMode(next);
    setUITheme(next);
  };

  const handleSwitchHostProfile = async (profile: HostProfile) => {
    if (profile.id === activeProfileId && connectionStatus === 'connected') {
      toast.info(`当前已连接至「${profile.name}」`);
      return;
    }
    setSwitchingProfileId(profile.id);
    try {
      await setActiveProfile(profile.id, { autoConnect: true });
      await queryClient.invalidateQueries();
      toast.success(`已切换并连接至「${profile.name}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换主机连接失败');
    } finally {
      setSwitchingProfileId(null);
    }
  };

  const [cacheStats, setCacheStats] = useState<MediaCacheStats>(() =>
    mediaCache.getCacheStats(),
  );
  const [clearingCache, setClearingCache] = useState(false);

  const handleClearMediaCache = async () => {
    setClearingCache(true);
    try {
      await mediaCache.clearCache();
      setCacheStats(mediaCache.getCacheStats());
      toast.success('已清空本地图片与头像缓存');
    } catch {
      toast.error('清理本地图片缓存失败');
    } finally {
      setClearingCache(false);
    }
  };

  const handleToggleKeepAlive = async (next: boolean) => {
    if (next) {
      const granted = await requestNotificationPermission();
      setPermStatus(granted);
      if (granted === 'denied') {
        toast.warn('系统通知权限已被拒绝，请先在系统设置中开启通知权限后再启用后台保活');
        return;
      }
    }
    setKeepAliveEnabled(next);
    toast.success(
      next
        ? '已开启后台常驻保活与角色主动消息通知'
        : '已切回默认省电档（退后台 15 秒优雅断开，回前台秒级同步）',
    );
  };

  const handleRequestPermission = async () => {
    const res = await requestNotificationPermission();
    setPermStatus(res);
    if (res === 'granted') {
      toast.success('已获得 Android 通知权限');
    } else if (res === 'denied') {
      toast.warn('通知权限被拒绝，可点击「系统设置」手动授权');
    }
  };

  const permBadgeMeta: Record<
    NotificationPermissionState,
    { label: string; tone: 'online' | 'danger' | 'warn' | 'neutral' }
  > = {
    granted: { label: '已授权', tone: 'online' },
    denied: { label: '已拒绝', tone: 'danger' },
    undetermined: { label: '未申请', tone: 'warn' },
    unavailable: { label: '当前环境不可用', tone: 'neutral' },
  };

  return (
    <ScrollView
      style={styles.tabScroll}
      contentContainerStyle={styles.tabContent}
      showsVerticalScrollIndicator={false}
    >
      {/* 1. 外观主题三态切换 */}
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <View style={styles.sectionHeaderBetween}>
          <Text style={[styles.cardTitle, { color: colors.foreground }]}>
            界面外观
          </Text>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            当前生效：{resolvedMode === 'dark' ? '深色' : '明亮'}
          </Text>
        </View>

        <View style={styles.themeGrid}>
          {THEME_OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const selected = themeMode === opt.mode;
            return (
              <Pressable
                key={opt.mode}
                testID={`settings-theme-${opt.mode}`}
                accessibilityRole="button"
                accessibilityLabel={`切换为${opt.title}主题`}
                onPress={() => handleSelectTheme(opt.mode)}
                style={[
                  styles.themeCard,
                  {
                    backgroundColor: colors.background,
                    borderColor: selected ? colors.accent : colors.border,
                    borderWidth: selected ? 1.5 : 1,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <View
                  style={[
                    styles.themePreview,
                    {
                      backgroundColor: opt.previewBg,
                      borderColor: colors.borderSubtle,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <View
                    style={{
                      width: '32%',
                      height: '100%',
                      backgroundColor: opt.previewSidebar,
                    }}
                  />
                  <View style={{ flex: 1, padding: 6, gap: 4, justifyContent: 'center' }}>
                    <View
                      style={{
                        height: 4,
                        width: '70%',
                        borderRadius: 2,
                        backgroundColor: opt.previewBar,
                      }}
                    />
                    <View
                      style={{
                        height: 4,
                        width: '85%',
                        borderRadius: 2,
                        backgroundColor: '#A1A1AA',
                        opacity: 0.45,
                      }}
                    />
                  </View>
                </View>

                <View style={styles.themeTitleRow}>
                  <Icon
                    size={13}
                    color={selected ? colors.accent : colors.foregroundMuted}
                  />
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: '600',
                      color: selected ? colors.accent : colors.foreground,
                    }}
                  >
                    {opt.title}
                  </Text>
                </View>
                <Text
                  style={{
                    fontSize: 11,
                    color: colors.foregroundMuted,
                    marginTop: 2,
                  }}
                >
                  {opt.desc}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </SurfaceCard>

      {/* 2. 本机已保存的主机连接档案列表 */}
      <SurfaceCard variant="card" style={{ gap: 12 }}>
        <View style={styles.sectionHeaderBetween}>
          <View>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>
              本机主机连接档案
            </Text>
            <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
              在局域网直连与公网 Relay 加密中转档案间随时一键切换
            </Text>
          </View>
          <PillBadge
            label={
              connectionStatus === 'connected'
                ? '已连接'
                : connectionStatus === 'connecting' ||
                    connectionStatus === 'reconnecting'
                  ? '连接中'
                  : '已断开'
            }
            tone={
              connectionStatus === 'connected'
                ? 'online'
                : connectionStatus === 'connecting' ||
                    connectionStatus === 'reconnecting'
                  ? 'running'
                  : 'danger'
            }
            dot
          />
        </View>

        {profiles.length === 0 ? (
          <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
            本机尚未保存主机档案，请点击下方按钮扫码配对或手动添加连接。
          </Text>
        ) : (
          <View style={{ gap: 8 }}>
            {profiles.map((profile) => {
              const isActive = profile.id === activeProfileId;
              const isSwitching = switchingProfileId === profile.id;
              const targetSummary =
                profile.mode === 'relay'
                  ? `${profile.relayEndpoint ?? ''} · ${profile.relayServerId ?? ''}`
                  : profile.directBaseUrl ?? '';

              return (
                <Pressable
                  key={profile.id}
                  testID={`host-profile-${profile.id}`}
                  onPress={() => void handleSwitchHostProfile(profile)}
                  style={({ pressed }) => [
                    styles.hostRow,
                    {
                      backgroundColor: isActive
                        ? colors.accentSoft
                        : pressed
                          ? colors.surfaceActive
                          : colors.background,
                      borderColor: isActive ? colors.accent : colors.border,
                      borderRadius: radii.md,
                    },
                  ]}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <View style={styles.hostTitleRow}>
                      {profile.mode === 'relay' ? (
                        <Radio size={14} color={colors.accent} />
                      ) : (
                        <Wifi size={14} color={colors.statusDotOnline} />
                      )}
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 13.5,
                          fontWeight: '600',
                          color: colors.foreground,
                          flexShrink: 1,
                        }}
                      >
                        {profile.name}
                      </Text>
                      <PillBadge
                        label={profile.mode === 'relay' ? 'Relay' : 'Direct'}
                        tone={profile.mode === 'relay' ? 'accent' : 'online'}
                      />
                      {isActive ? (
                        <PillBadge label="当前活跃" tone="online" />
                      ) : null}
                    </View>
                    <Text
                      numberOfLines={1}
                      style={{
                        marginTop: 4,
                        fontSize: 11.5,
                        fontFamily: 'monospace',
                        color: colors.foregroundMuted,
                      }}
                    >
                      {targetSummary || '未填写连接地址'}
                    </Text>
                  </View>

                  <View style={styles.hostRowActions}>
                    {isSwitching ? (
                      <ActivityIndicator size="small" color={colors.accent} />
                    ) : isActive ? (
                      <Check size={16} color={colors.accent} />
                    ) : null}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`删除主机档案 ${profile.name}`}
                      onPress={() => setDeletingProfile(profile)}
                      style={[
                        styles.miniIconBtn,
                        {
                          backgroundColor: colors.dangerSoft,
                          borderRadius: radii.sm,
                        },
                      ]}
                    >
                      <Trash2 size={13} color={colors.danger} />
                    </Pressable>
                  </View>
                </Pressable>
              );
            })}
          </View>
        )}

        <View style={styles.hostFooterBtns}>
          <PrimaryButton
            label="一键重连"
            variant="secondary"
            size="sm"
            disabled={!activeProfileId}
            icon={<RefreshCw size={14} color={colors.foreground} />}
            onPress={() => {
              transportManager.reconnectNow();
              toast.info('已触发传输通道立即重连');
            }}
            style={{ flex: 1 }}
          />
          <PrimaryButton
            testID="settings-add-host-btn"
            label="新增连接 / 扫码配对"
            variant="primary"
            size="sm"
            icon={<Plus size={14} color={colors.primaryFg} />}
            onPress={() => router.push('/connect' as Href)}
            style={{ flex: 2 }}
          />
        </View>
      </SurfaceCard>

      {/* 3. 后台常驻连接与主动消息通知 */}
      <SurfaceCard variant="card" style={{ gap: 10 }}>
        <View style={styles.sectionHeaderBetween}>
          <View style={styles.inlineRow}>
            <Bell size={16} color={colors.accent} />
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>
              后台常驻连接与主动消息通知
            </Text>
          </View>
          <PillBadge
            label={permBadgeMeta[permStatus].label}
            tone={permBadgeMeta[permStatus].tone}
            dot
          />
        </View>

        <SurfaceCard
          variant="background"
          padded={false}
          style={{ paddingHorizontal: 12 }}
        >
          <SwitchRow
            testID="settings-keepalive-switch"
            title="开启后台常驻接收主动消息"
            description="开启后切至后台将通过 Android 前台服务保持加密连接（心跳放宽至 45 秒），第一时间推送角色主动问候；关闭则退后台 15 秒省电断开、回前台秒级补拉同步。"
            value={keepAliveEnabled}
            onValueChange={(val) => void handleToggleKeepAlive(val)}
          />
        </SurfaceCard>

        <View style={styles.hostFooterBtns}>
          {permStatus !== 'granted' ? (
            <PrimaryButton
              testID="settings-request-notif-btn"
              label="请求通知权限"
              variant="accent"
              size="sm"
              loading={checkingPerm}
              onPress={() => void handleRequestPermission()}
              style={{ flex: 1 }}
            />
          ) : null}
          <PrimaryButton
            label="打开系统通知设置"
            variant="secondary"
            size="sm"
            onPress={() => void Linking.openSettings()}
            style={{ flex: 1 }}
          />
        </View>
      </SurfaceCard>

      {/* 4. 本地媒体磁盘缓存管理 */}
      <SurfaceCard variant="card" style={{ gap: 10 }}>
        <View style={styles.sectionHeaderBetween}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>
              本地图片与头像缓存
            </Text>
            <Text style={[styles.cardDesc, { color: colors.foregroundMuted }]}>
              当前已缓存 {cacheStats.fileCount} 个文件，约{' '}
              {(cacheStats.totalBytes / (1024 * 1024)).toFixed(2)} MB（自动按 150 MB LRU 上限回收）
            </Text>
          </View>
          <PrimaryButton
            testID="settings-clear-media-cache-btn"
            label="清理缓存"
            variant="secondary"
            size="sm"
            loading={clearingCache}
            disabled={cacheStats.fileCount === 0}
            onPress={() => void handleClearMediaCache()}
          />
        </View>
      </SurfaceCard>

      {/* 5. 服务端 Relay 运行状态与配对管理 */}
      <RelayServerCard />

      <ConfirmDialog
        visible={Boolean(deletingProfile)}
        destructive
        title="确认删除主机连接档案"
        description={
          deletingProfile
            ? `确定要删除主机档案「${deletingProfile.name}」并清除本地 Keystore 中保存的访问凭据吗？`
            : undefined
        }
        confirmLabel="确认删除"
        onCancel={() => setDeletingProfile(null)}
        onConfirm={() => {
          if (deletingProfile) {
            void removeProfile(deletingProfile.id).then(() => {
              toast.success(`已删除主机档案「${deletingProfile.name}」`);
              setDeletingProfile(null);
            });
          }
        }}
      />
    </ScrollView>
  );
}

// =============================================================================
// 全局设置主页面
// =============================================================================

export default function GlobalSettingsScreen() {
  const { colors, radii, touchTarget } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ tab?: string }>();

  const initialTab: GlobalSettingsTab =
    params.tab === 'slots' ||
    params.tab === 'prompts' ||
    params.tab === 'presets' ||
    params.tab === 'runtime' ||
    params.tab === 'appearance'
      ? params.tab
      : 'providers';

  const [activeTab, setActiveTab] = useState<GlobalSettingsTab>(initialTab);
  const [slotsDirty, setSlotsDirty] = useState(false);
  const [promptsDirty, setPromptsDirty] = useState(false);
  const [runtimeDirty, setRuntimeDirty] = useState(false);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<
    { type: 'back' } | { type: 'tab'; tab: GlobalSettingsTab } | null
  >(null);

  const hasUnsaved =
    (activeTab === 'slots' && slotsDirty) ||
    (activeTab === 'prompts' && promptsDirty) ||
    (activeTab === 'runtime' && runtimeDirty);

  useEffect(() => {
    if (
      params.tab === 'providers' ||
      params.tab === 'slots' ||
      params.tab === 'prompts' ||
      params.tab === 'presets' ||
      params.tab === 'runtime' ||
      params.tab === 'appearance'
    ) {
      setActiveTab(params.tab);
    }
  }, [params.tab]);

  const executeBack = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(drawer)' as Href);
    }
  };

  const handleBack = () => {
    if (hasUnsaved) {
      setPendingLeaveAction({ type: 'back' });
      return;
    }
    executeBack();
  };

  const handleSelectTab = (nextTab: GlobalSettingsTab) => {
    if (nextTab === activeTab) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    if (hasUnsaved) {
      setPendingLeaveAction({ type: 'tab', tab: nextTab });
      return;
    }
    setActiveTab(nextTab);
  };

  return (
    <View
      testID="global-settings-screen"
      style={[styles.screen, { backgroundColor: colors.background }]}
    >
      {/* 顶部安全区标题栏 */}
      <View
        style={[
          styles.topBar,
          {
            paddingTop: insets.top + 8,
            borderBottomColor: colors.borderSubtle,
            backgroundColor: colors.background,
          },
        ]}
      >
        <Pressable
          testID="settings-back-btn"
          accessibilityRole="button"
          accessibilityLabel="返回上一页"
          onPress={handleBack}
          hitSlop={touchTarget.hitSlop}
          style={({ pressed }) => [
            styles.backBtn,
            {
              backgroundColor: pressed ? colors.surfaceActive : 'transparent',
              borderRadius: radii.pill,
            },
          ]}
        >
          <ArrowLeft size={20} color={colors.foreground} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>
          全局设置
        </Text>
        <View style={{ width: 38 }} />
      </View>

      {/* 顶部横滑 4 个胶囊页签 */}
      <View
        style={[
          styles.tabBarWrap,
          {
            backgroundColor: colors.card,
            borderBottomColor: colors.borderSubtle,
          },
        ]}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.tabBarScroll}
        >
          {GLOBAL_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <Pressable
                key={tab.id}
                testID={tab.testID}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                accessibilityLabel={tab.label}
                onPress={() => handleSelectTab(tab.id)}
                style={[
                  styles.capsuleTab,
                  {
                    backgroundColor: active
                      ? colors.accentSoft
                      : colors.background,
                    borderColor: active ? colors.accent : colors.border,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Icon
                  size={14}
                  color={active ? colors.accent : colors.foregroundMuted}
                />
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: active ? '600' : '500',
                    color: active ? colors.accent : colors.foregroundMuted,
                  }}
                >
                  {tab.label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {/* 页签主体内容 */}
      <View style={styles.body}>
        {activeTab === 'providers' ? <ProvidersAndModelsTab /> : null}

        {activeTab === 'slots' ? (
          <ScrollView
            style={styles.tabScroll}
            contentContainerStyle={styles.tabContent}
            showsVerticalScrollIndicator={false}
          >
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: colors.foregroundMuted,
                marginBottom: 4,
              }}
            >
              所有未单独覆写的角色卡将自动继承此处配置的 7 个全局默认模型槽位。
            </Text>
            <ModelSlotSelector
              mode="global"
              scopeId={GLOBAL_SCOPE_ID}
              onDirtyChange={setSlotsDirty}
              onGoProviders={() => handleSelectTab('providers')}
            />
          </ScrollView>
        ) : null}

        {activeTab === 'prompts' ? (
          <AgentPinnedPromptsPanel onDirtyChange={setPromptsDirty} />
        ) : null}

        {activeTab === 'presets' ? <StylePresetsPanel /> : null}

        {activeTab === 'runtime' ? (
          <RuntimeSettingsTab onDirtyChange={setRuntimeDirty} />
        ) : null}

        {activeTab === 'usage' ? <UsageStatsPanel /> : null}

        {activeTab === 'backup' ? <BackupMigrationPanel /> : null}

        {activeTab === 'appearance' ? <AppearanceAndConnectionTab /> : null}
      </View>

      <ConfirmDialog
        visible={Boolean(pendingLeaveAction)}
        destructive
        title="存在未保存的设置更改"
        description="离开当前页签将放弃尚未保存的修改，确认继续吗？"
        confirmLabel="放弃修改"
        cancelLabel="留在此页"
        onCancel={() => setPendingLeaveAction(null)}
        onConfirm={() => {
          const action = pendingLeaveAction;
          setPendingLeaveAction(null);
          setSlotsDirty(false);
          setPromptsDirty(false);
          setRuntimeDirty(false);
          if (action?.type === 'tab') {
            setActiveTab(action.tab);
          } else {
            executeBack();
          }
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  backBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  tabBarWrap: {
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  tabBarScroll: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
  },
  capsuleTab: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  body: {
    flex: 1,
  },
  tabScroll: {
    flex: 1,
  },
  tabContent: {
    padding: 16,
    paddingBottom: 36,
    gap: 14,
  },
  sectionActionBar: {
    flexDirection: 'row',
    gap: 10,
  },
  filterPillsRow: {
    gap: 8,
    paddingVertical: 2,
  },
  filterPill: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  providerHeader: {
    padding: 14,
  },
  providerTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  providerMetaBadges: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 8,
  },
  keyHintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 4,
  },
  providerActionsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  providerActionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  iconActionsRight: {
    marginLeft: 'auto',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconBtn: {
    width: 34,
    height: 34,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modelsListWrap: {
    padding: 12,
  },
  modelRow: {
    borderWidth: 1,
    padding: 11,
    gap: 8,
  },
  modelBadgesRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 5,
  },
  modelFooterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  modelActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  probePillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  miniIconBtn: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  conflictRow: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    gap: 2,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  cardIconBox: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  cardDesc: {
    marginTop: 2,
    fontSize: 12,
    lineHeight: 17,
  },
  timeStepperRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  timeUnitBox: {
    flex: 1,
    borderWidth: 1,
    padding: 10,
    alignItems: 'center',
    gap: 8,
  },
  unitCtrlRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  stepBtn: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  presetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  presetChip: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  cronPreviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  ratioCtrlRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  ratioStepBtn: {
    borderWidth: 1,
    paddingHorizontal: 14,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ratioInputWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  ratioInput: {
    width: 68,
    height: 40,
    borderWidth: 1,
    textAlign: 'center',
    fontFamily: 'monospace',
    fontSize: 15,
    fontWeight: '700',
  },
  progressTrack: {
    height: 7,
    width: '100%',
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
  },
  sectionHeaderBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  themeGrid: {
    flexDirection: 'row',
    gap: 10,
  },
  themeCard: {
    flex: 1,
    padding: 10,
  },
  themePreview: {
    height: 44,
    flexDirection: 'row',
    overflow: 'hidden',
    borderWidth: 1,
    marginBottom: 8,
  },
  themeTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  hostRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  hostTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  hostRowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  hostFooterBtns: {
    flexDirection: 'row',
    gap: 10,
  },
});
