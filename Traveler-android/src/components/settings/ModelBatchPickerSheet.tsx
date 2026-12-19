/**
 * 上游模型拉取与批量导入底部抽屉（ModelBatchPickerSheet）。
 * 支持搜索过滤、仅看未添加、全选/反选、查看是否已注册、统一覆写拟导入模型的上下文/最大输出/视觉/推理参数，
 * 以及调用 batchCreateModels 一键批量导入或 createModel 单条导入。
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CloudDownload,
  Plus,
  RefreshCw,
  Search,
  Sliders,
} from 'lucide-react-native';
import {
  batchCreateModels,
  createModel,
  fetchProviderModels,
} from '@/api/endpoints';
import type {
  FetchProviderModelsResponse,
  ModelCreateRequest,
  ProviderSafeRecord,
  RemoteModelCandidate,
} from '@/api/types';
import { LoadingSpinner, toast } from '@/components/common';
import {
  BottomSheetModal,
  FormField,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
} from '@/components/ui';
import { formatTokenCount } from '@/lib/utils';
import { useTheme } from '@/theme';

type CapabilityOverride = 'auto' | 'on' | 'off';

export interface ModelBatchPickerSheetProps {
  visible: boolean;
  provider: ProviderSafeRecord | null;
  existingModelNames: Set<string>;
  onClose: () => void;
  onImported: () => void;
}

export function ModelBatchPickerSheet({
  visible,
  provider,
  existingModelNames,
  onClose,
  onImported,
}: ModelBatchPickerSheetProps) {
  const { colors, radii } = useTheme();

  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetchResult, setFetchResult] =
    useState<FetchProviderModelsResponse | null>(null);

  const [searchText, setSearchText] = useState('');
  const [onlyUnadded, setOnlyUnadded] = useState(false);
  const [selectedNames, setSelectedNames] = useState<Set<string>>(
    () => new Set(),
  );
  const [importingSingle, setImportingSingle] = useState<string | null>(null);
  const [batchImporting, setBatchImporting] = useState(false);

  // 统一导入参数覆写（留空/auto 表示沿用上游自动推断）
  const [showOverridePanel, setShowOverridePanel] = useState(false);
  const [overrideCtxText, setOverrideCtxText] = useState('');
  const [overrideOutText, setOverrideOutText] = useState('');
  const [overrideVision, setOverrideVision] =
    useState<CapabilityOverride>('auto');
  const [overrideReasoning, setOverrideReasoning] =
    useState<CapabilityOverride>('auto');

  const runFetch = useCallback(async (target: ProviderSafeRecord) => {
    setFetching(true);
    setFetchError(null);
    try {
      const res = await fetchProviderModels(target.id);
      setFetchResult(res);
      if (res.count === 0) {
        toast.info(`「${target.display_name}」上游未返回可用模型`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '拉取上游模型列表失败';
      setFetchError(msg);
      toast.error(msg);
    } finally {
      setFetching(false);
    }
  }, []);

  useEffect(() => {
    if (!visible || !provider) {
      return;
    }
    setSearchText('');
    setOnlyUnadded(false);
    setSelectedNames(new Set());
    setFetchResult(null);
    setFetchError(null);
    setShowOverridePanel(false);
    setOverrideCtxText('');
    setOverrideOutText('');
    setOverrideVision('auto');
    setOverrideReasoning('auto');
    void runFetch(provider);
  }, [visible, provider, runFetch]);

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
    () => candidates.filter((item) => !item.already_added),
    [candidates],
  );

  const selectedCandidates = useMemo(() => {
    const raw = fetchResult?.models ?? [];
    return raw.filter(
      (item) =>
        selectedNames.has(item.model_name) &&
        !item.already_added &&
        !existingModelNames.has(item.model_name),
    );
  }, [fetchResult, selectedNames, existingModelNames]);

  const buildPayload = (
    item: RemoteModelCandidate,
  ): { ok: true; payload: ModelCreateRequest } | { ok: false; error: string } => {
    if (!provider) {
      return { ok: false, error: '未指定目标供应商' };
    }

    let contextWindow = item.suggested_context_window;
    const trimmedCtx = overrideCtxText.trim();
    if (trimmedCtx) {
      const parsed = Number.parseInt(trimmedCtx, 10);
      if (!/^\d+$/.test(trimmedCtx) || Number.isNaN(parsed) || parsed < 1024) {
        return { ok: false, error: '统一上下文窗口必须为不小于 1024 的整数' };
      }
      contextWindow = parsed;
    }

    let maxOutput = item.suggested_max_output_tokens;
    const trimmedOut = overrideOutText.trim();
    if (trimmedOut) {
      const parsed = Number.parseInt(trimmedOut, 10);
      if (!/^\d+$/.test(trimmedOut) || Number.isNaN(parsed) || parsed < 128) {
        return { ok: false, error: '统一最大输出 Token 必须为不小于 128 的整数' };
      }
      maxOutput = parsed;
    }

    const supportsVision =
      overrideVision === 'auto'
        ? item.supports_vision
        : overrideVision === 'on';
    const supportsReasoning =
      overrideReasoning === 'auto'
        ? item.supports_reasoning
        : overrideReasoning === 'on';

    return {
      ok: true,
      payload: {
        provider_id: provider.id,
        model_name: item.model_name,
        context_window: contextWindow,
        max_output_tokens: maxOutput,
        supports_vision: supportsVision,
        supports_reasoning: supportsReasoning,
        default_thinking_level: supportsReasoning
          ? item.default_thinking_level === 'off'
            ? 'medium'
            : item.default_thinking_level
          : 'off',
        cache_retention: 'auto',
        input_price_per_m: 0,
        output_price_per_m: 0,
      },
    };
  };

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

  const handleInvertVisible = () => {
    setSelectedNames((prev) => {
      const next = new Set(prev);
      for (const item of unaddedVisible) {
        if (next.has(item.model_name)) {
          next.delete(item.model_name);
        } else {
          next.add(item.model_name);
        }
      }
      return next;
    });
  };

  const handleSingleImport = async (item: RemoteModelCandidate) => {
    const built = buildPayload(item);
    if (!built.ok) {
      toast.warn(built.error);
      return;
    }
    setImportingSingle(item.model_name);
    try {
      await createModel(built.payload);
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

  const handleBatchImport = async () => {
    if (selectedCandidates.length === 0 || !provider) {
      return;
    }
    const payloads: ModelCreateRequest[] = [];
    for (const item of selectedCandidates) {
      const built = buildPayload(item);
      if (!built.ok) {
        toast.warn(built.error);
        return;
      }
      payloads.push(built.payload);
    }

    setBatchImporting(true);
    try {
      const res = await batchCreateModels(payloads);
      toast.success(`已从「${provider.display_name}」成功导入 ${res.count} 个模型`);
      setSelectedNames(new Set());
      onImported();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量导入模型失败');
    } finally {
      setBatchImporting(false);
    }
  };

  const hasCustomOverride =
    Boolean(overrideCtxText.trim()) ||
    Boolean(overrideOutText.trim()) ||
    overrideVision !== 'auto' ||
    overrideReasoning !== 'auto';

  return (
    <BottomSheetModal
      visible={visible}
      onClose={onClose}
      scrollable={false}
      maxHeightRatio={0.92}
      title={provider ? `拉取模型：${provider.display_name}` : '从上游拉取模型'}
      subtitle={
        fetchResult?.endpoint
          ? `共 ${fetchResult.count} 个 · ${fetchResult.endpoint}`
          : '从上游接口拉取模型清单并支持批量导入'
      }
      headerRight={
        provider ? (
          <Pressable
            disabled={fetching}
            onPress={() => void runFetch(provider)}
            accessibilityRole="button"
            accessibilityLabel="重新拉取模型"
            style={[
              styles.headerRefreshBtn,
              {
                backgroundColor: colors.sidebar,
                borderRadius: radii.pill,
                opacity: fetching ? 0.5 : 1,
              },
            ]}
          >
            <RefreshCw size={15} color={colors.foregroundMuted} />
          </Pressable>
        ) : null
      }
      testID="model-batch-picker-sheet"
      footer={
        <View style={styles.footerBar}>
          <Text
            style={{
              fontSize: 12.5,
              color: colors.foregroundMuted,
              flex: 1,
            }}
          >
            已勾选{' '}
            <Text style={{ fontWeight: '700', color: colors.foreground }}>
              {selectedCandidates.length}
            </Text>{' '}
            个模型
          </Text>
          <PrimaryButton
            testID="batch-picker-import-btn"
            label={`批量导入 (${selectedCandidates.length})`}
            variant="primary"
            size="md"
            loading={batchImporting}
            disabled={selectedCandidates.length === 0 || fetching}
            icon={<CloudDownload size={16} color={colors.primaryFg} />}
            onPress={() => void handleBatchImport()}
          />
        </View>
      }
    >
      <View style={styles.sheetInner}>
        {fetching ? (
          <LoadingSpinner
            size="large"
            label="正在请求上游模型列表接口，请稍候..."
            style={{ paddingVertical: 48 }}
          />
        ) : fetchError ? (
          <SurfaceCard variant="danger" style={styles.errorCard}>
            <View style={styles.rowCenter}>
              <AlertTriangle size={17} color={colors.danger} />
              <Text style={{ fontSize: 14, fontWeight: '600', color: colors.danger }}>
                拉取上游模型失败
              </Text>
            </View>
            <Text
              style={{
                fontSize: 12.5,
                lineHeight: 18,
                color: colors.foreground,
              }}
            >
              {fetchError}
            </Text>
            {provider ? (
              <PrimaryButton
                label="重新尝试"
                variant="secondary"
                size="sm"
                onPress={() => void runFetch(provider)}
              />
            ) : null}
          </SurfaceCard>
        ) : !fetchResult || fetchResult.models.length === 0 ? (
          <SurfaceCard variant="card" style={{ alignItems: 'center', paddingVertical: 32 }}>
            <Text style={{ fontSize: 13.5, color: colors.foregroundMuted }}>
              上游接口返回了空的模型清单，可返回使用「手动添加模型」注册。
            </Text>
          </SurfaceCard>
        ) : (
          <>
            {/* 搜索输入框 */}
            <View
              style={[
                styles.searchBox,
                {
                  backgroundColor: colors.sidebar,
                  borderColor: colors.border,
                  borderRadius: radii.md,
                },
              ]}
            >
              <Search size={15} color={colors.foregroundMuted} />
              <TextInput
                testID="batch-picker-search-input"
                value={searchText}
                onChangeText={setSearchText}
                placeholder="搜索模型名称（如 gpt / claude / deepseek / gemini）..."
                placeholderTextColor={colors.foregroundExtraMuted}
                style={[styles.searchInput, { color: colors.foreground }]}
              />
            </View>

            {/* 快速筛选与全选/反选栏 */}
            <View style={styles.toolbarRow}>
              <Pressable
                onPress={() => setOnlyUnadded((v) => !v)}
                style={[
                  styles.toolChip,
                  {
                    backgroundColor: onlyUnadded
                      ? colors.accentSoft
                      : colors.card,
                    borderColor: onlyUnadded ? colors.accent : colors.border,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '600',
                    color: onlyUnadded ? colors.accent : colors.foregroundMuted,
                  }}
                >
                  仅看未添加
                </Text>
              </Pressable>

              <Pressable
                testID="batch-picker-select-all-btn"
                disabled={unaddedVisible.length === 0}
                onPress={handleSelectAllVisible}
                style={[
                  styles.toolChip,
                  {
                    backgroundColor: colors.card,
                    borderColor: colors.border,
                    borderRadius: radii.pill,
                    opacity: unaddedVisible.length === 0 ? 0.45 : 1,
                  },
                ]}
              >
                <Text style={{ fontSize: 12, color: colors.foreground }}>
                  全选 ({unaddedVisible.length})
                </Text>
              </Pressable>

              <Pressable
                testID="batch-picker-invert-btn"
                disabled={unaddedVisible.length === 0}
                onPress={handleInvertVisible}
                style={[
                  styles.toolChip,
                  {
                    backgroundColor: colors.card,
                    borderColor: colors.border,
                    borderRadius: radii.pill,
                    opacity: unaddedVisible.length === 0 ? 0.45 : 1,
                  },
                ]}
              >
                <Text style={{ fontSize: 12, color: colors.foreground }}>反选</Text>
              </Pressable>

              {selectedNames.size > 0 ? (
                <Pressable
                  onPress={() => setSelectedNames(new Set())}
                  style={[
                    styles.toolChip,
                    {
                      backgroundColor: colors.card,
                      borderColor: colors.border,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                    清空
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {/* 统一导入参数调整折叠区 */}
            <SurfaceCard variant="card" padded={false}>
              <Pressable
                testID="batch-picker-override-toggle"
                onPress={() => setShowOverridePanel((v) => !v)}
                style={styles.overrideHeader}
              >
                <View style={styles.rowCenter}>
                  <Sliders size={14} color={colors.accent} />
                  <Text
                    style={{
                      fontSize: 12.5,
                      fontWeight: '600',
                      color: colors.foreground,
                    }}
                  >
                    统一调整拟导入模型参数
                  </Text>
                  {hasCustomOverride ? (
                    <PillBadge label="已覆写" tone="accent" />
                  ) : null}
                </View>
                {showOverridePanel ? (
                  <ChevronDown size={15} color={colors.foregroundMuted} />
                ) : (
                  <ChevronRight size={15} color={colors.foregroundMuted} />
                )}
              </Pressable>

              {showOverridePanel ? (
                <View
                  style={[
                    styles.overrideBody,
                    { borderTopColor: colors.borderSubtle },
                  ]}
                >
                  <View style={styles.twoColRow}>
                    <View style={{ flex: 1 }}>
                      <FormField
                        label="上下文窗口（留空沿用建议）"
                        monospace
                        keyboardType="number-pad"
                        value={overrideCtxText}
                        onChangeText={setOverrideCtxText}
                        placeholder="如 128000"
                      />
                    </View>
                    <View style={{ flex: 1 }}>
                      <FormField
                        label="最大输出（留空沿用建议）"
                        monospace
                        keyboardType="number-pad"
                        value={overrideOutText}
                        onChangeText={setOverrideOutText}
                        placeholder="如 8192"
                      />
                    </View>
                  </View>

                  <View style={styles.capOverrideRow}>
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: '600',
                        color: colors.foreground,
                      }}
                    >
                      视觉能力
                    </Text>
                    <View style={styles.triBtns}>
                      {(
                        [
                          { val: 'auto', label: '沿用建议' },
                          { val: 'on', label: '强制开启' },
                          { val: 'off', label: '强制关闭' },
                        ] as const
                      ).map((opt) => (
                        <Pressable
                          key={opt.val}
                          onPress={() => setOverrideVision(opt.val)}
                          style={[
                            styles.miniChip,
                            {
                              backgroundColor:
                                overrideVision === opt.val
                                  ? colors.accentSoft
                                  : colors.background,
                              borderColor:
                                overrideVision === opt.val
                                  ? colors.accent
                                  : colors.border,
                              borderRadius: radii.sm,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: 11.5,
                              fontWeight: '600',
                              color:
                                overrideVision === opt.val
                                  ? colors.accent
                                  : colors.foregroundMuted,
                            }}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  </View>

                  <View style={styles.capOverrideRow}>
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: '600',
                        color: colors.foreground,
                      }}
                    >
                      推理能力
                    </Text>
                    <View style={styles.triBtns}>
                      {(
                        [
                          { val: 'auto', label: '沿用建议' },
                          { val: 'on', label: '强制开启' },
                          { val: 'off', label: '强制关闭' },
                        ] as const
                      ).map((opt) => (
                        <Pressable
                          key={opt.val}
                          onPress={() => setOverrideReasoning(opt.val)}
                          style={[
                            styles.miniChip,
                            {
                              backgroundColor:
                                overrideReasoning === opt.val
                                  ? colors.accentSoft
                                  : colors.background,
                              borderColor:
                                overrideReasoning === opt.val
                                  ? colors.accent
                                  : colors.border,
                              borderRadius: radii.sm,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: 11.5,
                              fontWeight: '600',
                              color:
                                overrideReasoning === opt.val
                                  ? colors.accent
                                  : colors.foregroundMuted,
                            }}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  </View>
                </View>
              ) : null}
            </SurfaceCard>

            {/* 候选模型列表 */}
            <FlatList
              data={candidates}
              keyExtractor={(item) => item.model_name}
              keyboardShouldPersistTaps="handled"
              style={styles.listBox}
              contentContainerStyle={styles.listContent}
              ListEmptyComponent={
                <Text
                  style={{
                    textAlign: 'center',
                    paddingVertical: 28,
                    fontSize: 13,
                    color: colors.foregroundMuted,
                  }}
                >
                  没有匹配当前筛选条件的模型
                </Text>
              }
              renderItem={({ item }) => {
                const isSelected = selectedNames.has(item.model_name);
                const isAddingOne = importingSingle === item.model_name;
                return (
                  <Pressable
                    disabled={item.already_added}
                    onPress={() => handleToggleSelect(item.model_name)}
                    style={({ pressed }) => [
                      styles.candidateRow,
                      {
                        backgroundColor: isSelected
                          ? colors.accentSoft
                          : pressed
                            ? colors.surfaceActive
                            : colors.card,
                        borderColor: isSelected ? colors.accent : colors.border,
                        borderRadius: radii.md,
                      },
                    ]}
                  >
                    <View
                      style={[
                        styles.checkbox,
                        {
                          backgroundColor:
                            item.already_added || isSelected
                              ? colors.accent
                              : colors.background,
                          borderColor:
                            item.already_added || isSelected
                              ? colors.accent
                              : colors.border,
                          borderRadius: radii.xs,
                          opacity: item.already_added ? 0.5 : 1,
                        },
                      ]}
                    >
                      {item.already_added || isSelected ? (
                        <Check size={12} color="#FFFFFF" />
                      ) : null}
                    </View>

                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 13,
                          fontFamily: 'monospace',
                          fontWeight: '600',
                          color: colors.foreground,
                        }}
                      >
                        {item.model_name}
                      </Text>
                      <View style={styles.metaBadges}>
                        <PillBadge
                          label={formatTokenCount(item.suggested_context_window)}
                          tone="neutral"
                        />
                        <PillBadge
                          label={`输出 ${formatTokenCount(item.suggested_max_output_tokens)}`}
                          tone="neutral"
                        />
                        {item.supports_vision ? (
                          <PillBadge label="视觉" tone="online" />
                        ) : null}
                        {item.supports_reasoning ? (
                          <PillBadge label="推理" tone="accent" />
                        ) : null}
                      </View>
                    </View>

                    {item.already_added ? (
                      <PillBadge label="已添加" tone="online" />
                    ) : (
                      <Pressable
                        disabled={isAddingOne || batchImporting}
                        onPress={() => void handleSingleImport(item)}
                        style={[
                          styles.singleImportBtn,
                          {
                            backgroundColor: colors.background,
                            borderColor: colors.border,
                            borderRadius: radii.sm,
                            opacity: isAddingOne ? 0.55 : 1,
                          },
                        ]}
                      >
                        {isAddingOne ? (
                          <ActivityIndicator size="small" color={colors.accent} />
                        ) : (
                          <Plus size={13} color={colors.accent} />
                        )}
                        <Text
                          style={{
                            fontSize: 11.5,
                            fontWeight: '600',
                            color: colors.foreground,
                          }}
                        >
                          导入
                        </Text>
                      </Pressable>
                    )}
                  </Pressable>
                );
              }}
            />
          </>
        )}
      </View>
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  sheetInner: {
    gap: 10,
    maxHeight: 540,
  },
  headerRefreshBtn: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  errorCard: {
    gap: 10,
  },
  rowCenter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    paddingHorizontal: 12,
    minHeight: 40,
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    paddingVertical: 6,
  },
  toolbarRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  toolChip: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  overrideHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  overrideBody: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    padding: 12,
    gap: 10,
  },
  twoColRow: {
    flexDirection: 'row',
    gap: 8,
  },
  capOverrideRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  triBtns: {
    flexDirection: 'row',
    gap: 6,
  },
  miniChip: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  listBox: {
    maxHeight: 330,
  },
  listContent: {
    gap: 8,
    paddingBottom: 8,
  },
  candidateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 10,
    gap: 10,
  },
  checkbox: {
    width: 18,
    height: 18,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metaBadges: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
    marginTop: 5,
  },
  singleImportBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  footerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
});
