import React, { memo, useCallback, useMemo, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { ChevronDown, ChevronUp } from 'lucide-react-native';
import { mediaCache } from '@/api/mediaCache';
import type {
  ImageContentBlock,
  MediaRefContentBlock,
  UserContentBlock,
} from '@/api/types';
import { AuthImage } from '@/components/common';
import { formatTimestamp } from '@/lib/utils';
import { useUIStore } from '@/stores';
import { useTheme } from '@/theme';

const COLLAPSE_MAX_LINES = 12;
const COLLAPSE_MAX_CHARS = 600;

export interface UserBubbleProps {
  /** 用户内容块数组（支持文本、media_ref 鉴权图片与历史 base64 图片） */
  content: UserContentBlock[];
  /** 可选时间戳（秒或毫秒） */
  createdAt?: number;
  /** 是否为乐观提交尚未落库的气泡 */
  isOptimistic?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * 用户消息气泡：
 * - 靠右布局，采用 surface2 (sidebar) 底色与 14dp 圆角（右下角收窄为 4dp 强化对话指向感）；
 * - 完整支持图片附件网格并点击进入全局 ImageLightbox；
 * - 超长消息超过 12 行或 600 字符时默认折叠并提供「展开全文 / 收起」。
 */
export const UserBubble = memo(function UserBubble({
  content,
  createdAt,
  isOptimistic = false,
  style,
}: UserBubbleProps) {
  const { colors, isDark, radii } = useTheme();
  const openLightbox = useUIStore((s) => s.openLightbox);
  const [expanded, setExpanded] = useState(false);

  // 现代高对比气泡色：明亮模式深石板墨黑配清透白字，深色模式温润深蓝配柔和白字
  const bubbleBg = isDark ? '#1E3A5F' : '#18181B';
  const bubbleBorder = isDark ? '#2B4F81' : '#27272A';
  const bubbleTextColor = '#F8FAFC';
  const expandAccentColor = isDark ? '#93C5FD' : '#93C5FD';

  const { text, mediaRefs, inlineImages } = useMemo(() => {
    const textParts: string[] = [];
    const refs: MediaRefContentBlock[] = [];
    const images: ImageContentBlock[] = [];

    for (const block of content) {
      if (block.type === 'text' && block.text) {
        textParts.push(block.text);
      } else if (block.type === 'media_ref' && block.media_id) {
        refs.push(block);
      } else if (block.type === 'image' && block.data) {
        images.push(block);
      }
    }

    return {
      text: textParts.join('\n'),
      mediaRefs: refs,
      inlineImages: images,
    };
  }, [content]);

  const totalImages = mediaRefs.length + inlineImages.length;

  const isLongText = useMemo(() => {
    if (!text) {
      return false;
    }
    if (text.length > COLLAPSE_MAX_CHARS) {
      return true;
    }
    return text.split('\n').length > COLLAPSE_MAX_LINES;
  }, [text]);

  const handleOpenMedia = useCallback(
    async (mediaId: string) => {
      const localUri = await mediaCache
        .getCachedMediaUri(mediaId)
        .catch(() => `/api/v1/media/${encodeURIComponent(mediaId)}`);
      openLightbox({
        uri: localUri,
        mediaId,
        title: '发送的图片',
      });
    },
    [openLightbox],
  );

  if (!text && totalImages === 0) {
    return null;
  }

  return (
    <View
      style={[
        styles.wrapper,
        isOptimistic && { opacity: 0.85 },
        style,
      ]}
    >
      {/* 图片附件网格 */}
      {totalImages > 0 ? (
        <View style={styles.imageGrid}>
          {mediaRefs.map((ref, idx) => (
            <AuthImage
              key={`user-media-${ref.media_id}-${idx}`}
              mediaId={ref.media_id}
              fallbackText="图"
              showLoadingIndicator
              borderRadius={radii.card}
              style={
                totalImages === 1
                  ? styles.singleImage
                  : styles.multiImage
              }
              onPress={() => void handleOpenMedia(ref.media_id)}
            />
          ))}

          {inlineImages.map((img, idx) => {
            const dataUri = `data:${img.mime_type || 'image/png'};base64,${img.data}`;
            return (
              <AuthImage
                key={`user-inline-${idx}`}
                uri={dataUri}
                fallbackText="图"
                borderRadius={radii.card}
                style={
                  totalImages === 1
                    ? styles.singleImage
                    : styles.multiImage
                }
                onPress={() =>
                  openLightbox({
                    uri: dataUri,
                    title: '发送的图片',
                  })
                }
              />
            );
          })}
        </View>
      ) : null}

      {/* 文本气泡 */}
      {text ? (
        <View
          style={[
            styles.bubble,
            {
              backgroundColor: bubbleBg,
              borderColor: bubbleBorder,
              borderTopLeftRadius: 18,
              borderTopRightRadius: 18,
              borderBottomLeftRadius: 18,
              borderBottomRightRadius: 5,
            },
          ]}
        >
          <Text
            selectable
            numberOfLines={isLongText && !expanded ? COLLAPSE_MAX_LINES : undefined}
            style={{
              fontSize: 15,
              lineHeight: 24,
              letterSpacing: 0.15,
              color: bubbleTextColor,
            }}
          >
            {text}
          </Text>

          {isLongText ? (
            <Pressable
              onPress={() => setExpanded((prev) => !prev)}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              style={styles.expandToggle}
            >
              <Text
                style={{
                  fontSize: 12.5,
                  fontWeight: '600',
                  color: expandAccentColor,
                }}
              >
                {expanded ? '收起' : '展开全文'}
              </Text>
              {expanded ? (
                <ChevronUp size={14} color={expandAccentColor} />
              ) : (
                <ChevronDown size={14} color={expandAccentColor} />
              )}
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* 时间戳 */}
      {createdAt && createdAt > 0 ? (
        <Text
          style={{
            marginTop: 1,
            paddingHorizontal: 4,
            fontSize: 11,
            color: colors.foregroundExtraMuted,
            fontVariant: ['tabular-nums'],
          }}
        >
          {formatTimestamp(createdAt, 'datetime')}
        </Text>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  wrapper: {
    width: '100%',
    alignItems: 'flex-end',
    gap: 6,
  },
  imageGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: 8,
    maxWidth: '84%',
  },
  singleImage: {
    width: 220,
    height: 180,
  },
  multiImage: {
    width: 118,
    height: 118,
  },
  bubble: {
    maxWidth: '84%',
    borderWidth: 1,
    paddingHorizontal: 15,
    paddingVertical: 11,
    elevation: 1,
  },
  expandToggle: {
    marginTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 4,
  },
});
