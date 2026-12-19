import React from 'react';
import {
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useTheme } from '@/theme';

export type SurfaceCardVariant =
  | 'card'
  | 'sidebar'
  | 'background'
  | 'accent'
  | 'warn'
  | 'danger';

export interface SurfaceCardProps {
  children: React.ReactNode;
  variant?: SurfaceCardVariant;
  /** 是否保留内边距，默认 true */
  padded?: boolean;
  /** 是否绘制 1dp 精细边框，默认 true */
  bordered?: boolean;
  /** 圆角档位，默认使用 card (14dp) */
  radius?: 'md' | 'card' | 'sheet';
  onPress?: () => void;
  onLongPress?: () => void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * 统一语义平面卡片组件：
 * 遵循 Paseo / Orca 无弥散阴影、1dp 精细描边与中性灰阶表面阶梯规范。
 */
export function SurfaceCard({
  children,
  variant = 'card',
  padded = true,
  bordered = true,
  radius = 'card',
  onPress,
  onLongPress,
  disabled = false,
  style,
  testID,
}: SurfaceCardProps) {
  const { colors, radii, spacing } = useTheme();

  const backgroundMap: Record<SurfaceCardVariant, string> = {
    card: colors.card,
    sidebar: colors.sidebar,
    background: colors.background,
    accent: colors.accentSoft,
    warn: colors.warnSoft,
    danger: colors.dangerSoft,
  };

  const borderMap: Record<SurfaceCardVariant, string> = {
    card: colors.border,
    sidebar: colors.border,
    background: colors.border,
    accent: colors.accent,
    warn: colors.directorWarn,
    danger: colors.danger,
  };

  const baseStyle: ViewStyle = {
    backgroundColor: backgroundMap[variant],
    borderRadius: radii[radius],
    borderWidth: bordered ? StyleSheet.hairlineWidth * 2 : 0,
    borderColor: bordered ? borderMap[variant] : 'transparent',
    padding: padded ? spacing.md : 0,
  };

  if (onPress || onLongPress) {
    return (
      <Pressable
        testID={testID}
        disabled={disabled}
        onPress={onPress}
        onLongPress={onLongPress}
        style={({ pressed }) => [
          baseStyle,
          pressed && !disabled && { backgroundColor: colors.surfaceActive },
          disabled && { opacity: 0.55 },
          style,
        ]}
      >
        {children}
      </Pressable>
    );
  }

  return (
    <View testID={testID} style={[baseStyle, style]}>
      {children}
    </View>
  );
}
