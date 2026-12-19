import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useTheme } from '@/theme';

export type PrimaryButtonVariant =
  | 'primary'
  | 'secondary'
  | 'outline'
  | 'ghost'
  | 'danger'
  | 'accent';

export interface PrimaryButtonProps {
  label: string;
  onPress: () => void;
  variant?: PrimaryButtonVariant;
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  disabled?: boolean;
  icon?: React.ReactNode;
  /** 是否占满父容器宽度 */
  fullWidth?: boolean;
  /** 是否使用全胶囊圆角 */
  pill?: boolean;
  /** 是否在点击时触发轻量触感反馈，默认 true */
  haptic?: boolean;
  style?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<TextStyle>;
  testID?: string;
}

/**
 * 核心操作按钮组件：
 * 主按钮采用墨黑/纯白高对比风格，并满足 Android 44dp 触控热区要求。
 */
export function PrimaryButton({
  label,
  onPress,
  variant = 'primary',
  size = 'md',
  loading = false,
  disabled = false,
  icon,
  fullWidth = false,
  pill = false,
  haptic = true,
  style,
  textStyle,
  testID,
}: PrimaryButtonProps) {
  const { colors, radii } = useTheme();
  const isDisabled = disabled || loading;

  const paletteMap: Record<
    PrimaryButtonVariant,
    { bg: string; fg: string; border: string }
  > = {
    primary: {
      bg: colors.primary,
      fg: colors.primaryFg,
      border: colors.primary,
    },
    accent: {
      bg: colors.accent,
      fg: '#FFFFFF',
      border: colors.accent,
    },
    secondary: {
      bg: colors.sidebar,
      fg: colors.foreground,
      border: colors.border,
    },
    outline: {
      bg: 'transparent',
      fg: colors.foreground,
      border: colors.border,
    },
    ghost: {
      bg: 'transparent',
      fg: colors.foregroundMuted,
      border: 'transparent',
    },
    danger: {
      bg: colors.danger,
      fg: '#FFFFFF',
      border: colors.danger,
    },
  };

  const sizeMap = {
    sm: { minHeight: 36, px: 12, fontSize: 13 },
    md: { minHeight: 44, px: 16, fontSize: 14.5 },
    lg: { minHeight: 48, px: 20, fontSize: 15.5 },
  }[size];

  const palette = paletteMap[variant];

  const handlePress = () => {
    if (isDisabled) {
      return;
    }
    if (haptic) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
    onPress();
  };

  return (
    <Pressable
      testID={testID}
      disabled={isDisabled}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      style={({ pressed }) => [
        styles.button,
        {
          minHeight: sizeMap.minHeight,
          paddingHorizontal: sizeMap.px,
          backgroundColor: palette.bg,
          borderColor: palette.border,
          borderWidth: palette.border === 'transparent' ? 0 : 1,
          borderRadius: pill ? radii.pill : radii.md,
          alignSelf: fullWidth ? 'stretch' : 'auto',
          opacity: isDisabled ? 0.5 : pressed ? 0.82 : 1,
        },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={palette.fg} />
      ) : icon ? (
        <View style={styles.iconSlot}>{icon}</View>
      ) : null}
      <Text
        numberOfLines={1}
        style={[
          {
            color: palette.fg,
            fontSize: sizeMap.fontSize,
            fontWeight: '600',
          },
          textStyle,
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  iconSlot: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
