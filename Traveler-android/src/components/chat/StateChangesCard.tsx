import React, { memo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  Activity,
  ChevronDown,
  ChevronUp,
  EyeOff,
  TrendingDown,
  TrendingUp,
} from 'lucide-react-native';
import type { FormattedPatchInfo } from '@/lib/stateFormat';
import { useTheme } from '@/theme';

export interface StateChangesCardProps {
  /** 本轮可见的状态变动列表 */
  patches: FormattedPatchInfo[];
  /** 轮次编号，用于构造稳定 testID */
  turnIndex?: number;
  /** 是否默认展开，默认折叠以保持对话阅读区清爽 */
  defaultExpanded?: boolean;
  /** 可选受控展开态（用于列表持久化记忆，避免滚动回收丢失状态） */
  expanded?: boolean;
  /** 展开/收起切换回调 */
  onExpandedChange?: (expanded: boolean) => void;
}

/** 超过该字符长度视为长文本类变动（如心声/长描述），自动切换为双行阅读排版 */
const LONG_DELTA_THRESHOLD = 14;

/**
 * 本轮状态变动结构化卡片（StateChangesCard）：
 * - 默认折叠为紧凑单行顶栏，点击即可展开/收起全部变动明细；
 * - 数值增减（+2/-3）与短状态流转（→ 16:45）使用右侧语义色胶囊对齐展示；
 * - 长文本变动（如角色心声）自动采用双行左竖线引用块呈现，彻底消除杂乱折行；
 * - 变动原因（reason）统一左对齐排列于条目底部，清晰易读。
 */
