import React, { useCallback, useEffect, useRef } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { Image, type ImageContentFit, type ImageStyle } from 'expo-image';
import { useAuthImage } from '@/hooks/useAuthImage';
import { getInitials } from '@/lib/utils';
import { useTheme } from '@/theme';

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
  contentFit?: ImageContentFit;
  borderRadius?: number;
  style?: StyleProp<ViewStyle>;
  imageStyle?: StyleProp<ImageStyle>;
  onPress?: () => void;
  testID?: string;
}

/**
 * 受鉴权媒体图片统一组件：
 * - 自动经由 useAuthImage + mediaCache 通过当前传输层（Direct/Relay）下载并磁盘缓存；
 * - 使用 expo-image 原生磁盘/内存缓存平滑淡入渲染，支持占位首字母、圆角与点击回调。
 */
export function AuthImage({
  uri,
  path,
  mediaId,
  fallbackText,
  showLoadingIndicator = false,
  contentFit = 'cover',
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

  useEffect(() => {
    retriedStaleCacheRef.current = false;
  }, [uri, path, mediaId]);

  const handleImageError = useCallback(() => {
    // 若系统清理了应用缓存目录导致内存命中表中的本地文件失效，自动强制回源重拉一次
    if (fromMemoryCache && !retriedStaleCacheRef.current) {
      retriedStaleCacheRef.current = true;
      reload({ forceRefresh: true });
    }
  }, [fromMemoryCache, reload]);

  const inner = localUri ? (
    <Image
      source={{ uri: localUri, cacheKey }}
      contentFit={contentFit}
      transition={fromMemoryCache ? 0 : 140}
      cachePolicy="disk"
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
          pressed && { opacity: 0.85 },
          style,
        ]}
      >
        {inner}
      </Pressable>
    );
  }

  return (
    <View testID={testID} style={[styles.container, { borderRadius }, style]}>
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
