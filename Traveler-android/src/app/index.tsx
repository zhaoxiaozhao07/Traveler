import React from 'react';
import { StyleSheet, View } from 'react-native';
import { Redirect } from 'expo-router';
import { LoadingSpinner } from '@/components/common';
import { useHostStore } from '@/stores';
import { useTheme } from '@/theme';

/**
 * 应用根入口路由守卫：
 * - 等待本地连接档案水合完成；
 * - 若尚未配置任何主机连接档案，自动引导进入 /connect 首次连接与扫码配对向导；
 * - 若已有活跃主机档案，直接进入 /(drawer) 主应用抽屉。
 */
export default function EntryRedirectScreen() {
  const { colors } = useTheme();
  const isHydrated = useHostStore((s) => s.isHydrated);
  const profiles = useHostStore((s) => s.profiles);
  const activeProfileId = useHostStore((s) => s.activeProfileId);

  if (!isHydrated) {
    return (
      <View style={[styles.container, { backgroundColor: colors.background }]}>
        <LoadingSpinner fullScreen size="large" label="正在初始化 Traveler..." />
      </View>
    );
  }

  const hasActiveHost =
    profiles.length > 0 &&
    Boolean(activeProfileId && profiles.some((p) => p.id === activeProfileId));

  if (!hasActiveHost) {
    return <Redirect href="/connect" />;
  }

  return <Redirect href="/(drawer)" />;
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
