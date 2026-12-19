import React, { memo, useEffect, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { Brain, ChevronDown, ChevronRight, Lock } from 'lucide-react-native';
import { formatDurationMs } from '@/lib/utils';
import { useTheme } from '@/theme';

export interface ThinkingSegment {
  content: string;
  redacted?: boolean;
}

export interface ThinkingBlockProps {
  /** 单段思考文本（向后兼容） */
  content?: string;
  /** 同一回合多步 ReAct 推理分段，整合至单一折叠面板 */
  segments?: ThinkingSegment[];
  /** 是否正在流式思考中 */
  isThinking?: boolean;
  /** 正文是否已经开始输出（未手动切换时自动折叠） */
  hasResponseStarted?: boolean;
  /** 已完成的思考耗时（毫秒） */
  durationMs?: number | null;
  /** 流式思考起始时间戳（毫秒） */
  startedAt?: number | null;
  /** 前序 ReAct 步骤累计思考时长（毫秒） */
  baseElapsedMs?: number;
  /** 是否为上游脱敏思考块 */
  redacted?: boolean;
  /** 初始默认展开状态 */
  defaultExpanded?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * 可折叠流式思考面板：
 * - 正文开始吐字前自动展开并实时计时，开始吐正文后自动折叠；
 * - 一旦用户手动点击展开/收起，严格尊重用户选择不再覆盖；
 * - 完整兼容多步 ReAct 分段与服务商脱敏（redacted）提示。
 */
export const ThinkingBlock = memo(function ThinkingBlock({
  content = '',
  segments,
  isThinking = false,
  hasResponseStarted = false,
  durationMs = null,
  startedAt = null,
  baseElapsedMs = 0,
  redacted = false,
  defaultExpanded,
  style,
}: ThinkingBlockProps) {
  const { colors, isDark, radii, typography } = useTheme();
  const blockBg = isDark ? '#1D1E24' : '#F6F8FB';
  const blockBorder = isThinking ? colors.accent : isDark ? '#2B2C35' : '#E5E9F0';

  const initialExpanded =
    defaultExpanded !== undefined
      ? defaultExpanded
      : isThinking && !hasResponseStarted;

  const [expanded, setExpanded] = useState<boolean>(initialExpanded);
  const userToggledRef = useRef(false);
  const prevHasResponseRef = useRef(hasResponseStarted);
  const [liveElapsedMs, setLiveElapsedMs] = useState<number>(() =>
    startedAt ? baseElapsedMs + Math.max(0, Date.now() - startedAt) : baseElapsedMs,
  );

  // 流式思考期间按 250ms 节拍刷新耗时显示
  useEffect(() => {
    if (!isThinking || !startedAt) {
      return;
    }
    const updateElapsed = () => {
      setLiveElapsedMs(baseElapsedMs + Math.max(0, Date.now() - startedAt));
    };
    updateElapsed();
    const timer = setInterval(updateElapsed, 250);
    return () => {
      clearInterval(timer);
    };
  }, [baseElapsedMs, isThinking, startedAt]);

  // 正文开始输出时自动折叠，但尊重用户手动操作
  useEffect(() => {
    if (userToggledRef.current) {
      prevHasResponseRef.current = hasResponseStarted;
      return;
    }
    if (isThinking && !hasResponseStarted) {
      setExpanded(true);
    } else if (!prevHasResponseRef.current && hasResponseStarted) {
      setExpanded(false);
    }
    prevHasResponseRef.current = hasResponseStarted;
  }, [isThinking, hasResponseStarted]);

  const normalizedSegments: ThinkingSegment[] =
    segments && segments.length > 0
      ? segments
          .map((seg) => ({
            content: (seg.content ?? '').trim(),
            redacted: Boolean(seg.redacted),
          }))
          .filter((seg) => Boolean(seg.content) || seg.redacted)
      : content.trim() || redacted
        ? [{ content: content.trim(), redacted }]
        : [];

  if (normalizedSegments.length === 0 && !isThinking) {
    return null;
  }

  const allRedacted =
    normalizedSegments.length > 0 &&
    normalizedSegments.every((seg) => seg.redacted && !seg.content);

  const displayDurationMs =
    durationMs !== null && durationMs !== undefined
      ? durationMs
      : isThinking && startedAt
        ? liveElapsedMs
        : null;

  const titleText = allRedacted
    ? '思考过程已脱敏隐藏'
    : isThinking
      ? '深度思考中...'
      : '思考过程';

  const handleToggle = () => {
    userToggledRef.current = true;
    setExpanded((prev) => !prev);
  };

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: blockBg,
          borderColor: blockBorder,
          borderRadius: radii.md,
        },
        style,
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${titleText}，点击${expanded ? '收起' : '展开'}`}
        onPress={handleToggle}
        style={({ pressed }) => [
          styles.header,
          pressed && { backgroundColor: colors.surfaceActive },
        ]}
      >
        <View style={styles.headerLeft}>
          <View
            style={[
              styles.iconBadge,
              {
                backgroundColor: allRedacted ? colors.sidebar : colors.accentSoft,
                borderRadius: radii.sm,
              },
            ]}
          >
            {allRedacted ? (
              <Lock size={12.5} color={colors.foregroundMuted} />
            ) : (
              <Brain size={13} color={colors.accent} />
            )}
          </View>
          <Text
            numberOfLines={1}
            style={{
              fontSize: 12.5,
              fontWeight: '600',
              color: colors.foreground,
              flexShrink: 1,
            }}
          >
            {titleText}
          </Text>

          {normalizedSegments.length > 1 ? (
            <View
              style={[
                styles.chip,
                {
                  backgroundColor: colors.accentSoft,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: '600',
                  color: colors.accent,
                }}
              >
                {normalizedSegments.length} 步
              </Text>
            </View>
          ) : null}

          {displayDurationMs !== null && displayDurationMs > 0 ? (
            <View
              style={[
                styles.chip,
                {
                  backgroundColor: colors.sidebar,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 11,
                  color: colors.foregroundMuted,
                  fontVariant: ['tabular-nums'],
                }}
              >
                {formatDurationMs(displayDurationMs)}
              </Text>
            </View>
          ) : null}
        </View>

        <View style={styles.headerRight}>
          <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
            {expanded ? '收起' : '展开'}
          </Text>
          {expanded ? (
            <ChevronDown size={14} color={colors.foregroundMuted} />
          ) : (
            <ChevronRight size={14} color={colors.foregroundMuted} />
          )}
        </View>
      </Pressable>

      {expanded ? (
        <View
          style={[
            styles.body,
            { borderTopColor: colors.borderSubtle },
          ]}
        >
          <View
            style={[
              styles.bodyGuideWrap,
              { borderLeftColor: isDark ? '#323542' : '#CBD5E1' },
            ]}
          >
            <ScrollView
              nestedScrollEnabled
              style={styles.bodyScroll}
              showsVerticalScrollIndicator={false}
            >
            {normalizedSegments.length === 0 ? (
              <Text
                style={[
                  typography.secondary,
                  { color: colors.foregroundMuted },
                ]}
              >
                {isThinking ? '正在整理思路...' : ''}
              </Text>
            ) : normalizedSegments.length === 1 ? (
              normalizedSegments[0].redacted && !normalizedSegments[0].content ? (
                <Text
                  style={[
                    typography.secondary,
                    { color: colors.foregroundMuted },
                  ]}
                >
                  该轮次的内部推理内容已由上游模型服务商脱敏隐藏，思维链签名已完整保留用于后续多轮推理延续。
                </Text>
              ) : (
                <Text
                  selectable
                  style={[
                    typography.secondary,
                    { color: colors.foregroundMuted },
                  ]}
                >
                  {normalizedSegments[0].content}
                </Text>
              )
            ) : (
              <View style={{ gap: 10 }}>
                {normalizedSegments.map((seg, idx) => (
                  <View
                    key={`think-seg-${idx}`}
                    style={[
                      idx > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth * 2,
                        borderTopColor: colors.borderSubtle,
                        paddingTop: 10,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: '600',
                        color: colors.foregroundExtraMuted,
                        marginBottom: 4,
                      }}
                    >
                      步骤 {idx + 1}
                    </Text>
                    <Text
                      selectable
                      style={[
                        typography.secondary,
                        { color: colors.foregroundMuted },
                      ]}
                    >
                      {seg.redacted && !seg.content
                        ? '该步骤内部推理已由上游模型服务商脱敏隐藏。'
                        : seg.content}
                    </Text>
                  </View>
                ))}
              </View>
            )}
            </ScrollView>
          </View>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 11,
    paddingVertical: 8.5,
    minHeight: 38,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flex: 1,
    minWidth: 0,
  },
  iconBadge: {
    width: 22,
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  chip: {
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  body: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 11,
    paddingVertical: 10,
  },
  bodyGuideWrap: {
    borderLeftWidth: 2,
    paddingLeft: 10,
  },
  bodyScroll: {
    maxHeight: 260,
  },
});