export const StateChangesCard = memo(function StateChangesCard({
  patches,
  turnIndex,
  defaultExpanded = false,
  expanded: controlledExpanded,
  onExpandedChange,
}: StateChangesCardProps) {
  const { colors, isDark, radii } = useTheme();
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(defaultExpanded);
  const expanded =
    controlledExpanded !== undefined ? controlledExpanded : uncontrolledExpanded;

  const handleToggle = () => {
    const next = !expanded;
    if (controlledExpanded === undefined) {
      setUncontrolledExpanded(next);
    }
    onExpandedChange?.(next);
  };

  if (patches.length === 0) {
    return null;
  }

  const hasHidden = patches.some((p) => p.hidden);

  const cardBg = colors.card;
  const headerBg = colors.sidebar;
  const quoteBg = colors.accentSoft;
  const hiddenQuoteBg = colors.warnSoft;

  return (
    <View
      testID={
        turnIndex !== undefined ? `state-changes-card-${turnIndex}` : undefined
      }
      style={[
        styles.card,
        {
          backgroundColor: cardBg,
          borderColor: colors.border,
          borderRadius: radii.card,
        },
      ]}
    >
      {/* 卡片顶栏（点击切换展开/折叠） */}
      <Pressable
        testID={
          turnIndex !== undefined
            ? `state-changes-toggle-${turnIndex}`
            : undefined
        }
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={
          expanded
            ? `本轮状态变动，共 ${patches.length} 项，点击收起`
            : `本轮状态变动，共 ${patches.length} 项，点击展开`
        }
        onPress={handleToggle}
        style={({ pressed }) => [
          styles.header,
          {
            backgroundColor: headerBg,
            borderBottomWidth: expanded ? StyleSheet.hairlineWidth * 2 : 0,
            borderBottomColor: colors.borderSubtle,
            opacity: pressed ? 0.82 : 1,
          },
        ]}
      >
        <View style={styles.headerLeft}>
          <View
            style={[
              styles.headerIconWrap,
              {
                backgroundColor: colors.accentSoft,
                borderRadius: radii.sm,
              },
            ]}
          >
            <Activity size={12.5} color={colors.accent} />
          </View>
          <Text
            style={{
              fontSize: 12.5,
              fontWeight: '600',
              color: colors.foreground,
              letterSpacing: 0.2,
            }}
          >
            本轮状态变动
          </Text>
          {hasHidden ? (
            <View
              style={[
                styles.metaPill,
                {
                  backgroundColor: colors.warnSoft,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <EyeOff size={10} color={colors.directorWarn} />
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: '600',
                  color: colors.directorWarn,
                }}
              >
                含隐藏
              </Text>
            </View>
          ) : null}
        </View>

        <View style={styles.headerRight}>
          <View
            style={[
              styles.countBadge,
              {
                backgroundColor: colors.background,
                borderColor: colors.border,
                borderRadius: radii.pill,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: '600',
                color: colors.foregroundMuted,
                fontVariant: ['tabular-nums'],
              }}
            >
              {patches.length} 项
            </Text>
          </View>
          <View style={styles.toggleAction}>
            <Text
              style={{
                fontSize: 11.5,
                color: colors.foregroundMuted,
              }}
            >
              {expanded ? '收起' : '展开'}
            </Text>
            {expanded ? (
              <ChevronUp size={13.5} color={colors.foregroundMuted} />
            ) : (
              <ChevronDown size={13.5} color={colors.foregroundMuted} />
            )}
          </View>
        </View>
      </Pressable>

      {/* 展开后的对齐结构化条目列表 */}
      {expanded ? (
        <View style={styles.rowsWrap}>
          {patches.map((item, idx) => {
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

          const dotColor = pillFg;
          const cleanDelta = item.deltaText.replace(/^→\s*/, '').trim();
          const isLongValue = cleanDelta.length > LONG_DELTA_THRESHOLD;
          // 仅对纯数值增减展示趋势折线图标，列表类增删（如 -小野寺静）保持清爽文本胶囊
          const isNumericDelta = /^[+-]\d+(?:\.\d+)?$/.test(cleanDelta);
          const displayDeltaText = isNumericDelta
            ? item.deltaText
            : item.deltaText.replace(/^([+-])([^\s\d])/, '$1 $2');

          return (
            <View
              key={`${item.key}-${idx}`}
              style={[
                styles.row,
                idx > 0 && {
                  borderTopWidth: StyleSheet.hairlineWidth * 2,
                  borderTopColor: colors.borderSubtle,
                },
              ]}
            >
              {/* 第一行：严格左右对齐（左侧字段标签，右侧变动胶囊） */}
              <View style={styles.rowTop}>
                <View style={styles.labelGroup}>
                  <View
                    style={[styles.semanticDot, { backgroundColor: dotColor }]}
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 13,
                      fontWeight: '600',
                      color: item.hidden
                        ? colors.directorWarn
                        : colors.foreground,
                    }}
                  >
                    {item.label}
                  </Text>
                  {item.hidden ? (
                    <View
                      style={[
                        styles.hiddenTag,
                        {
                          backgroundColor: colors.warnSoft,
                          borderRadius: radii.xs,
                        },
                      ]}
                    >
                      <EyeOff size={9.5} color={colors.directorWarn} />
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: '600',
                          color: colors.directorWarn,
                        }}
                      >
                        隐藏
                      </Text>
                    </View>
                  ) : null}
                </View>

                {!isLongValue ? (
                  <View
                    style={[
                      styles.deltaPill,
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
                      styles.deltaPill,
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

              {/* 长文本变动内容区（如心声、详细描述）：左竖线柔底引用块 */}
              {isLongValue ? (
                <View
                  style={[
                    styles.longValueBox,
                    {
                      backgroundColor: item.hidden ? hiddenQuoteBg : quoteBg,
                      borderLeftColor: pillFg,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text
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

              {/* 变动原因说明：规整左对齐排布 */}
              {item.reason ? (
                <Text
                  style={[
                    styles.reasonText,
                    {
                      color: item.hidden
                        ? colors.directorWarn
                        : colors.foregroundMuted,
                    },
                  ]}
                >
                  {item.reason}
                </Text>
              ) : null}
            </View>
          );
          })}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    overflow: 'hidden',
    marginTop: 4,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flex: 1,
    minWidth: 0,
  },
  headerIconWrap: {
    width: 22,
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metaPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  toggleAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  countBadge: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 7,
    paddingVertical: 1.5,
  },
  rowsWrap: {
    paddingHorizontal: 12,
    paddingBottom: 3,
  },
  row: {
    paddingVertical: 9.5,
    gap: 5,
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  labelGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flexShrink: 1,
    minWidth: 0,
  },
  semanticDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  hiddenTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2.5,
    paddingHorizontal: 5,
    paddingVertical: 1.5,
  },
  deltaPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
    flexShrink: 0,
  },
  longValueBox: {
    marginLeft: 13,
    borderLeftWidth: 2.5,
    paddingLeft: 10,
    paddingRight: 8,
    paddingVertical: 6,
  },
  reasonText: {
    marginLeft: 13,
    fontSize: 12,
    lineHeight: 17.5,
  },
});
