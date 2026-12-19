import React, { useEffect, useRef } from 'react';
import {
  NativeScrollEvent,
  NativeSyntheticEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useTheme } from '@/theme';

export interface TimeWheelPickerProps {
  /** 小时（0 ~ 23） */
  hour: number;
  /** 分钟（0 ~ 59） */
  minute: number;
  disabled?: boolean;
  onChange: (nextHour: number, nextMinute: number) => void;
  testID?: string;
}

const ITEM_HEIGHT = 38;
const VISIBLE_ITEMS = 3;
const WHEEL_HEIGHT = ITEM_HEIGHT * VISIBLE_ITEMS;
const HOURS = Array.from({ length: 24 }, (_, idx) => idx);
const MINUTES = Array.from({ length: 60 }, (_, idx) => idx);

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

/**
 * 移动端双列滚动时间滚轮选择器（小时 00-23 + 分钟 00-59）：
 * 支持顺滑惯性滚动吸附与点击直选，无需额外原生日期库即可实现精准到分钟的原生滚轮体验。
 */
export function TimeWheelPicker({
  hour,
  minute,
  disabled = false,
  onChange,
  testID,
}: TimeWheelPickerProps) {
  const { colors, radii } = useTheme();
  const hourScrollRef = useRef<ScrollView>(null);
  const minuteScrollRef = useRef<ScrollView>(null);

  const safeHour = Math.min(23, Math.max(0, Math.floor(hour)));
  const safeMinute = Math.min(59, Math.max(0, Math.floor(minute)));

  useEffect(() => {
    hourScrollRef.current?.scrollTo({
      y: safeHour * ITEM_HEIGHT,
      animated: false,
    });
  }, [safeHour]);

  useEffect(() => {
    minuteScrollRef.current?.scrollTo({
      y: safeMinute * ITEM_HEIGHT,
      animated: false,
    });
  }, [safeMinute]);

  const handleHourScrollEnd = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (disabled) return;
    const idx = Math.min(
      23,
      Math.max(0, Math.round(e.nativeEvent.contentOffset.y / ITEM_HEIGHT)),
    );
    if (idx !== safeHour) {
      void Haptics.selectionAsync().catch(() => {});
      onChange(idx, safeMinute);
    }
  };

  const handleMinuteScrollEnd = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (disabled) return;
    const idx = Math.min(
      59,
      Math.max(0, Math.round(e.nativeEvent.contentOffset.y / ITEM_HEIGHT)),
    );
    if (idx !== safeMinute) {
      void Haptics.selectionAsync().catch(() => {});
      onChange(safeHour, idx);
    }
  };

  return (
    <View
      testID={testID}
      style={[
        styles.container,
        {
          backgroundColor: colors.card,
          borderColor: colors.border,
          borderRadius: radii.card,
          opacity: disabled ? 0.5 : 1,
        },
      ]}
    >
      {/* 中央高亮指示条 */}
      <View
        pointerEvents="none"
        style={[
          styles.selectionBand,
          {
            backgroundColor: colors.accentSoft,
            borderColor: colors.accent,
            borderRadius: radii.md,
          },
        ]}
      />

      {/* 小时滚轮 */}
      <View style={styles.column}>
        <Text style={[styles.colHeader, { color: colors.foregroundExtraMuted }]}>
          时
        </Text>
        <ScrollView
          ref={hourScrollRef}
          scrollEnabled={!disabled}
          nestedScrollEnabled
          showsVerticalScrollIndicator={false}
          snapToInterval={ITEM_HEIGHT}
          decelerationRate="fast"
          onMomentumScrollEnd={handleHourScrollEnd}
          onScrollEndDrag={handleHourScrollEnd}
          style={styles.wheel}
          contentContainerStyle={{ paddingVertical: ITEM_HEIGHT }}
        >
          {HOURS.map((h) => {
            const active = h === safeHour;
            return (
              <Pressable
                key={`h-${h}`}
                disabled={disabled}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  hourScrollRef.current?.scrollTo({
                    y: h * ITEM_HEIGHT,
                    animated: true,
                  });
                  onChange(h, safeMinute);
                }}
                style={styles.wheelItem}
              >
                <Text
                  style={[
                    styles.wheelText,
                    {
                      color: active ? colors.accent : colors.foregroundMuted,
                      fontWeight: active ? '700' : '400',
                      fontSize: active ? 20 : 15.5,
                    },
                  ]}
                >
                  {pad2(h)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      <Text style={[styles.colon, { color: colors.foreground }]}>:</Text>

      {/* 分钟滚轮 */}
      <View style={styles.column}>
        <Text style={[styles.colHeader, { color: colors.foregroundExtraMuted }]}>
          分
        </Text>
        <ScrollView
          ref={minuteScrollRef}
          scrollEnabled={!disabled}
          nestedScrollEnabled
          showsVerticalScrollIndicator={false}
          snapToInterval={ITEM_HEIGHT}
          decelerationRate="fast"
          onMomentumScrollEnd={handleMinuteScrollEnd}
          onScrollEndDrag={handleMinuteScrollEnd}
          style={styles.wheel}
          contentContainerStyle={{ paddingVertical: ITEM_HEIGHT }}
        >
          {MINUTES.map((m) => {
            const active = m === safeMinute;
            return (
              <Pressable
                key={`m-${m}`}
                disabled={disabled}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  minuteScrollRef.current?.scrollTo({
                    y: m * ITEM_HEIGHT,
                    animated: true,
                  });
                  onChange(safeHour, m);
                }}
                style={styles.wheelItem}
              >
                <Text
                  style={[
                    styles.wheelText,
                    {
                      color: active ? colors.accent : colors.foregroundMuted,
                      fontWeight: active ? '700' : '400',
                      fontSize: active ? 20 : 15.5,
                    },
                  ]}
                >
                  {pad2(m)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 14,
    paddingVertical: 8,
    position: 'relative',
  },
  selectionBand: {
    position: 'absolute',
    left: 12,
    right: 12,
    top: 26 + ITEM_HEIGHT,
    height: ITEM_HEIGHT,
    borderWidth: StyleSheet.hairlineWidth * 2,
    opacity: 0.75,
  },
  column: {
    flex: 1,
    alignItems: 'center',
  },
  colHeader: {
    fontSize: 11,
    fontWeight: '600',
    marginBottom: 4,
    height: 14,
  },
  wheel: {
    width: '100%',
    height: WHEEL_HEIGHT,
  },
  wheelItem: {
    height: ITEM_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
  },
  wheelText: {
    fontFamily: 'monospace',
  },
  colon: {
    fontSize: 22,
    fontWeight: '700',
    fontFamily: 'monospace',
    marginTop: 18,
    paddingHorizontal: 8,
  },
});
