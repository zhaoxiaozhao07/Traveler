import React from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { useTheme } from '@/theme';

export type PillBadgeTone =
  | 'neutral'
  | 'accent'
  | 'online'
  | 'running'
  | 'warn'
  | 'danger'
  | 'purple';

export interface PillBadgeProps {
  label: string;
  tone?: PillBadgeTone;
  size?: 'sm' | 'md';
  /** 是否在左侧渲染 6dp 等明度状态圆点 */
  dot?: boolean;
  /** 左侧自定义图标 */
  icon?: React.ReactNode;
  /** 是否使用极细描边 */
  bordered?: boolean;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<TextStyle>;
  testID?: string;
}

/**
 * 胶囊标签与状态徽标组件。
 */
export function PillBadge({
  label,
  tone = 'neutral',
  size = 'sm',
  dot = false,
  icon,
  bordered = false,
  onPress,
  style,
  textStyle,
  testID,
}: PillBadgeProps) {
  const { colors, radii, touchTarget } = useTheme();

  const paletteMap: Record<
    PillBadgeTone,
    { bg: string; fg: string; dotColor: string; border: string }
  > = {
    neutral: {
      bg: colors.sidebar,
      fg: colors.foregroundMuted,
      dotColor: colors.foregroundExtraMuted,
      border: colors.border,
    },
    accent: {
      bg: colors.accentSoft,
      fg: colors.accent,
      dotColor: colors.accent,
      border: colors.accent,
    },
    online: {
      bg: colors.statusDotOnlineSoft,
      fg: colors.statusDotOnline,
      dotColor: colors.statusDotOnline,
      border: colors.statusDotOnline,
    },
    running: {
      bg: colors.statusDotRunningSoft,
      fg: colors.statusDotRunning,
      dotColor: colors.statusDotRunning,
      border: colors.statusDotRunning,
    },
    warn: {
      bg: colors.warnSoft,
      fg: colors.directorWarn,
      dotColor: colors.directorWarn,
      border: colors.directorWarn,
    },
    danger: {
      bg: colors.dangerSoft,
      fg: colors.danger,
      dotColor: colors.danger,
      border: colors.danger,
    },
    purple: {
      bg: colors.editedPurpleSoft,
      fg: colors.editedPurple,
      dotColor: colors.editedPurple,
      border: colors.editedPurple,
    },
  };

  const palette = paletteMap[tone];
  const isMd = size === 'md';

  const containerStyle: ViewStyle = {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: palette.bg,
    borderRadius: radii.pill,
    paddingHorizontal: isMd ? 12 : 8,
    paddingVertical: isMd ? 5 : 3,
    gap: 5,
    borderWidth: bordered ? StyleSheet.hairlineWidth * 2 : 0,
    borderColor: bordered ? palette.border : 'transparent',
  };

  const content = (
    <>
      {dot ? (
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: palette.dotColor,
          }}
        />
      ) : null}
      {icon ? <View>{icon}</View> : null}
      <Text
        numberOfLines={1}
        style={[
          {
            color: palette.fg,
            fontSize: isMd ? 13 : 11.5,
            lineHeight: isMd ? 18 : 15,
            fontWeight: '600',
          },
          textStyle,
        ]}
      >
        {label}
      </Text>
    </>
  );

  if (onPress) {
    return (
      <Pressable
        testID={testID}
        onPress={onPress}
        hitSlop={touchTarget.hitSlop}
        style={({ pressed }) => [
          containerStyle,
          pressed && { opacity: 0.78 },
          style,
        ]}
      >
        {content}
      </Pressable>
    );
  }

  return (
    <View testID={testID} style={[containerStyle, style]}>
      {content}
    </View>
  );
}
