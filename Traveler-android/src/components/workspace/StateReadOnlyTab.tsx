import React, { useMemo, useState } from 'react';
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertCircle,
  EyeOff,
  History,
  Info,
  PencilLine,
  Pin,
  RotateCcw,
  Settings2,
  ShieldAlert,
  TrendingDown,
  TrendingUp,
} from 'lucide-react-native';
import { patchCardStateManual, queryKeys } from '@/api/endpoints';
import type {
  CardRecord,
  CardStateResponse,
  StateField,
  StatePatchRecord,
} from '@/api/types';
import { ConfirmDialog, LoadingSpinner, toast } from '@/components/common';
import {
  BottomSheetModal,
  EmptyState,
  FormField,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
} from '@/components/ui';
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
import { useTheme } from '@/theme';

export interface StateReadOnlyTabProps {
  card: CardRecord;
  stateData: CardStateResponse | undefined;
  isLoading: boolean;
  isRefetching?: boolean;
  errorMessage: string | null;
  directorDebugMode: boolean;
  onRetry: () => void;
  onRefresh: () => void;
  onOpenCardStateSettings?: () => void;
}

interface FieldGroupBucket {
  id: string;
  label: string;
  fields: StateField[];
}

/**
 * 角色工作区「状态」只读页签：
 * - 全链路严格只读，绝不提供编辑输入或保存控件；
 * - 按 schema.groups 分组卡片渲染 gauge / number / text / tags 四类字段；
 * - 调试视角下隐藏字段以琥珀色虚线框与「隐藏指标」徽标清晰区分。
 */
