import React, { useCallback, useRef, useState } from 'react';
import {
  LayoutChangeEvent,
  PanResponder,
  StyleSheet,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useTheme } from '@/theme';

export interface SliderFieldProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  onChange: (next: number) => void;
  testID?: string;
}

function clampAndStep(val: number, min: number, max: number, step: number): number {
  const clamped = Math.min(max, Math.max(min, val));
  if (step <= 0) {
    return clamped;
  }
  const snapped = Math.round((clamped - min) / step) * step + min;
  const decimals = String(step).includes('.') ? String(step).split('.')[1].length : 0;
  return Number(Math.min(max, Math.max(min, snapped)).toFixed(decimals));
}

/**
 * 移动端原生流畅可拖动滑块组件（零额外原生模块依赖）：
 * 支持点按轨道直达与平滑拖拽，自动吸附步进值并触发轻触感反馈。
 */
export function SliderField({
  value,
  min,
  max,
  step = 0.05,
  disabled = false,
  onChange,
  testID,
}: SliderFieldProps) {
  const { colors } = useTheme();
  const [trackWidth, setTrackWidth] = useState(0);
  const trackWidthRef = useRef(0);
  const trackPageXRef = useRef(0);
  const trackRef = useRef<View>(null);
  const lastValueRef = useRef(value);
  lastValueRef.current = value;

  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const updateFromPageX = useCallback(
    (pageX: number, emitHaptic = false) => {
      const width = trackWidthRef.current;
      if (width <= 0 || disabledRef.current) {
        return;
      }
      const ratio = Math.min(1, Math.max(0, (pageX - trackPageXRef.current) / width));
      const next = clampAndStep(min + ratio * (max - min), min, max, step);
      if (next !== lastValueRef.current) {
        lastValueRef.current = next;
        if (emitHaptic) {
          void Haptics.selectionAsync().catch(() => {});
        }
        onChangeRef.current(next);
      }
    },
    [max, min, step],
  );

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => !disabledRef.current,
      onMoveShouldSetPanResponder: () => !disabledRef.current,
      onPanResponderGrant: (evt) => {
        const pageX = evt.nativeEvent.pageX;
        trackRef.current?.measureInWindow((x, _y, w) => {
          if (w > 0) {
            trackPageXRef.current = x;
            trackWidthRef.current = w;
          }
          updateFromPageX(pageX, true);
        });
      },
      onPanResponderMove: (evt) => {
        updateFromPageX(evt.nativeEvent.pageX, false);
      },
    }),
  ).current;

  const handleLayout = useCallback((e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    if (w > 0) {
      trackWidthRef.current = w;
      setTrackWidth(w);
      trackRef.current?.measureInWindow((x) => {
        trackPageXRef.current = x;
      });
    }
  }, []);

  const range = Math.max(0.0001, max - min);
  const ratio = Math.min(1, Math.max(0, (value - min) / range));
  const thumbLeft = trackWidth > 0 ? Math.max(0, Math.min(trackWidth - 22, ratio * (trackWidth - 22))) : 0;

  return (
    <View
      ref={trackRef}
      testID={testID}
      onLayout={handleLayout}
      {...panResponder.panHandlers}
      style={[styles.hitArea, disabled && { opacity: 0.45 }]}
    >
      <View style={[styles.track, { backgroundColor: colors.sidebar }]}>
        <View
          style={[
            styles.fill,
            {
              width: `${Math.round(ratio * 1000) / 10}%`,
              backgroundColor: colors.accent,
            },
          ]}
        />
      </View>
      {trackWidth > 0 ? (
        <View
          pointerEvents="none"
          style={[
            styles.thumb,
            {
              left: thumbLeft,
              backgroundColor: colors.background,
              borderColor: colors.accent,
            },
          ]}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  hitArea: {
    height: 36,
    justifyContent: 'center',
    position: 'relative',
  },
  track: {
    height: 6,
    borderRadius: 9999,
    overflow: 'hidden',
  },
  fill: {
    height: '100%',
    borderRadius: 9999,
  },
  thumb: {
    position: 'absolute',
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2.5,
    top: 7,
  },
});
