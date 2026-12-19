import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useQuery } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  Activity,
  Calendar,
  ChevronRight,
  Clock,
  EyeOff,
  Heart,
  MapPin,
  Sparkles,
  X,
} from 'lucide-react-native';
import { getCardState, queryKeys } from '@/api/endpoints';
import type { CardRecord, StateField, StatePatchRecord } from '@/api/types';
import { PillBadge } from '@/components/ui';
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
import { useStateHighlightStore, useUIStore } from '@/stores';
import { useTheme } from '@/theme';

export interface StateBarProps {
  card: CardRecord;
  /** 点击右侧箭头跳转至角色工作区「状态」页签 */
  onOpenStateWorkspace: () => void;
}

/** 变动角标弹性弹入动画胶囊（如 +2 / -1） */
function AnimatedDeltaBadge({
  text,
  bg,
  fg,
  pillRadius,
  mono = true,
}: {
  text: string;
  bg: string;
  fg: string;
  pillRadius: number;
  mono?: boolean;
}) {
  const scale = useSharedValue(0.6);
  const opacity = useSharedValue(0);

  useEffect(() => {
    scale.value = withSpring(1, { damping: 14, stiffness: 260 });
    opacity.value = withTiming(1, { duration: 180 });
  }, [opacity, scale, text]);

  const animStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ scale: scale.value }],
  }));

  return (
    <Animated.View
      style={[
        styles.deltaBadge,
        animStyle,
        {
          backgroundColor: bg,
          borderRadius: pillRadius,
        },
      ]}
    >
      <Text
        style={{
          fontFamily: mono ? 'monospace' : undefined,
          fontSize: 10,
          fontWeight: '700',
          color: fg,
        }}
      >
        {text}
      </Text>
    </Animated.View>
  );
}

/** 状态胶囊变动时的 1.4s 微光呼吸容器 */
function AnimatedCapsuleShell({
  highlighted,
  children,
}: {
  highlighted: boolean;
  children: React.ReactNode;
}) {
  const pulse = useSharedValue(1);

  useEffect(() => {
    if (highlighted) {
      pulse.value = withRepeat(
        withSequence(
          withTiming(1.03, { duration: 350 }),
          withTiming(1, { duration: 350 }),
        ),
        2,
        false,
      );
    } else {
      pulse.value = withTiming(1, { duration: 150 });
    }
  }, [highlighted, pulse]);

  const animStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pulse.value }],
  }));

  return <Animated.View style={animStyle}>{children}</Animated.View>;
}

/**
 * 顶部可横滑结构化状态条（StateBar）：
 * - 仅当 state_config.enabled 且存在可见 pinned 字段（调试视角含 hidden 置顶字段）时渲染；
 * - gauge 渲染进度条胶囊，number / text / tags 渲染紧凑信息胶囊；
 * - 联动 useStateHighlightStore 展示蓝色微光边框、触感反馈与 +2/-1 弹入角标；
 * - 点击任意胶囊弹出变动原因与数值详情浮层，右侧箭头直达工作区状态页签。
 */