export function StateReadOnlyTab({
  card,
  stateData,
  isLoading,
  isRefetching = false,
  errorMessage,
  directorDebugMode,
  onRetry,
  onRefresh,
  onOpenCardStateSettings,
}: StateReadOnlyTabProps) {
  const { colors, isDark, radii, spacing } = useTheme();
  const queryClient = useQueryClient();
  const [editSheetOpen, setEditSheetOpen] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const [editReason, setEditReason] = useState('导演手动修正状态');
  const longQuoteBg = isDark
    ? 'rgba(96, 165, 250, 0.09)'
    : 'rgba(37, 99, 235, 0.05)';
  const hiddenQuoteBg = isDark
    ? 'rgba(251, 191, 36, 0.10)'
    : 'rgba(217, 119, 6, 0.06)';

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
      setEditSheetOpen(false);
      setResetConfirmOpen(false);
      toast.success(vars.reset ? '已将状态重置为 Schema 初始值' : '已保存导演手动修正的状态');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '修改状态失败');
    },
  });

  const openEditSheet = () => {
    if (!schema) {
      return;
    }
    const nextDraft: Record<string, string> = {};
    for (const f of schema.fields) {
      const val = resolveFieldValue(f, values);
      nextDraft[f.key] =
        f.type === 'tags'
          ? Array.isArray(val)
            ? val.join(', ')
            : ''
          : String(val ?? '');
    }
    setDraftValues(nextDraft);
    setEditReason('导演手动修正状态');
    setEditSheetOpen(true);
  };

  const handleSaveManual = () => {
    if (!schema) {
      return;
    }
    const parsedValues: Record<string, unknown> = {};
    for (const f of schema.fields) {
      const raw = draftValues[f.key] ?? '';
      if (f.type === 'gauge' || f.type === 'number') {
        const num = Number(raw.trim());
        if (!Number.isFinite(num)) {
          toast.error(`字段「${f.label}」必须为有效数字`);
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

  // 当前视角下可见的字段列表（普通模式兜底过滤 hidden）
  const visibleFields = useMemo<StateField[]>(() => {
    if (!schema?.fields) {
      return [];
    }
    return schema.fields.filter((f) => directorDebugMode || !f.hidden);
  }, [directorDebugMode, schema]);

  // 按 groups 归类字段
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

  const fieldLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of schema?.fields ?? []) {
      map.set(f.key, f.label);
    }
    return map;
  }, [schema?.fields]);

  const recentPatches = useMemo<FormattedPatchInfo[]>(() => {
    const raw: StatePatchRecord[] = current?.last_patches ?? [];
    return raw
      .filter((patch) => patch && patch.key && (directorDebugMode || !patch.hidden))
      .map((patch) => formatStatePatch(patch, fieldLabelMap.get(patch.key)));
  }, [current?.last_patches, directorDebugMode, fieldLabelMap]);

  if (isLoading && !stateData) {
    return <LoadingSpinner fullScreen label="正在读取角色状态..." />;
  }

  if (errorMessage) {
    return (
      <View style={[styles.centerWrap, { padding: spacing.xl }]}>
        <SurfaceCard variant="danger" style={{ width: '100%' }}>
          <View style={styles.inlineRow}>
            <AlertCircle size={17} color={colors.danger} />
            <Text
              style={{ fontSize: 14.5, fontWeight: '600', color: colors.danger }}
            >
              状态加载失败
            </Text>
          </View>
          <Text
            style={{
              marginTop: 6,
              fontSize: 13,
              lineHeight: 19,
              color: colors.foreground,
            }}
          >
            {errorMessage}
          </Text>
          <View style={{ marginTop: spacing.md }}>
            <PrimaryButton
              label="重新加载"
              variant="secondary"
              size="sm"
              onPress={onRetry}
            />
          </View>
        </SurfaceCard>
      </View>
    );
  }

  if (!stateData?.has_schema || !schema) {
    return (
      <View style={styles.centerWrap}>
        <EmptyState
          icon={<Activity size={24} color={colors.foregroundMuted} />}
          title="未配置结构化状态"
          description="当角色卡工作区存在合法的 State/schema.json 后，这里将自动呈现只读状态面板。"
        />
      </View>
    );
  }

  const isTrackingEnabled =
    card.state_config?.enabled !== false && stateData.enabled !== false;

  return (
    <ScrollView
      testID="workspace-state-tab"
      refreshControl={
        <RefreshControl
          refreshing={isRefetching}
          onRefresh={onRefresh}
          tintColor={colors.accent}
        />
      }
      contentContainerStyle={{
        padding: spacing.lg,
        paddingBottom: spacing.xxxl,
        gap: spacing.lg,
      }}
      showsVerticalScrollIndicator={false}
    >
      {/* 状态追踪关闭提醒横幅 */}
      {!isTrackingEnabled ? (
        <SurfaceCard variant="warn">
          <View style={styles.bannerRow}>
            <Info size={16} color={colors.directorWarn} />
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 13,
                  lineHeight: 19,
                  color: colors.foreground,
                }}
              >
                <Text style={{ fontWeight: '700', color: colors.directorWarn }}>
                  状态追踪已关闭：
                </Text>
                当前仅展示已有状态快照，对话期间将暂停自动结算。
              </Text>
              {onOpenCardStateSettings ? (
                <Pressable
                  onPress={onOpenCardStateSettings}
                  style={[
                    styles.settingsLinkBtn,
                    {
                      backgroundColor: colors.background,
                      borderColor: colors.directorWarn,
                      borderRadius: radii.md,
                    },
                  ]}
                >
                  <Settings2 size={13} color={colors.directorWarn} />
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '600',
                      color: colors.directorWarn,
                    }}
                  >
                    前往单卡设置开启
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </SurfaceCard>
      ) : null}

      {/* 顶部摘要行（导演调试视角解锁受控手动修正与重置） */}
      <View style={styles.summaryRow}>
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          {current && current.last_turn_index > 0
            ? `最近结算：第 ${current.last_turn_index} 轮`
            : '当前为初始基线状态'}
        </Text>
        {directorDebugMode ? (
          <View style={{ flexDirection: 'row', gap: 6 }}>
            <Pressable
              onPress={openEditSheet}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: radii.md,
                backgroundColor: colors.warnSoft,
                borderWidth: 1,
                borderColor: colors.directorWarn,
              }}
            >
              <PencilLine size={12} color={colors.directorWarn} />
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: '600',
                  color: colors.directorWarn,
                }}
              >
                手动修正
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setResetConfirmOpen(true)}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: radii.md,
                backgroundColor: colors.card,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <RotateCcw size={12} color={colors.danger} />
              <Text
                style={{ fontSize: 11.5, fontWeight: '600', color: colors.danger }}
              >
                重置
              </Text>
            </Pressable>
          </View>
        ) : (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            共 {visibleFields.length} 项可见 · 严格只读
          </Text>
        )}
      </View>

      <BottomSheetModal
        visible={editSheetOpen}
        onClose={() => {
          if (!manualStateMutation.isPending) {
            setEditSheetOpen(false);
          }
        }}
        title="导演调试 · 手动修正状态"
        subtitle="自动按 Schema 校验范围并写入 Git 历史"
      >
        <ScrollView style={{ maxHeight: 420 }} nestedScrollEnabled>
          <View style={{ gap: 10, paddingBottom: 12 }}>
            <FormField
              label="修改备注"
              value={editReason}
              onChangeText={setEditReason}
            />
            {schema.fields.map((field) => (
              <FormField
                key={field.key}
                label={`${field.label} (${field.key})`}
                hint={field.type === 'tags' ? '多个标签用逗号分隔' : undefined}
                keyboardType={
                  field.type === 'gauge' || field.type === 'number'
                    ? 'numeric'
                    : 'default'
                }
                value={draftValues[field.key] ?? ''}
                onChangeText={(txt) =>
                  setDraftValues((prev) => ({ ...prev, [field.key]: txt }))
                }
              />
            ))}
          </View>
        </ScrollView>
        <View style={{ marginTop: 10 }}>
          <PrimaryButton
            label="保存状态修改"
            variant="accent"
            fullWidth
            loading={manualStateMutation.isPending}
            onPress={handleSaveManual}
          />
        </View>
      </BottomSheetModal>

      <ConfirmDialog
        visible={resetConfirmOpen}
        destructive
        title="确认重置状态为初始基线？"
        description="将按 State/schema.json 的默认值重置所有结构化状态字段，并写入一次 Git 提交。"
        confirmLabel="确认重置"
        cancelLabel="取消"
        loading={manualStateMutation.isPending}
        onCancel={() => {
          if (!manualStateMutation.isPending) {
            setResetConfirmOpen(false);
          }
        }}
        onConfirm={() =>
          manualStateMutation.mutate({ reset: true, reason: '导演重置初始状态' })
        }
      />

      {/* 分组字段卡片 */}
      {groupedBuckets.length === 0 ? (
        <SurfaceCard variant="card">
          <View style={styles.emptyGroupBox}>
            <EyeOff size={22} color={colors.foregroundExtraMuted} />
            <Text
              style={{
                marginTop: 8,
                fontSize: 13.5,
                color: colors.foregroundMuted,
                textAlign: 'center',
              }}
            >
              当前视角下暂无可公开展示的状态字段
            </Text>
            {!directorDebugMode ? (
              <Text
                style={{
                  marginTop: 4,
                  fontSize: 12,
                  color: colors.foregroundExtraMuted,
                  textAlign: 'center',
                }}
              >
                如需查看隐藏指标，请开启顶栏「导演调试视角」
              </Text>
            ) : null}
          </View>
        </SurfaceCard>
      ) : (
        groupedBuckets.map((bucket) => (
          <View key={bucket.id} style={{ gap: spacing.sm }}>
            <View style={styles.groupHeader}>
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: '600',
                  color: colors.foregroundMuted,
                }}
              >
                {bucket.label}
              </Text>
              <Text
                style={{
                  fontFamily: 'monospace',
                  fontSize: 11.5,
                  color: colors.foregroundExtraMuted,
                }}
              >
                {bucket.fields.length}
              </Text>
            </View>

            <View style={{ gap: spacing.sm }}>
              {bucket.fields.map((field) => {
                const isHidden = Boolean(field.hidden);
                const isDirectorOnly = field.visible_to_main === false;

                // 隐藏指标使用琥珀色虚线框 + 隐藏指标徽标
                const cardStyle = [
                  styles.fieldCard,
                  {
                    backgroundColor: isHidden ? colors.warnSoft : colors.card,
                    borderColor: isHidden ? colors.directorWarn : colors.border,
                    borderStyle: isHidden ? ('dashed' as const) : ('solid' as const),
                    borderRadius: radii.card,
                  },
                ];

                const badges = (
                  <View style={styles.badgeWrap}>
                    {field.pinned ? (
                      <PillBadge
                        label="置顶"
                        tone="neutral"
                        icon={<Pin size={10} color={colors.foregroundMuted} />}
                      />
                    ) : null}
                    {isHidden ? (
                      <PillBadge
                        label="隐藏指标"
                        tone="warn"
                        bordered
                        icon={<EyeOff size={10} color={colors.directorWarn} />}
                      />
                    ) : null}
                    {directorDebugMode && isDirectorOnly ? (
                      <PillBadge
                        label="仅导演可见"
                        tone="warn"
                        icon={<ShieldAlert size={10} color={colors.directorWarn} />}
                      />
                    ) : null}
                  </View>
                );

                const ruleFooter =
                  directorDebugMode && field.update_rule ? (
                    <View
                      style={[
                        styles.ruleFooter,
                        { borderTopColor: colors.borderSubtle },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 11.5,
                          lineHeight: 17,
                          color: colors.foregroundMuted,
                        }}
                      >
                        <Text
                          style={{
                            fontWeight: '600',
                            color: colors.directorWarn,
                          }}
                        >
                          更新规则：
                        </Text>
                        {field.update_rule}
                      </Text>
                    </View>
                  ) : null;

                if (field.type === 'gauge') {
                  const numVal = resolveNumericFieldValue(field, values);
                  const minVal = field.min ?? 0;
                  const maxVal = field.max ?? 100;
                  const percent = computeGaugePercent(numVal, minVal, maxVal);

                  return (
                    <View
                      key={field.key}
                      testID={`workspace-state-field-${field.key}`}
                      style={cardStyle}
                    >
                      <View style={styles.fieldTopRow}>
                        <View style={styles.fieldTitleCol}>
                          <Text
                            style={{
                              fontSize: 14,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            {field.label}
                          </Text>
                          {badges}
                        </View>
                        <Text
                          style={{
                            fontFamily: 'monospace',
                            fontSize: 14,
                            fontWeight: '700',
                            color: colors.foreground,
                          }}
                        >
                          {formatNumericValue(numVal)}
                          <Text
                            style={{
                              fontWeight: '400',
                              color: colors.foregroundMuted,
                            }}
                          >
                            {' '}
                            / {formatNumericValue(maxVal)}
                          </Text>
                        </Text>
                      </View>

                      <View
                        style={[
                          styles.gaugeTrack,
                          { backgroundColor: colors.sidebar },
                        ]}
                      >
                        <View
                          style={[
                            styles.gaugeFill,
                            {
                              width: `${percent}%`,
                              backgroundColor: isHidden
                                ? colors.directorWarn
                                : colors.accent,
                            },
                          ]}
                        />
                      </View>

                      <View style={styles.gaugeMetaRow}>
                        <Text
                          style={{
                            fontFamily: 'monospace',
                            fontSize: 11,
                            color: colors.foregroundMuted,
                          }}
                        >
                          范围 {formatNumericValue(minVal)} ~{' '}
                          {formatNumericValue(maxVal)}
                        </Text>
                        {field.max_delta_per_turn !== null &&
                        field.max_delta_per_turn !== undefined ? (
                          <Text
                            style={{
                              fontFamily: 'monospace',
                              fontSize: 11,
                              color: colors.foregroundMuted,
                            }}
                          >
                            单轮限幅 ±{formatNumericValue(field.max_delta_per_turn)}
                          </Text>
                        ) : null}
                      </View>
                      {ruleFooter}
                    </View>
                  );
                }

                if (field.type === 'number') {
                  const numVal = resolveNumericFieldValue(field, values);
                  const hasRange =
                    (field.min !== null && field.min !== undefined) ||
                    (field.max !== null && field.max !== undefined);

                  return (
                    <View
                      key={field.key}
                      testID={`workspace-state-field-${field.key}`}
                      style={cardStyle}
                    >
                      <View style={styles.fieldTopRow}>
                        <View style={styles.fieldTitleCol}>
                          <Text
                            style={{
                              fontSize: 14,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            {field.label}
                          </Text>
                          {badges}
                        </View>
                        <View
                          style={[
                            styles.numberPill,
                            {
                              backgroundColor: colors.background,
                              borderColor: colors.border,
                              borderRadius: radii.md,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              fontFamily: 'monospace',
                              fontSize: 15,
                              fontWeight: '700',
                              color: colors.foreground,
                            }}
                          >
                            {formatNumericValue(numVal)}
                          </Text>
                        </View>
                      </View>

                      {hasRange ? (
                        <Text
                          style={{
                            marginTop: 6,
                            fontFamily: 'monospace',
                            fontSize: 11,
                            color: colors.foregroundMuted,
                          }}
                        >
                          范围{' '}
                          {field.min !== null && field.min !== undefined
                            ? formatNumericValue(field.min)
                            : '-∞'}{' '}
                          ~{' '}
                          {field.max !== null && field.max !== undefined
                            ? formatNumericValue(field.max)
                            : '+∞'}
                        </Text>
                      ) : null}
                      {ruleFooter}
                    </View>
                  );
                }

                if (field.type === 'tags') {
                  const tags = resolveTagsFieldValue(field, values);
                  return (
                    <View
                      key={field.key}
                      testID={`workspace-state-field-${field.key}`}
                      style={cardStyle}
                    >
                      <View style={styles.fieldTopRow}>
                        <View style={styles.fieldTitleCol}>
                          <Text
                            style={{
                              fontSize: 14,
                              fontWeight: '600',
                              color: colors.foreground,
                            }}
                          >
                            {field.label}
                          </Text>
                          {badges}
                        </View>
                        <Text
                          style={{
                            fontFamily: 'monospace',
                            fontSize: 11.5,
                            color: colors.foregroundMuted,
                          }}
                        >
                          {tags.length} 项
                        </Text>
                      </View>

                      <View style={styles.tagsFlow}>
                        {tags.length === 0 ? (
                          <Text
                            style={{
                              fontSize: 12.5,
                              color: colors.foregroundExtraMuted,
                            }}
                          >
                            暂无条目
                          </Text>
                        ) : (
                          tags.map((tag) => (
                            <View
                              key={tag}
                              style={[
                                styles.tagItem,
                                {
                                  backgroundColor: colors.background,
                                  borderColor: colors.border,
                                  borderRadius: radii.pill,
                                },
                              ]}
                            >
                              <Text
                                style={{
                                  fontSize: 12,
                                  fontWeight: '500',
                                  color: colors.foreground,
                                }}
                              >
                                {tag}
                              </Text>
                            </View>
                          ))
                        )}
                      </View>
                      {ruleFooter}
                    </View>
                  );
                }

                // text 字段
                const textVal = formatStateScalar(resolveFieldValue(field, values));
                return (
                  <View
                    key={field.key}
                    testID={`workspace-state-field-${field.key}`}
                    style={cardStyle}
                  >
                    <View style={styles.fieldTitleCol}>
                      <Text
                        style={{
                          fontSize: 14,
                          fontWeight: '600',
                          color: colors.foreground,
                        }}
                      >
                        {field.label}
                      </Text>
                      {badges}
                    </View>
                    <View
                      style={[
                        styles.textValBox,
                        {
                          backgroundColor: colors.background,
                          borderColor: colors.borderSubtle,
                          borderRadius: radii.md,
                        },
                      ]}
                    >
                      <Text
                        selectable
                        style={{
                          fontSize: 13.5,
                          lineHeight: 20,
                          color: colors.foreground,
                        }}
                      >
                        {textVal}
                      </Text>
                    </View>
                    {ruleFooter}
                  </View>
                );
              })}
            </View>
          </View>
        ))
      )}

      {/* 最近一轮变动记录 */}
      {recentPatches.length > 0 ? (
        <View
          style={[
            styles.recentSection,
            { borderTopColor: colors.border, paddingTop: spacing.md },
          ]}
        >
          <View style={styles.groupHeader}>
            <View style={styles.inlineRow}>
              <History size={14} color={colors.accent} />
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: '600',
                  color: colors.foregroundMuted,
                }}
              >
                最近变动记录
                {current && current.last_turn_index > 0
                  ? `（第 ${current.last_turn_index} 轮）`
                  : ''}
              </Text>
            </View>
            <Text
              style={{
                fontFamily: 'monospace',
                fontSize: 11,
                color: colors.foregroundExtraMuted,
              }}
            >
              {recentPatches.length} 条
            </Text>
          </View>

          <View style={{ gap: 10, marginTop: 8 }}>
            {recentPatches.map((item, idx) => {
              const isPositive = item.tone === 'positive';
              const isNegative = item.tone === 'negative';
              const pillFg = item.hidden
                ? colors.directorWarn
                : isPositive
                  ? colors.statusDotOnline
                  : isNegative
                    ? colors.danger
                    : colors.accent;
              const pillBg = item.hidden
                ? colors.warnSoft
                : isPositive
                  ? colors.statusDotOnlineSoft
                  : isNegative
                    ? colors.dangerSoft
                    : colors.accentSoft;

              const cleanDelta = item.deltaText.replace(/^→\s*/, '').trim();
              const isLongValue = cleanDelta.length > 14;
              const isNumericDelta = /^[+-]\d+(?:\.\d+)?$/.test(cleanDelta);
              const displayDeltaText = isNumericDelta
                ? item.deltaText
                : item.deltaText.replace(/^([+-])([^\s\d])/, '$1 $2');

              // 避免超长 transitionText 与 reason 同行挤压，超过 22 字符自动独立成行展示
              const isLongTransition = Boolean(
                item.transitionText && item.transitionText.length > 22,
              );
              const beforeText =
                isLongValue && item.transitionText?.includes(' → ')
                  ? item.transitionText.split(' → ')[0]?.trim() || null
                  : null;

              return (
                <View
                  key={`${item.key}-${idx}`}
                  style={[
                    styles.patchCard,
                    {
                      backgroundColor: item.hidden ? colors.warnSoft : colors.card,
                      borderColor: item.hidden
                        ? colors.directorWarn
                        : colors.border,
                      borderStyle: item.hidden ? 'dashed' : 'solid',
                      borderRadius: radii.card,
                    },
                  ]}
                >
                  {/* 第一行：严格左右对齐（左侧语义圆点 + 字段名，右侧紧凑胶囊） */}
                  <View style={styles.patchTop}>
                    <View style={styles.patchLabelGroup}>
                      <View
                        style={[
                          styles.patchSemanticDot,
                          { backgroundColor: pillFg },
                        ]}
                      />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 13.5,
                          fontWeight: '600',
                          color: item.hidden
                            ? colors.directorWarn
                            : colors.foreground,
                          flexShrink: 1,
                        }}
                      >
                        {item.label}
                      </Text>
                      {item.hidden ? (
                        <PillBadge label="隐藏" tone="warn" />
                      ) : null}
                    </View>

                    {!isLongValue ? (
                      <View
                        style={[
                          styles.patchDeltaPill,
                          {
                            backgroundColor: pillBg,
                            borderRadius: radii.pill,
                          },
                        ]}
                      >
                        {isNumericDelta && isPositive ? (
                          <TrendingUp size={11} color={pillFg} />
                        ) : isNumericDelta && isNegative ? (
                          <TrendingDown size={11} color={pillFg} />
                        ) : null}
                        <Text
                          numberOfLines={1}
                          style={{
                            fontFamily: isNumericDelta ? 'monospace' : undefined,
                            fontSize: 12,
                            fontWeight: '700',
                            color: pillFg,
                            maxWidth: 180,
                          }}
                        >
                          {displayDeltaText}
                        </Text>
                      </View>
                    ) : (
                      <View
                        style={[
                          styles.patchDeltaPill,
                          {
                            backgroundColor: pillBg,
                            borderRadius: radii.pill,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 10.5,
                            fontWeight: '600',
                            color: pillFg,
                          }}
                        >
                          已更新
                        </Text>
                      </View>
                    )}
                  </View>

                  {/* 长文本内容区（如心声）：严格左对齐的左竖线柔底引用块 */}
                  {isLongValue ? (
                    <View
                      style={[
                        styles.patchLongValueBox,
                        {
                          backgroundColor: item.hidden
                            ? hiddenQuoteBg
                            : longQuoteBg,
                          borderLeftColor: pillFg,
                          borderRadius: radii.sm,
                        },
                      ]}
                    >
                      <Text
                        selectable
                        style={{
                          fontSize: 13.5,
                          lineHeight: 20.5,
                          color: item.hidden
                            ? colors.directorWarn
                            : colors.foreground,
                        }}
                      >
                        {cleanDelta}
                      </Text>
                    </View>
                  ) : null}

                  {/* 长文本变更前快照：规整缩进、紧凑防溢出 */}
                  {isLongValue && beforeText ? (
                    <Text
                      numberOfLines={2}
                      style={[
                        styles.patchBeforeText,
                        { color: colors.foregroundExtraMuted },
                      ]}
                    >
                      此前：{beforeText}
                    </Text>
                  ) : null}

                  {/* 变动原因与短流转值：规整左对齐，杜绝长文本互相挤压 */}
                  {item.reason || (!isLongValue && item.transitionText) ? (
                    isLongValue || isLongTransition ? (
                      <View style={styles.patchBottomStacked}>
                        {item.reason ? (
                          <Text
                            style={{
                              fontSize: 12,
                              lineHeight: 17.5,
                              color: item.hidden
                                ? colors.directorWarn
                                : colors.foregroundMuted,
                            }}
                          >
                            {item.reason}
                          </Text>
                        ) : null}
                        {!isLongValue && item.transitionText ? (
                          <Text
                            style={{
                              fontSize: 11.5,
                              lineHeight: 16.5,
                              color: colors.foregroundExtraMuted,
                            }}
                          >
                            {item.transitionText}
                          </Text>
                        ) : null}
                      </View>
                    ) : (
                      <View style={styles.patchBottom}>
                        <Text
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontSize: 12,
                            lineHeight: 17.5,
                            color: item.hidden
                              ? colors.directorWarn
                              : colors.foregroundMuted,
                          }}
                        >
                          {item.reason ?? '状态已更新'}
                        </Text>
                        {item.transitionText ? (
                          <Text
                            numberOfLines={1}
                            style={{
                              flexShrink: 0,
                              fontFamily: isNumericDelta
                                ? 'monospace'
                                : undefined,
                              fontSize: 11.5,
                              color: colors.foregroundExtraMuted,
                            }}
                          >
                            {item.transitionText}
                          </Text>
                        ) : null}
                      </View>
                    )
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  centerWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  bannerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  settingsLinkBtn: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  emptyGroupBox: {
    alignItems: 'center',
    paddingVertical: 20,
  },
  groupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
  },
  fieldCard: {
    borderWidth: 1,
    padding: 13,
  },
  fieldTopRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  fieldTitleCol: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  badgeWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 4,
  },
  gaugeTrack: {
    height: 7,
    borderRadius: 4,
    overflow: 'hidden',
    marginTop: 10,
  },
  gaugeFill: {
    height: '100%',
    borderRadius: 4,
  },
  gaugeMetaRow: {
    marginTop: 7,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  numberPill: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  tagsFlow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 9,
  },
  tagItem: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  textValBox: {
    marginTop: 8,
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  ruleFooter: {
    marginTop: 9,
    paddingTop: 7,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
  recentSection: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
  patchCard: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 11,
    gap: 6,
  },
  patchTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  patchLabelGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flex: 1,
    minWidth: 0,
  },
  patchSemanticDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  patchDeltaPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
    flexShrink: 0,
  },
  patchLongValueBox: {
    marginLeft: 13,
    borderLeftWidth: 2.5,
    paddingLeft: 10,
    paddingRight: 8,
    paddingVertical: 6.5,
  },
  patchBeforeText: {
    marginLeft: 13,
    fontSize: 11.5,
    lineHeight: 17,
  },
  patchBottom: {
    marginLeft: 13,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  patchBottomStacked: {
    marginLeft: 13,
    gap: 3,
  },
});
