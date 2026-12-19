import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { create } from 'zustand';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
} from 'lucide-react-native';
import { useTheme } from '@/theme';

export type ToastTone = 'info' | 'success' | 'warn' | 'error';

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
  durationMs: number;
}

export interface ToastShowOptions {
  tone?: ToastTone;
  durationMs?: number;
}

interface ToastStoreState {
  current: ToastItem | null;
  show: (message: string, options?: ToastShowOptions) => void;
  dismiss: () => void;
}

let toastSeq = 0;
let dismissTimer: ReturnType<typeof setTimeout> | null = null;

/** 全局 Toast 状态 Store */
export const useToastStore = create<ToastStoreState>((set) => ({
  current: null,
  show: (message, options) => {
    const trimmed = message.trim();
    if (!trimmed) {
      return;
    }
    if (dismissTimer) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
    }
    toastSeq += 1;
    const id = toastSeq;
    const durationMs = options?.durationMs ?? 2800;
    const tone = options?.tone ?? 'info';

    set({
      current: {
        id,
        message: trimmed,
        tone,
        durationMs,
      },
    });

    if (durationMs > 0) {
      dismissTimer = setTimeout(() => {
        set((state) => (state.current?.id === id ? { current: null } : state));
        dismissTimer = null;
      }, durationMs);
    }
  },
  dismiss: () => {
    if (dismissTimer) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
    }
    set({ current: null });
  },
}));

/** 全局命令式 Toast 调用入口 */
export const toast = {
  show: (message: string, options?: ToastShowOptions) =>
    useToastStore.getState().show(message, options),
  info: (message: string, durationMs?: number) =>
    useToastStore.getState().show(message, { tone: 'info', durationMs }),
  success: (message: string, durationMs?: number) =>
    useToastStore.getState().show(message, { tone: 'success', durationMs }),
  warn: (message: string, durationMs?: number) =>
    useToastStore.getState().show(message, { tone: 'warn', durationMs }),
  error: (message: string, durationMs?: number) =>
    useToastStore.getState().show(message, {
      tone: 'error',
      durationMs: durationMs ?? 3600,
    }),
  dismiss: () => useToastStore.getState().dismiss(),
};

/**
 * 全局顶部轻提示横幅宿主组件，应挂载于根级 _layout.tsx。
 */
export function ToastBanner() {
  const current = useToastStore((s) => s.current);
  const dismiss = useToastStore((s) => s.dismiss);
  const { colors, radii, spacing } = useTheme();
  const insets = useSafeAreaInsets();

  if (!current) {
    return null;
  }

  const tonePalette: Record<
    ToastTone,
    { bg: string; border: string; fg: string; icon: React.ReactNode }
  > = {
    info: {
      bg: colors.background,
      border: colors.border,
      fg: colors.foreground,
      icon: <Info size={16} color={colors.accent} />,
    },
    success: {
      bg: colors.statusDotOnlineSoft,
      border: colors.statusDotOnline,
      fg: colors.foreground,
      icon: <CheckCircle2 size={16} color={colors.statusDotOnline} />,
    },
    warn: {
      bg: colors.warnSoft,
      border: colors.directorWarn,
      fg: colors.foreground,
      icon: <AlertTriangle size={16} color={colors.directorWarn} />,
    },
    error: {
      bg: colors.dangerSoft,
      border: colors.danger,
      fg: colors.foreground,
      icon: <AlertCircle size={16} color={colors.danger} />,
    },
  };

  const styleMeta = tonePalette[current.tone];

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.wrapper,
        {
          top: insets.top + spacing.sm,
          paddingHorizontal: spacing.lg,
        },
      ]}
    >
      <Pressable
        onPress={dismiss}
        style={[
          styles.banner,
          {
            backgroundColor: styleMeta.bg,
            borderColor: styleMeta.border,
            borderRadius: radii.card,
          },
        ]}
      >
        <View style={styles.iconBox}>{styleMeta.icon}</View>
        <Text
          numberOfLines={3}
          style={{
            flex: 1,
            fontSize: 13.5,
            lineHeight: 19,
            fontWeight: '500',
            color: styleMeta.fg,
          }}
        >
          {current.message}
        </Text>
        <X size={15} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    position: 'absolute',
    left: 0,
    right: 0,
    zIndex: 9999,
    alignItems: 'center',
  },
  banner: {
    width: '100%',
    maxWidth: 460,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderWidth: 1,
    elevation: 4,
  },
  iconBox: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