export function StateBar({ card, onOpenStateWorkspace }: StateBarProps) {
  const { colors, radii, spacing, touchTarget } = useTheme();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const highlightRecord = useStateHighlightStore((s) => s.byCard[card.id]);

  const [inspectFieldKey, setInspectFieldKey] = useState<string | null>(null);
  const lastHapticHighlightAtRef = useRef<number>(0);

  const stateEnabledByCard = card.state_config?.enabled !== false;

  const { data: stateData } = useQuery({
    queryKey: queryKeys.cardState(card.id, directorDebugMode),
    queryFn: () => getCardState(card.id, directorDebugMode),
    enabled: stateEnabledByCard,
    staleTime: 10_000,
  });

  // 收到新的 state_updated 高亮事件时触发轻触感反馈
  useEffect(() => {
    if (
      highlightRecord &&
      highlightRecord.updatedAt > lastHapticHighlightAtRef.current
    ) {
      lastHapticHighlightAtRef.current = highlightRecord.updatedAt;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
  }, [highlightRecord]);

  // 切卡或切视角关闭详情浮层
  useEffect(() => {
    setInspectFieldKey(null);
  }, [card.id, directorDebugMode]);

  // 过滤出当前视角可见的 pinned 字段
  const pinnedFields = useMemo<StateField[]>(() => {
    if (
      !stateEnabledByCard ||
      !stateData?.enabled ||
      !stateData.has_schema ||
      !stateData.schema
    ) {
      return [];
    }
    return stateData.schema.fields.filter((field) => {
      if (!field.pinned) {
        return false;
      }
      if (!directorDebugMode && field.hidden) {
        return false;
      }
      return true;
    });
  }, [directorDebugMode, stateData, stateEnabledByCard]);

  // 最近一轮持久化 patch 索引
  const lastPatchByKey = useMemo(() => {
    const map = new Map<string, StatePatchRecord>();
    const rawPatches = stateData?.current?.last_patches ?? [];
    for (const patch of rawPatches) {
      if (!patch || !patch.key) {
        continue;
      }
      if (!directorDebugMode && patch.hidden) {
        continue;
      }
      map.set(patch.key, patch);
    }
    return map;
  }, [directorDebugMode, stateData?.current?.last_patches]);

  const getActiveHighlightPatch = useCallback(
    (field: StateField): StatePatchRecord | null => {
      if (!highlightRecord) {
        return null;
      }
      const liveItem = highlightRecord.byKey[field.key];
      if (liveItem) {
        return liveItem.patch;
      }
      if (directorDebugMode && field.hidden && highlightRecord.hasHiddenChanges) {
        const persisted = lastPatchByKey.get(field.key);
        if (persisted) {
          const sameTurn =
            highlightRecord.turnIndex === null ||
            stateData?.current?.last_turn_index === highlightRecord.turnIndex;
          if (sameTurn) {
            return persisted;
          }
        }
      }
      return null;
    },
    [
      directorDebugMode,
      highlightRecord,
      lastPatchByKey,
      stateData?.current?.last_turn_index,
    ],
  );

  const inspectDetail = useMemo(() => {
    if (!inspectFieldKey) {
      return null;
    }
    const field = pinnedFields.find((f) => f.key === inspectFieldKey);
    if (!field) {
      return null;
    }
    const activePatch = getActiveHighlightPatch(field);
    const chosenPatch = activePatch ?? lastPatchByKey.get(field.key) ?? null;
    const formattedPatch: FormattedPatchInfo | null = chosenPatch
      ? formatStatePatch(chosenPatch, field.label)
      : null;

    return {
      field,
      rawValue: resolveFieldValue(field, stateData?.current?.values),
      patch: formattedPatch,
      isLiveHighlight: Boolean(activePatch),
    };
  }, [
    getActiveHighlightPatch,
    inspectFieldKey,
    lastPatchByKey,
    pinnedFields,
    stateData?.current?.values,
  ]);

  if (pinnedFields.length === 0) {
    return null;
  }

  const values = stateData?.current?.values;

  const getDeltaColors = (tone: FormattedPatchInfo['tone'], hidden: boolean) => {
    if (hidden) {
      return { bg: colors.warnSoft, fg: colors.directorWarn };
    }
    if (tone === 'positive') {
      return { bg: colors.statusDotOnlineSoft, fg: colors.statusDotOnline };
    }
    if (tone === 'negative') {
      return { bg: colors.dangerSoft, fg: colors.danger };
    }
    return { bg: colors.accentSoft, fg: colors.accent };
  };

  const renderSemanticIcon = (field: StateField) => {
    const keyAndLabel = `${field.key} ${field.label}`.toLowerCase();
    if (keyAndLabel.includes('date') || keyAndLabel.includes('日期') || keyAndLabel.includes('星期')) {
      return <Calendar size={11} color={colors.foregroundMuted} />;
    }
    if (keyAndLabel.includes('time') || keyAndLabel.includes('时间')) {
      return <Clock size={11} color={colors.foregroundMuted} />;
    }
    if (keyAndLabel.includes('loc') || keyAndLabel.includes('地点') || keyAndLabel.includes('位置')) {
      return <MapPin size={11} color={colors.foregroundMuted} />;
    }
    if (keyAndLabel.includes('favor') || keyAndLabel.includes('好感') || keyAndLabel.includes('trust') || keyAndLabel.includes('信任')) {
      return <Heart size={11} color={colors.accent} />;
    }
    if (keyAndLabel.includes('press') || keyAndLabel.includes('压力') || keyAndLabel.includes('情绪')) {
      return <Activity size={11} color={colors.foregroundMuted} />;
    }
    return null;
  };

  return (
    <View
      testID="chat-state-bar"
      style={[
        styles.barOuter,
        {
          backgroundColor: colors.card,
          borderBottomColor: colors.border,
        },
      ]}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.scrollView}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingLeft: spacing.md, paddingRight: spacing.md },
        ]}
      >
        {pinnedFields.map((field) => {
          const isHidden = Boolean(field.hidden);
          const activePatch = getActiveHighlightPatch(field);
          const lastPatch = lastPatchByKey.get(field.key) ?? null;
          const formattedActive = activePatch
            ? formatStatePatch(activePatch, field.label)
            : null;
          const isHighlighted = Boolean(formattedActive);

          const capsuleBg = isHidden
            ? colors.warnSoft
            : isHighlighted
              ? colors.accentSoft
              : colors.background;
          const capsuleBorder = isHighlighted
            ? colors.accent
            : isHidden
              ? colors.directorWarn
              : colors.border;

          if (field.type === 'gauge') {
            const numVal = resolveNumericFieldValue(field, values);
            const minVal = field.min ?? 0;
            const maxVal = field.max ?? 100;
            const percent = computeGaugePercent(numVal, minVal, maxVal);
            const deltaColors = formattedActive
              ? getDeltaColors(formattedActive.tone, formattedActive.hidden)
              : null;

            return (
              <AnimatedCapsuleShell key={field.key} highlighted={isHighlighted}>
                <Pressable
                  testID={`state-capsule-${field.key}`}
                  onPress={() => setInspectFieldKey(field.key)}
                  style={[
                    styles.gaugeCapsule,
                    {
                      backgroundColor: capsuleBg,
                      borderColor: capsuleBorder,
                      borderWidth: isHighlighted ? 1.5 : StyleSheet.hairlineWidth * 2,
                      borderRadius: radii.card,
                    },
                  ]}
                >
                  <View style={styles.gaugeHeader}>
                    <View style={styles.labelInline}>
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 11,
                          fontWeight: '500',
                          color: colors.foregroundMuted,
                        }}
                      >
                        {field.label}
                      </Text>
                      {isHidden ? (
                        <EyeOff size={10} color={colors.directorWarn} />
                      ) : null}
                    </View>

                    <View style={styles.valueInline}>
                      <Text
                        style={{
                          fontFamily: 'monospace',
                          fontSize: 11.5,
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
                          /{formatNumericValue(maxVal)}
                        </Text>
                      </Text>
                      {formattedActive && deltaColors ? (
                        <AnimatedDeltaBadge
                          text={formattedActive.deltaText}
                          bg={deltaColors.bg}
                          fg={deltaColors.fg}
                          pillRadius={radii.pill}
                        />
                      ) : null}
                    </View>
                  </View>

                  <View
                    style={[
                      styles.progressTrack,
                      { backgroundColor: colors.sidebar },
                    ]}
                  >
                    <View
                      style={[
                        styles.progressFill,
                        {
                          width: `${percent}%`,
                          backgroundColor: isHidden
                            ? colors.directorWarn
                            : colors.accent,
                        },
                      ]}
                    />
                  </View>
                </Pressable>
              </AnimatedCapsuleShell>
            );
          }

          if (field.type === 'number') {
            const numVal = resolveNumericFieldValue(field, values);
            const deltaColors = formattedActive
              ? getDeltaColors(formattedActive.tone, formattedActive.hidden)
              : null;

            return (
              <AnimatedCapsuleShell key={field.key} highlighted={isHighlighted}>
                <Pressable
                  testID={`state-capsule-${field.key}`}
                  onPress={() => setInspectFieldKey(field.key)}
                  style={[
                    styles.compactCapsule,
                    {
                      backgroundColor: capsuleBg,
                      borderColor: capsuleBorder,
                      borderWidth: isHighlighted ? 1.5 : StyleSheet.hairlineWidth * 2,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  {renderSemanticIcon(field)}
                  <Text
                    style={{
                      fontSize: 11.5,
                      fontWeight: '500',
                      color: colors.foregroundMuted,
                    }}
                  >
                    {field.label}
                  </Text>
                  {isHidden ? <EyeOff size={10} color={colors.directorWarn} /> : null}
                  <Text
                    style={{
                      fontFamily: 'monospace',
                      fontSize: 12.5,
                      fontWeight: '700',
                      color: colors.foreground,
                    }}
                  >
                    {formatNumericValue(numVal)}
                  </Text>
                  {formattedActive && deltaColors ? (
                    <AnimatedDeltaBadge
                      text={formattedActive.deltaText}
                      bg={deltaColors.bg}
                      fg={deltaColors.fg}
                      pillRadius={radii.pill}
                    />
                  ) : null}
                </Pressable>
              </AnimatedCapsuleShell>
            );
          }

          if (field.type === 'tags') {
            const tags = resolveTagsFieldValue(field, values);
            const visibleTags = tags.slice(0, 2);
            const restCount = Math.max(0, tags.length - visibleTags.length);
            const deltaColors = formattedActive
              ? getDeltaColors(formattedActive.tone, formattedActive.hidden)
              : null;

            return (
              <AnimatedCapsuleShell key={field.key} highlighted={isHighlighted}>
                <Pressable
                  testID={`state-capsule-${field.key}`}
                  onPress={() => setInspectFieldKey(field.key)}
                  style={[
                    styles.compactCapsule,
                    {
                      backgroundColor: capsuleBg,
                      borderColor: capsuleBorder,
                      borderWidth: isHighlighted ? 1.5 : StyleSheet.hairlineWidth * 2,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  {renderSemanticIcon(field)}
                  <Text
                    style={{
                      fontSize: 11.5,
                      fontWeight: '500',
                      color: colors.foregroundMuted,
                    }}
                  >
                    {field.label}
                  </Text>
                  {isHidden ? <EyeOff size={10} color={colors.directorWarn} /> : null}
                  {visibleTags.length === 0 ? (
                    <Text
                      style={{
                        fontSize: 11.5,
                        color: colors.foregroundExtraMuted,
                      }}
                    >
                      无
                    </Text>
                  ) : (
                    <View style={styles.tagsRow}>
                      {visibleTags.map((tag) => (
                        <View
                          key={tag}
                          style={[
                            styles.tagChip,
                            {
                              backgroundColor: colors.sidebar,
                              borderRadius: radii.sm,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 11,
                              fontWeight: '500',
                              color: colors.foreground,
                              maxWidth: 72,
                            }}
                          >
                            {tag}
                          </Text>
                        </View>
                      ))}
                      {restCount > 0 ? (
                        <Text
                          style={{
                            fontFamily: 'monospace',
                            fontSize: 10.5,
                            color: colors.foregroundMuted,
                          }}
                        >
                          +{restCount}
                        </Text>
                      ) : null}
                    </View>
                  )}
                  {formattedActive && deltaColors ? (
                    <AnimatedDeltaBadge
                      text={formattedActive.deltaText}
                      bg={deltaColors.bg}
                      fg={deltaColors.fg}
                      pillRadius={radii.pill}
                      mono={false}
                    />
                  ) : null}
                </Pressable>
              </AnimatedCapsuleShell>
            );
          }

          // text 字段
          const textVal = formatStateScalar(resolveFieldValue(field, values));
          return (
            <AnimatedCapsuleShell key={field.key} highlighted={isHighlighted}>
              <Pressable
                testID={`state-capsule-${field.key}`}
                onPress={() => setInspectFieldKey(field.key)}
                style={[
                  styles.compactCapsule,
                  {
                    backgroundColor: capsuleBg,
                    borderColor: capsuleBorder,
                    borderWidth: isHighlighted ? 1.5 : StyleSheet.hairlineWidth * 2,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                {renderSemanticIcon(field)}
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: '500',
                    color: colors.foregroundMuted,
                  }}
                >
                  {field.label}
                </Text>
                {isHidden ? <EyeOff size={10} color={colors.directorWarn} /> : null}
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 12,
                    fontWeight: '600',
                    color: colors.foreground,
                    maxWidth: 110,
                  }}
                >
                  {textVal}
                </Text>
                {formattedActive ? (
                  <PillBadge label="已更新" tone={isHidden ? 'warn' : 'accent'} />
                ) : lastPatch?.reason ? (
                  <Sparkles size={11} color={colors.foregroundExtraMuted} />
                ) : null}
              </Pressable>
            </AnimatedCapsuleShell>
          );
        })}
      </ScrollView>

      {/* 右侧固定展开按钮：清晰隔离避免遮挡最后一个胶囊，点击直达工作区「状态」页签 */}
      <View
        style={[
          styles.arrowWrap,
          {
            backgroundColor: colors.card,
            borderLeftColor: colors.border,
          },
        ]}
      >
        <Pressable
          testID="state-bar-open-workspace-btn"
          accessibilityRole="button"
          accessibilityLabel="查看完整结构化状态面板"
          onPress={onOpenStateWorkspace}
          hitSlop={touchTarget.hitSlop}
          style={({ pressed }) => [
            styles.arrowBtn,
            {
              borderRadius: radii.md,
              backgroundColor: pressed ? colors.surfaceActive : colors.background,
              borderColor: colors.border,
            },
          ]}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: '600',
              color: colors.foregroundMuted,
            }}
          >
            全部
          </Text>
          <ChevronRight size={13} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      {/* 点击胶囊后弹出的变动原因浮层 */}
      <Modal
        visible={Boolean(inspectDetail)}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setInspectFieldKey(null)}
      >
        <View style={styles.modalRoot}>
          <Pressable
            style={[styles.modalBackdrop, { backgroundColor: colors.overlay }]}
            onPress={() => setInspectFieldKey(null)}
          />
          {inspectDetail ? (
            <View
              testID="state-bar-detail-popover"
              style={[
                styles.popoverCard,
                {
                  backgroundColor: colors.background,
                  borderColor: colors.border,
                  borderRadius: radii.card,
                  padding: spacing.lg,
                },
              ]}
            >
              <View style={styles.popoverHeader}>
                <View style={styles.popoverTitleRow}>
                  <Text
                    style={{
                      fontSize: 15.5,
                      fontWeight: '600',
                      color: colors.foreground,
                    }}
                  >
                    {inspectDetail.field.label}
                  </Text>
                  {inspectDetail.field.hidden ? (
                    <PillBadge label="隐藏指标" tone="warn" />
                  ) : null}
                </View>
                <Pressable
                  onPress={() => setInspectFieldKey(null)}
                  hitSlop={touchTarget.hitSlop}
                >
                  <X size={18} color={colors.foregroundMuted} />
                </Pressable>
              </View>

              <Text
                style={{
                  marginTop: spacing.sm,
                  fontSize: 13.5,
                  lineHeight: 20,
                  color: colors.foreground,
                }}
              >
                <Text style={{ color: colors.foregroundMuted }}>当前值：</Text>
                {inspectDetail.field.type === 'gauge'
                  ? `${formatNumericValue(
                      resolveNumericFieldValue(inspectDetail.field, values),
                    )} / ${formatNumericValue(inspectDetail.field.max ?? 100)}`
                  : formatStateScalar(inspectDetail.rawValue)}
              </Text>

              {inspectDetail.patch ? (
                <View
                  style={[
                    styles.patchDetailBox,
                    {
                      backgroundColor: colors.card,
                      borderColor: colors.border,
                      borderRadius: radii.md,
                      marginTop: spacing.md,
                    },
                  ]}
                >
                  <View style={styles.patchDetailTop}>
                    <Text
                      style={{
                        fontSize: 11.5,
                        fontWeight: '600',
                        color: colors.foregroundMuted,
                      }}
                    >
                      {inspectDetail.isLiveHighlight ? '刚刚变动' : '最近变动'}
                    </Text>
                    <Text
                      style={{
                        fontFamily: 'monospace',
                        fontSize: 12,
                        fontWeight: '600',
                        color: colors.accent,
                      }}
                    >
                      {inspectDetail.patch.transitionText ||
                        inspectDetail.patch.deltaText}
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
                    {inspectDetail.patch.reason || '无附加变动说明'}
                  </Text>
                </View>
              ) : (
                <Text
                  style={{
                    marginTop: spacing.sm,
                    fontSize: 12.5,
                    color: colors.foregroundMuted,
                  }}
                >
                  最近一轮无数值变动记录
                </Text>
              )}

              {directorDebugMode &&
              inspectDetail.field.visible_to_main === false ? (
                <Text
                  style={{
                    marginTop: spacing.sm,
                    fontSize: 11.5,
                    color: colors.directorWarn,
                  }}
                >
                  仅导演可见（不注入主演员上下文）
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  barOuter: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
    minHeight: 46,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
  },
  gaugeCapsule: {
    minWidth: 118,
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 5,
  },
  gaugeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  labelInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  valueInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  progressTrack: {
    height: 4,
    borderRadius: 2,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 2,
  },
  compactCapsule: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    minHeight: 32,
  },
  deltaBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  tagsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  tagChip: {
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  arrowWrap: {
    alignSelf: 'stretch',
    justifyContent: 'center',
    paddingHorizontal: 8,
    borderLeftWidth: StyleSheet.hairlineWidth * 2,
  },
  arrowBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  modalRoot: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  modalBackdrop: {
    ...StyleSheet.absoluteFillObject,
  },
  popoverCard: {
    width: '100%',
    maxWidth: 340,
    borderWidth: 1,
  },
  popoverHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  popoverTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
  },
  patchDetailBox: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    padding: 10,
  },
  patchDetailTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
});
