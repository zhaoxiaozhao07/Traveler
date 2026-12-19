import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import * as Linking from 'expo-linking';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ImageLightbox, ToastBanner } from '@/components/common';
import { useAuthImage } from '@/hooks/useAuthImage';
import { useSyncReconnect } from '@/hooks/useSyncReconnect';
import { hydrateKvStorage } from '@/lib/storage';
import { useHostStore, useUIStore } from '@/stores';
import { SystemBarsManager, ThemeProvider, useThemeMode } from '@/theme';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 10_000,
    },
  },
});

/**
 * 解析深度链接中的 cardId 参数（兼容 traveler://(drawer)?cardId=xxx 与 traveler://chat?cardId=xxx）。
 */
function extractDeepLinkCardId(rawUrl: string): string | null {
  try {
    const parsed = Linking.parse(rawUrl);
    const qCardId = parsed.queryParams?.cardId;
    if (typeof qCardId === 'string' && qCardId.trim()) {
      return qCardId.trim();
    }
    if (Array.isArray(qCardId) && typeof qCardId[0] === 'string' && qCardId[0].trim()) {
      return qCardId[0].trim();
    }
  } catch {
    // 忽略格式不规范的外部 URL
  }
  return null;
}

/**
 * 全局图片灯箱宿主：
 * 自动消费 useUIStore.lightbox，并经 useAuthImage 解析受鉴权 mediaId 或相对路径，
 * 确保任意页面打开灯箱都能在直连或加密中转模式下稳定显示并支持保存至相册。
 */
function GlobalImageLightboxHost() {
  const lightbox = useUIStore((s) => s.lightbox);
  const closeLightbox = useUIStore((s) => s.closeLightbox);

  const { localUri } = useAuthImage({
    uri: lightbox?.uri ?? null,
    mediaId: lightbox?.mediaId ?? null,
  });

  const resolvedUri = localUri ?? lightbox?.uri ?? null;

  return (
    <ImageLightbox
      testID="global-image-lightbox"
      visible={Boolean(lightbox)}
      imageUri={resolvedUri}
      title={lightbox?.title}
      caption={lightbox?.caption}
      onClose={closeLightbox}
    />
  );
}

/**
 * 根级运行态协调器：
 * 1. 启动水合 KV 存储与多主机档案，并保持 useUIStore.theme 与 ThemeProvider 双向同步；
 * 2. 挂载 useSyncReconnect 维护全局 WS / 离线增量同步 / 后台通知点击跳转；
 * 3. 监听 expo-linking 深度链接（traveler://pair?... 与 traveler://(drawer)?cardId=...）。
 */
function RootBootstrap() {
  const router = useRouter();
  const uiTheme = useUIStore((s) => s.theme);
  const { mode: themeProviderMode, setMode: setThemeProviderMode } = useThemeMode();
  const [hydrated, setHydrated] = useState(false);
  const lastHandledUrlRef = useRef<string | null>(null);

  const handleNavigateToCard = useCallback(
    (cardId: string) => {
      if (!cardId) {
        return;
      }
      useUIStore.getState().selectCard(cardId);
      router.replace('/(drawer)');
    },
    [router],
  );

  const { markCardAsUiRead } = useSyncReconnect({
    onNavigateToCard: handleNavigateToCard,
  });

  // 1. 启动期水合 KV 存储、主机档案与主题偏好
  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        await hydrateKvStorage();
        useHostStore.getState().hydrate();
        const persistedTheme = useUIStore.getState().theme;
        setThemeProviderMode(persistedTheme);
      } finally {
        if (mounted) {
          setHydrated(true);
        }
      }
    })();

    return () => {
      mounted = false;
    };
  }, [setThemeProviderMode]);

  // 2. 当其他页面（如全局设置页）通过 useUIStore.setTheme 修改主题时，即时同步至 ThemeProvider
  useEffect(() => {
    if (uiTheme !== themeProviderMode) {
      setThemeProviderMode(uiTheme);
    }
  }, [uiTheme, themeProviderMode, setThemeProviderMode]);

  // 3. 统一深度链接分发器
  const handleDeepLinkUrl = useCallback(
    (rawUrl: string | null | undefined) => {
      const trimmed = (rawUrl ?? '').trim();
      if (!trimmed || lastHandledUrlRef.current === trimmed) {
        return;
      }

      const lower = trimmed.toLowerCase();
      if (lower.startsWith('traveler://pair')) {
        lastHandledUrlRef.current = trimmed;
        router.push({
          pathname: '/connect',
          params: { uri: trimmed },
        });
        return;
      }

      if (lower.startsWith('traveler://')) {
        const cardId = extractDeepLinkCardId(trimmed);
        if (cardId) {
          lastHandledUrlRef.current = trimmed;
          useUIStore.getState().selectCard(cardId);
          void markCardAsUiRead(cardId, { force: true });
          router.replace('/(drawer)');
        }
      }
    },
    [markCardAsUiRead, router],
  );

  useEffect(() => {
    if (!hydrated) {
      return;
    }

    let cancelled = false;
    void Linking.getInitialURL()
      .then((initialUrl) => {
        if (!cancelled && initialUrl) {
          handleDeepLinkUrl(initialUrl);
        }
      })
      .catch(() => {});

    const subscription = Linking.addEventListener('url', ({ url }) => {
      // 允许同一链接再次触发（如用户重复扫码或再次点通知）
      lastHandledUrlRef.current = null;
      handleDeepLinkUrl(url);
    });

    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [hydrated, handleDeepLinkUrl]);

  return (
    <>
      <SystemBarsManager />
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="index" />
        <Stack.Screen name="connect" />
        <Stack.Screen name="(drawer)" />
      </Stack>
      <ToastBanner />
      <GlobalImageLightboxHost />
    </>
  );
}

/**
 * 根级路由与 Provider 宿主：
 * GestureHandlerRootView -> SafeAreaProvider -> KeyboardProvider -> ThemeProvider -> QueryClientProvider -> RootBootstrap。
 */
export default function RootLayout() {
  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <KeyboardProvider>
          <ThemeProvider>
            <QueryClientProvider client={queryClient}>
              <RootBootstrap />
            </QueryClientProvider>
          </ThemeProvider>
        </KeyboardProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
});
