import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import {
  Image,
  type ImageContentFit,
  type ImageLoadEventData,
  type ImageStyle,
} from 'expo-image';
import { useAuthImage } from '@/hooks/useAuthImage';
import { getInitials } from '@/lib/utils';
import { useTheme } from '@/theme';

// 模块级图片真实宽高比内存缓存，避免列表滑动回收复现时首帧闪跳
const MAX_ASPECT_RATIO_CACHE = 500;
const naturalAspectRatioCache = new Map<string, number>();

function rememberNaturalAspectRatio(key: string, ratio: number): void {
  if (!key || !Number.isFinite(ratio) || ratio <= 0) {
    return;
  }
  if (naturalAspectRatioCache.size >= MAX_ASPECT_RATIO_CACHE) {
    const oldestKey = naturalAspectRatioCache.keys().next().value;
    if (oldestKey !== undefined) {
      naturalAspectRatioCache.delete(oldestKey);
    }
  }
  naturalAspectRatioCache.set(key, ratio);
}

export interface AuthImageProps {
  /** 已解析的本地缓存 URI 或直接 URI */
  uri?: string | null;
  /** 受鉴权后端相对路径（如 /api/v1/media/{id} 或 /api/v1/architect/avatar?v=...） */
  path?: string | null;
  /** 媒体 ID 快捷标识 */
  mediaId?: string | null;
  /** 图片缺失或加载失败时的兜底文本（例如角色名首字） */
  fallbackText?: string;
  /** 加载中是否显示轻量转圈指示器（默认关闭，使用清爽底色占位） */
  showLoadingIndicator?: boolean;
  /** 图片缩放裁剪模式（未显式传入时，autoAspectRatio 下默认 contain，其余场景默认 cover） */
  contentFit?: ImageContentFit;
  /** 开启后按图片解码后的真实物理宽高比自适应容器高度，不裁切画面 */
  autoAspectRatio?: boolean;
  /** 开启 autoAspectRatio 且尚未解码完成时的初始占位宽高比（默认 4/3） */
  defaultAspectRatio?: number;
  /** 开启 autoAspectRatio 时的最小宽高比下限（防极端超长条图撑爆整屏，默认 0.55 覆盖 9:16 竖图） */
  minAspectRatio?: number;
  /** 开启 autoAspectRatio 时的最大宽高比上限（默认 2.4） */
  maxAspectRatio?: number;
  borderRadius?: number;
  style?: StyleProp<ViewStyle>;
  imageStyle?: StyleProp<ImageStyle>;
  onPress?: () => void;
  testID?: string;
}

/**
 * 受鉴权媒体图片统一组件：
 * - 自动经由 useAuthImage + mediaCache 通过当前传输层（Direct/Relay）下载并磁盘缓存；
 * - 使用 expo-image 原生磁盘/内存缓存平滑淡入渲染，支持占位首字母、圆角与点击回调；
 * - 开启 autoAspectRatio 后按原图真实像素宽高比动态撑开容器，完整展示不裁切。
 */
export function AuthImage({
  uri,
  path,
  mediaId,
  fallbackText,
  showLoadingIndicator = false,
  contentFit,
  autoAspectRatio = false,
  defaultAspectRatio = 4 / 3,
  minAspectRatio = 0.55,
  maxAspectRatio = 2.4,
  borderRadius = 10,
  style,
  imageStyle,
  onPress,
  testID,
}: AuthImageProps) {
  const { colors } = useTheme();
  const { localUri, loading, fromMemoryCache, cacheKey, reload } = useAuthImage(
    {
      uri,
      path,
      mediaId,
    },
  );
  const retriedStaleCacheRef = useRef(false);

  const ratioCacheKey = cacheKey || mediaId || path || uri || '';
  const [detectedRatio, setDetectedRatio] = useState<number | null>(() => {
    if (!ratioCacheKey) {
      return null;
    }
    return naturalAspectRatioCache.get(ratioCacheKey) ?? null;
  });

  useEffect(() => {
    retriedStaleCacheRef.current = false;
  }, [uri, path, mediaId]);

  useEffect(() => {
    if (!autoAspectRatio) {
      return;
    }
    const cached = ratioCacheKey
      ? naturalAspectRatioCache.get(ratioCacheKey) ?? null
      : null;
    setDetectedRatio(cached);
  }, [autoAspectRatio, ratioCacheKey]);

  const handleImageLoad = useCallback(
    (event: ImageLoadEventData) => {
      if (!autoAspectRatio) {
        return;
      }
      const w = event.source?.width;
      const h = event.source?.height;
      if (!w || !h || w <= 0 || h <= 0) {
        return;
      }
      const ratio = w / h;
      if (ratioCacheKey) {
        rememberNaturalAspectRatio(ratioCacheKey, ratio);
      }
      setDetectedRatio((prev) =>
        prev !== null && Math.abs(prev - ratio) < 0.004 ? prev : ratio,
      );
    },
    [autoAspectRatio, ratioCacheKey],
  );

  const handleImageError = useCallback(() => {
    // 若系统清理了应用缓存目录导致内存命中表中的本地文件失效，自动强制回源重拉一次
    if (fromMemoryCache && !retriedStaleCacheRef.current) {
      retriedStaleCacheRef.current = true;
      reload({ forceRefresh: true });
    }
  }, [fromMemoryCache, reload]);

  const effectiveContentFit: ImageContentFit =
    contentFit ?? (autoAspectRatio ? 'contain' : 'cover');

  const autoRatioStyle: ViewStyle | undefined = autoAspectRatio
    ? {
        aspectRatio: Math.min(
          maxAspectRatio,
          Math.max(minAspectRatio, detectedRatio ?? defaultAspectRatio),
        ),
      }
    : undefined;

  const inner = localUri ? (
    <Image
      source={{ uri: localUri, cacheKey }}
      contentFit={effectiveContentFit}
      transition={fromMemoryCache ? 0 : 140}
      cachePolicy="disk"
      onLoad={handleImageLoad}
      onError={handleImageError}
      style={[styles.fill, { borderRadius }, imageStyle]}
    />
  ) : (
    <View
      style={[
        styles.fallback,
        {
          backgroundColor: colors.sidebar,
          borderColor: colors.border,
          borderRadius,
        },
      ]}
    >
      {loading && showLoadingIndicator ? (
        <ActivityIndicator size="small" color={colors.foregroundMuted} />
      ) : (
        <Text
          style={{
            fontSize: 15,
            fontWeight: '600',
            color: colors.foregroundMuted,
          }}
        >
          {getInitials(fallbackText)}
        </Text>
      )}
    </View>
  );

  if (onPress) {
    return (
      <Pressable
        testID={testID}
        onPress={onPress}
        style={({ pressed }) => [
          styles.container,
          { borderRadius },
          autoRatioStyle,
          pressed && { opacity: 0.85 },
          style,
        ]}
      >
        {inner}
      </Pressable>
    );
  }

  return (
    <View
      testID={testID}
      style={[styles.container, { borderRadius }, autoRatioStyle, style]}
    >
      {inner}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    overflow: 'hidden',
  },
  fill: {
    width: '100%',
    height: '100%',
  },
  fallback: {
    width: '100%',
    height: '100%',
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
