import React, { memo, useCallback, useMemo, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Check, ChevronDown, ChevronUp, Copy, PencilLine } from 'lucide-react-native';
import { getMediaUrl } from '@/api/endpoints';
import { mediaCache } from '@/api/mediaCache';
import type {
  ImageContentBlock,
  MediaRefContentBlock,
  UserContentBlock,
} from '@/api/types';
import { AuthImage, toast } from '@/components/common';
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
  /** 当前卡是否忙碌（忙碌时禁用回退编辑） */
  isBusy?: boolean;
  /** 回退到本轮之前并将原文回填输入框重新编辑 */
  onRewindAndEdit?: (originalText: string) => void;
  style?: StyleProp<ViewStyle>;
}

/**
 * 用户消息气泡：
 * - 靠右布局，采用 surface2 (sidebar) 底色与 14dp 圆角（右下角收窄为 4dp 强化对话指向感）；
 * - 完整支持图片附件网格并点击进入全局 ImageLightbox；
 * - 超长消息超过 12 行或 600 字符时默认折叠并提供「展开全文 / 收起」；
 * - 底部提供轻触操作胶囊：复制消息与「回退并编辑」。
 */
export const UserBubble = memo(function UserBubble({
  content,
  createdAt,
  isOptimistic = false,
  isBusy = false,
  onRewindAndEdit,
  style,
}: UserBubbleProps) {
  const { colors, radii, typography } = useTheme();
  const openLightbox = useUIStore((s) => s.openLightbox);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  // 严格遵循设计令牌：用户气泡采用 surface2 (sidebar) 底色与 1dp 精细边框
  const bubbleBg = colors.sidebar;
  const bubbleBorder = colors.border;
  const bubbleTextColor = colors.foreground;
  const expandAccentColor = colors.accent;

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
        .catch(() => getMediaUrl(mediaId));
      openLightbox({
        uri: localUri,
        mediaId,
        title: '发送的图片',
      });
    },
    [openLightbox],
  );

  const handleCopyText = useCallback(async () => {
    if (!text.trim()) {
      return;
    }
    void Haptics.selectionAsync().catch(() => {});
    await Clipboard.setStringAsync(text);
    setCopied(true);
    toast.success('已复制我的消息');
    setTimeout(() => setCopied(false), 1600);
  }, [text]);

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
              autoAspectRatio={totalImages === 1}
              contentFit={totalImages === 1 ? 'contain' : 'cover'}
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
                autoAspectRatio={totalImages === 1}
                contentFit={totalImages === 1 ? 'contain' : 'cover'}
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
              borderTopLeftRadius: radii.card,
              borderTopRightRadius: radii.card,
              borderBottomLeftRadius: radii.card,
              borderBottomRightRadius: radii.xs,
            },
          ]}
        >
          <Text
            selectable
            numberOfLines={isLongText && !expanded ? COLLAPSE_MAX_LINES : undefined}
            style={[
              typography.body,
              {
                color: bubbleTextColor,
              },
            ]}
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

      {/* 底部元信息与操作胶囊：复制 + 回退并编辑 + 时间戳 */}
      <View style={styles.metaRow}>
        {!isOptimistic && text ? (
          <View style={styles.actionRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制此条消息"
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
              onPress={() => void handleCopyText()}
              style={({ pressed }) => [
                styles.actionPill,
                {
                  backgroundColor: pressed ? colors.surfaceActive : colors.sidebar,
                  borderRadius: radii.pill,
                },
              ]}
            >
              {copied ? (
                <Check size={11.5} color={colors.statusDotOnline} />
              ) : (
                <Copy size={11.5} color={colors.foregroundMuted} />
              )}
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: '500',
                  color: copied ? colors.statusDotOnline : colors.foregroundMuted,
                }}
              >
                {copied ? '已复制' : '复制'}
              </Text>
            </Pressable>

            {onRewindAndEdit ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="回退并编辑此条消息"
                disabled={isBusy}
                hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  onRewindAndEdit(text);
                }}
                style={({ pressed }) => [
                  styles.actionPill,
                  {
                    backgroundColor: pressed ? colors.accentSoft : colors.sidebar,
                    borderRadius: radii.pill,
                    opacity: isBusy ? 0.45 : 1,
                  },
                ]}
              >
                <PencilLine size={11.5} color={colors.foregroundMuted} />
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: '500',
                    color: colors.foregroundMuted,
                  }}
                >
                  回退并编辑
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {createdAt && createdAt > 0 ? (
          <Text
            style={{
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
    </View>
  );
});

const styles = StyleSheet.create({
  wrapper: {
    width: '100%',
    alignItems: 'flex-end',
    gap: 6,
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 6,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  actionPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  imageGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: 8,
    maxWidth: '84%',
  },
  singleImage: {
    width: 236,
  },
  multiImage: {
    width: 118,
    height: 118,
  },
  bubble: {
    maxWidth: '84%',
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  expandToggle: {
    marginTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 4,
  },
});
