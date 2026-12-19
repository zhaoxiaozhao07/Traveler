import React from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/theme';
import { PrimaryButton } from './PrimaryButton';

export interface EmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * 统一空状态占位视图组件。
 */
export function EmptyState({
  icon,
  title,
  description,
  actionLabel,
  onAction,
  style,
  testID,
}: EmptyStateProps) {
  const { colors, radii, spacing } = useTheme();

  return (
    <View testID={testID} style={[styles.container, { padding: spacing.xxl }, style]}>
      {icon ? (
        <View
          style={[
            styles.iconCircle,
            {
              backgroundColor: colors.sidebar,
              borderColor: colors.border,
              borderRadius: radii.pill,
            },
          ]}
        >
          {icon}
        </View>
      ) : null}

      <Text
        style={{
          marginTop: icon ? spacing.md : 0,
          fontSize: 16,
          lineHeight: 22,
          fontWeight: '600',
          color: colors.foreground,
          textAlign: 'center',
        }}
      >
        {title}
      </Text>

      {description ? (
        <Text
          style={{
            marginTop: spacing.xs,
            fontSize: 13.5,
            lineHeight: 20,
            color: colors.foregroundMuted,
            textAlign: 'center',
            maxWidth: 300,
          }}
        >
          {description}
        </Text>
      ) : null}

      {actionLabel && onAction ? (
        <View style={{ marginTop: spacing.lg }}>
          <PrimaryButton label={actionLabel} onPress={onAction} size="md" pill />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconCircle: {
    width: 52,
    height: 52,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
