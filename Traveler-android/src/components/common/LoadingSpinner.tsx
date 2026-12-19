import React from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useTheme } from '@/theme';

export interface LoadingSpinnerProps {
  size?: 'small' | 'large';
  label?: string;
  /** 是否占满父容器居中展示 */
  fullScreen?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * 统一加载指示器组件。
 */
export function LoadingSpinner({
  size = 'small',
  label,
  fullScreen = false,
  style,
  testID,
}: LoadingSpinnerProps) {
  const { colors, spacing } = useTheme();

  return (
    <View
      testID={testID}
      style={[
        styles.container,
        fullScreen && styles.fullScreen,
        { padding: spacing.lg },
        style,
      ]}
    >
      <ActivityIndicator size={size} color={colors.accent} />
      {label ? (
        <Text
          style={{
            marginTop: spacing.sm,
            fontSize: 13.5,
            lineHeight: 18,
            color: colors.foregroundMuted,
            textAlign: 'center',
          }}
        >
          {label}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  fullScreen: {
    flex: 1,
  },
});
