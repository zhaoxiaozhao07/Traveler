import React from 'react';
import {
  Pressable,
  StyleSheet,
  Switch,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useTheme } from '@/theme';

export interface SwitchRowProps {
  title: string;
  description?: string;
  value: boolean;
  onValueChange: (nextValue: boolean) => void;
  disabled?: boolean;
  /** 标题右侧可选轻徽标 */
  badge?: React.ReactNode;
  /** 是否在底部绘制细分割线，默认 false */
  showDivider?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * 设置页通用开关行组件。
 */
export function SwitchRow({
  title,
  description,
  value,
  onValueChange,
  disabled = false,
  badge,
  showDivider = false,
  style,
  testID,
}: SwitchRowProps) {
  const { colors, spacing } = useTheme();

  const handleToggle = (next: boolean) => {
    if (disabled) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    onValueChange(next);
  };

  return (
    <Pressable
      testID={testID}
      disabled={disabled}
      onPress={() => handleToggle(!value)}
      style={[
        styles.row,
        {
          paddingVertical: spacing.md,
          borderBottomWidth: showDivider ? StyleSheet.hairlineWidth * 2 : 0,
          borderBottomColor: colors.borderSubtle,
          opacity: disabled ? 0.5 : 1,
        },
        style,
      ]}
    >
      <View style={styles.textColumn}>
        <View style={styles.titleRow}>
          <Text
            style={{
              fontSize: 14.5,
              lineHeight: 20,
              fontWeight: '500',
              color: colors.foreground,
              flexShrink: 1,
            }}
          >
            {title}
          </Text>
          {badge}
        </View>
        {description ? (
          <Text
            style={{
              marginTop: 3,
              fontSize: 12.5,
              lineHeight: 18,
              color: colors.foregroundMuted,
            }}
          >
            {description}
          </Text>
        ) : null}
      </View>

      <Switch
        value={value}
        disabled={disabled}
        onValueChange={handleToggle}
        trackColor={{
          false: colors.surfaceActive,
          true: colors.accent,
        }}
        thumbColor={colors.background}
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    minHeight: 48,
  },
  textColumn: {
    flex: 1,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
});
