import React from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useTheme } from '@/theme';

export interface SegmentedTabOption<T extends string = string> {
  value: T;
  label: string;
  badge?: string | number;
  disabled?: boolean;
}

export interface SegmentedTabsProps<T extends string = string> {
  options: readonly SegmentedTabOption<T>[];
  value: T;
  onChange: (nextValue: T) => void;
  /** 选项较多时可开启横向滚动（如设置页 4~5 页签） */
  scrollable?: boolean;
  size?: 'sm' | 'md';
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * 分段胶囊切换器组件。
 */
export function SegmentedTabs<T extends string = string>({
  options,
  value,
  onChange,
  scrollable = false,
  size = 'md',
  style,
  testID,
}: SegmentedTabsProps<T>) {
  const { colors, radii } = useTheme();
  const isSm = size === 'sm';

  const handleSelect = (opt: SegmentedTabOption<T>) => {
    if (opt.disabled || opt.value === value) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    onChange(opt.value);
  };

  const renderItem = (opt: SegmentedTabOption<T>) => {
    const active = opt.value === value;
    return (
      <Pressable
        key={opt.value}
        disabled={opt.disabled}
        onPress={() => handleSelect(opt)}
        style={({ pressed }) => [
          styles.tab,
          !scrollable && styles.tabFlex,
          {
            borderRadius: radii.md,
            paddingHorizontal: isSm ? 10 : 14,
            paddingVertical: isSm ? 6 : 8,
            backgroundColor: active ? colors.background : 'transparent',
            borderColor: active ? colors.border : 'transparent',
            borderWidth: active ? StyleSheet.hairlineWidth * 2 : 0,
            opacity: opt.disabled ? 0.45 : pressed && !active ? 0.72 : 1,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={{
            fontSize: isSm ? 13 : 13.5,
            fontWeight: active ? '600' : '500',
            color: active ? colors.foreground : colors.foregroundMuted,
          }}
        >
          {opt.label}
        </Text>
        {opt.badge !== undefined && opt.badge !== '' ? (
          <View
            style={[
              styles.badge,
              {
                backgroundColor: active ? colors.accentSoft : colors.surfaceActive,
                borderRadius: radii.pill,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: '600',
                color: active ? colors.accent : colors.foregroundMuted,
              }}
            >
              {opt.badge}
            </Text>
          </View>
        ) : null}
      </Pressable>
    );
  };

  if (scrollable) {
    return (
      <ScrollView
        testID={testID}
        horizontal
        showsHorizontalScrollIndicator={false}
        style={[
          {
            backgroundColor: colors.sidebar,
            borderRadius: radii.card,
            borderWidth: StyleSheet.hairlineWidth * 2,
            borderColor: colors.borderSubtle,
          },
          style,
        ]}
        contentContainerStyle={styles.scrollContent}
      >
        {options.map(renderItem)}
      </ScrollView>
    );
  }

  return (
    <View
      testID={testID}
      style={[
        styles.track,
        {
          backgroundColor: colors.sidebar,
          borderRadius: radii.card,
          borderWidth: StyleSheet.hairlineWidth * 2,
          borderColor: colors.borderSubtle,
        },
        style,
      ]}
    >
      {options.map(renderItem)}
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 3,
    gap: 3,
  },
  scrollContent: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 3,
    gap: 3,
  },
  tab: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 34,
    gap: 5,
  },
  tabFlex: {
    flex: 1,
  },
  badge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    minWidth: 18,
    alignItems: 'center',
  },
});
