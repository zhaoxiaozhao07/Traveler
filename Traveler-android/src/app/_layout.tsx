import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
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
  const router = useRouter();
  const lightboxState = useUIStore((s) => s.lightbox);
  const closeLightbox = useUIStore((s) => s.closeLightbox);
  const stepLightbox = useUIStore((s) => s.stepLightbox);
  const selectCard = useUIStore((s) => s.selectCard);

  const items = lightboxState?.items ?? [];
  const currentIndex = lightboxState?.currentIndex ?? 0;
  const lightbox = items[currentIndex] ?? null;

  const { localUri, loading: authImageLoading } = useAuthImage({
    uri: lightbox?.uri ?? null,
    mediaId: lightbox?.mediaId ?? null,
  });

  // 若原始 URI 是受鉴权的相对路径（如 /api/v1/media/{id}），等待 useAuthImage 落盘后再传给灯箱展示，避免闪烁或保存失败
  const isProtectedRelative = Boolean(
    lightbox?.uri && lightbox.uri.trim().startsWith('/'),
  );
  const resolvedUri = localUri ?? (isProtectedRelative ? null : (lightbox?.uri ?? null));

  const handleOpenCard = lightbox?.cardId
    ? () => {
        const targetId = lightbox.cardId!;
        closeLightbox();
        selectCard(targetId);
        router.replace('/(drawer)');
      }
    : undefined;

  return (
    <ImageLightbox
      testID="global-image-lightbox"
      visible={Boolean(lightbox)}
      imageUri={resolvedUri}
      loading={Boolean(lightbox) && !resolvedUri && (authImageLoading || isProtectedRelative)}
      title={lightbox?.title}
      caption={lightbox?.caption}
      currentIndex={currentIndex}
      totalCount={items.length}
      onPrev={items.length > 1 ? () => stepLightbox(-1) : undefined}
      onNext={items.length > 1 ? () => stepLightbox(1) : undefined}
      onOpenCard={handleOpenCard}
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

  // 1. 启动期水合 KV 存储、主机档案与 UI 偏好（含降级 AsyncStorage 模式）
  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        await hydrateKvStorage();
        useHostStore.getState().hydrate();
        useUIStore.getState().hydrate();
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
        const hasHost = useHostStore.getState().profiles.length > 0;
        const navParams = {
          pathname: '/connect' as const,
          params: { uri: trimmed },
        };
        // 若尚未配置任何主机，根路由已导向 /connect，使用 replace 避免重复叠加两层 /connect 栈
        if (hasHost) {
          router.push(navParams);
        } else {
          router.replace(navParams);
        }
        return;
      }

      if (lower.startsWith('traveler://')) {
        const cardId = extractDeepLinkCardId(trimmed);
        if (cardId) {
          lastHandledUrlRef.current = trimmed;
          useUIStore.getState().selectCard(cardId);
          useUIStore.getState().setPendingDeepLinkCardId(cardId);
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

interface RootErrorBoundaryState {
  error: Error | null;
}

/**
 * 根级渲染错误边界：
 * 防止子树出现未预期的 JS 运行时渲染异常时直接导致 Release 包闪退，提供一键重试恢复入口。
 */
class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  RootErrorBoundaryState
> {
  public state: RootErrorBoundaryState = { error: null };

  public static getDerivedStateFromError(error: Error): RootErrorBoundaryState {
    return { error };
  }

  public componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[RootErrorBoundary] 捕获未处理界面异常:', error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  public render() {
    if (this.state.error) {
      return (
        <View style={styles.errorContainer}>
          <Text style={styles.errorTitle}>界面渲染出现异常</Text>
          <Text style={styles.errorMessage} numberOfLines={6}>
            {this.state.error.message || '发生了未预期的运行时错误'}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重新加载界面"
            onPress={this.handleReset}
            style={styles.errorButton}
          >
            <Text style={styles.errorButtonText}>重新加载</Text>
          </Pressable>
        </View>
      );
    }
    return this.props.children;
  }
}

/**
 * 根级路由与 Provider 宿主：
 * GestureHandlerRootView -> SafeAreaProvider -> KeyboardProvider -> ThemeProvider -> QueryClientProvider -> RootBootstrap。
 */
export default function RootLayout() {
  return (
    <RootErrorBoundary>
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
    </RootErrorBoundary>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  errorContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    backgroundColor: '#FFFFFF',
  },
  errorTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#111827',
    marginBottom: 10,
  },
  errorMessage: {
    fontSize: 13.5,
    lineHeight: 20,
    color: '#4B5563',
    textAlign: 'center',
    marginBottom: 20,
  },
  errorButton: {
    paddingHorizontal: 22,
    paddingVertical: 11,
    borderRadius: 10,
    backgroundColor: '#111827',
  },
  errorButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#FFFFFF',
  },
});
