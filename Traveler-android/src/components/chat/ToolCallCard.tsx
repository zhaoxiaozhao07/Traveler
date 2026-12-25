import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Image as ImageIcon,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react-native';
import { getMediaUrl, listMedia } from '@/api/endpoints';
import { mediaCache } from '@/api/mediaCache';
import type {
  AgentToolTraceEntry,
  MediaAssetWithUrl,
  MediaRefContentBlock,
  MediaStatus,
} from '@/api/types';
import { AuthImage } from '@/components/common';
import { PillBadge } from '@/components/ui';
import { safeJsonStringify } from '@/lib/utils';
import { useStreamStore, useUIStore, type StreamToolItem } from '@/stores';
import { useTheme } from '@/theme';

// 历史 pending 态媒体兜底校验去重表（防同卡多图重复请求）
const checkedPendingMediaMap = new Map<string, number>();
const inFlightCardMediaChecks = new Map<string, Promise<MediaAssetWithUrl[]>>();
const PENDING_CHECK_COOLDOWN_MS = 10_000;

function fetchCardMediaListDeduped(cardId?: string): Promise<MediaAssetWithUrl[]> {
  const key = cardId || '__all__';
  const existing = inFlightCardMediaChecks.get(key);
  if (existing) {
    return existing;
  }
  const req = listMedia({
    card_id: cardId || undefined,
    limit: 200,
  }).finally(() => {
    if (inFlightCardMediaChecks.get(key) === req) {
      inFlightCardMediaChecks.delete(key);
    }
  });
  inFlightCardMediaChecks.set(key, req);
  return req;
}

export interface NormalizedToolCallItem {
  key: string;
  cardId?: string;
  toolName: string;
  agent: 'main' | 'back';
  status: 'running' | 'done' | 'error';
  arguments?: Record<string, unknown>;
  resultPreview?: string;
  isImageTool: boolean;
  mediaId?: string | null;
  initialMediaStatus?: MediaStatus;
  mediaError?: string | null;
  promptSummary?: string | null;
}

export interface ToolCallCardProps {
  streamTool?: StreamToolItem;
  traceEntry?: AgentToolTraceEntry;
  mediaRef?: MediaRefContentBlock;
  item?: NormalizedToolCallItem;
  resolvedMediaStatus?: MediaStatus;
  style?: StyleProp<ViewStyle>;
}

const BUILTIN_TOOL_LABELS: Record<string, string> = {
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  list_dir: '浏览目录',
  read_skill: '读取技能',
  run_skill_script: '执行技能脚本',
  search_world: '检索世界书',
};

/**
 * 从工具调用入参中提取生图提示词摘要。
 */
export function extractPromptFromArgs(
  args?: Record<string, unknown>,
): string | null {
  if (!args) {
    return null;
  }
  const candidateKeys = [
    'prompt',
    'image_prompt',
    'description',
    'caption',
    'query',
    'text',
  ];
  for (const key of candidateKeys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function parseMediaStatus(raw?: string | null): MediaStatus | undefined {
  if (raw === 'ready' || raw === 'failed' || raw === 'pending') {
    return raw;
  }
  if (raw === 'queued') {
    return 'pending';
  }
  return undefined;
}

function normalizePropsToItem(
  props: ToolCallCardProps,
): NormalizedToolCallItem | null {
  if (props.item) {
    return props.item;
  }
  if (props.streamTool) {
    const t = props.streamTool;
    return {
      key: t.id,
      toolName: t.toolName,
      agent: t.agent,
      status: t.status,
      arguments: t.arguments,
      resultPreview: t.resultPreview,
      isImageTool: Boolean(t.isImageTool),
      mediaId: t.mediaId ?? null,
      initialMediaStatus:
        props.resolvedMediaStatus ?? parseMediaStatus(t.mediaStatus),
      promptSummary: extractPromptFromArgs(t.arguments),
    };
  }
  if (props.traceEntry) {
    const t = props.traceEntry;
    return {
      key: t.tool_call_id || `${t.agent}-${t.tool_name}`,
      toolName: t.tool_name,
      agent: t.agent,
      status: t.is_error ? 'error' : 'done',
      arguments: t.arguments,
      resultPreview: t.result_preview,
      isImageTool: Boolean(t.is_image_tool),
      mediaId: t.media_id ?? null,
      initialMediaStatus:
        props.resolvedMediaStatus ?? parseMediaStatus(t.media_status),
      promptSummary: extractPromptFromArgs(t.arguments),
    };
  }
  if (props.mediaRef) {
    return {
      key: `media-ref-${props.mediaRef.media_id}`,
      toolName: '应景配图',
      agent: 'main',
      status: 'done',
      isImageTool: true,
      mediaId: props.mediaRef.media_id,
      initialMediaStatus:
        props.resolvedMediaStatus ?? props.mediaRef.status ?? 'pending',
    };
  }
  return null;
}

// =============================================================================
// 异步生图卡片（media_pending 16:10 骨架屏 -> media_ready AuthImage + 灯箱）
// =============================================================================

function AsyncImageCard({
  item,
  style,
}: {
  item: NormalizedToolCallItem;
  style?: StyleProp<ViewStyle>;
}) {
  const { colors, radii, typography } = useTheme();
  const openLightbox = useUIStore((s) => s.openLightbox);
  const mediaId = item.mediaId ?? '';
  const liveMedia = useStreamStore((s) =>
    mediaId ? s.mediaStatusMap[mediaId] : undefined,
  );
  const [detailsOpen, setDetailsOpen] = useState(false);

  const effectiveStatus: MediaStatus =
    liveMedia?.status ?? item.initialMediaStatus ?? 'pending';

  // 历史 pending 态兜底校验终态，避免页面刷新或重进后永久卡在骨架屏
  useEffect(() => {
    if (effectiveStatus !== 'pending' || !mediaId) {
      return;
    }
    if (liveMedia && Date.now() - liveMedia.updatedAt < 5000) {
      return;
    }
    const lastChecked = checkedPendingMediaMap.get(mediaId) ?? 0;
    if (Date.now() - lastChecked < PENDING_CHECK_COOLDOWN_MS) {
      return;
    }
    checkedPendingMediaMap.set(mediaId, Date.now());

    let cancelled = false;
    void (async () => {
      try {
        const assets = await fetchCardMediaListDeduped(item.cardId);
        if (cancelled) {
          return;
        }
        const matched = assets.find((asset) => asset.id === mediaId);
        if (matched && matched.status !== 'pending') {
          useStreamStore.getState().setMediaStatus(mediaId, {
            cardId: matched.card_id,
            turnId: matched.turn_id,
            status: matched.status,
            promptUsed: matched.prompt_used,
            mimeType: matched.mime_type,
            url: matched.url,
            error:
              matched.status === 'failed'
                ? item.mediaError || '配图生成失败，请稍后重试'
                : undefined,
          });
        }
      } catch {
        checkedPendingMediaMap.delete(mediaId);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [effectiveStatus, item.cardId, item.mediaError, liveMedia, mediaId]);

  const promptText =
    liveMedia?.promptUsed?.trim() ||
    item.promptSummary?.trim() ||
    extractPromptFromArgs(item.arguments) ||
    null;

  const hasToolDetails = Boolean(
    (item.arguments && Object.keys(item.arguments).length > 0) ||
      item.resultPreview,
  );

  const handleOpenLightbox = useCallback(async () => {
    if (!mediaId) {
      return;
    }
    const localUri = await mediaCache
      .getCachedMediaUri(mediaId)
      .catch(() => getMediaUrl(mediaId));
    openLightbox({
      uri: localUri,
      mediaId,
      title: item.toolName || '应景配图',
      caption: promptText ?? undefined,
    });
  }, [item.toolName, mediaId, openLightbox, promptText]);

  if (effectiveStatus === 'pending') {
    return <PendingImageSkeletonCard promptText={promptText} style={style} />;
  }

  if (effectiveStatus === 'failed') {
    const errorMessage =
      liveMedia?.error ||
      item.mediaError ||
      item.resultPreview ||
      '配图生成服务暂时不可用';
    return (
      <View
        style={[
          styles.failedCard,
          {
            backgroundColor: colors.dangerSoft,
            borderColor: colors.danger,
            borderRadius: radii.card,
          },
          style,
        ]}
      >
        <AlertCircle size={16} color={colors.danger} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text
            style={{
              fontSize: 13.5,
              fontWeight: '600',
              color: colors.danger,
            }}
          >
            配图生成失败
          </Text>
          <Text
            style={{
              marginTop: 2,
              fontSize: 12.5,
              lineHeight: 18,
              color: colors.foreground,
            }}
          >
            {errorMessage}
          </Text>
          {promptText ? (
            <Text
              numberOfLines={2}
              style={{
                marginTop: 4,
                fontSize: 11.5,
                color: colors.foregroundMuted,
              }}
            >
              提示词：{promptText}
            </Text>
          ) : null}
        </View>
      </View>
    );
  }

  return (
    <View
      style={[
        styles.imageCard,
        {
          backgroundColor: colors.card,
          borderColor: colors.border,
          borderRadius: radii.card,
        },
        style,
      ]}
    >
      <View style={styles.imageStage}>
        <AuthImage
          mediaId={mediaId}
          fallbackText="配图"
          showLoadingIndicator
          contentFit="cover"
          borderRadius={0}
          style={styles.readyImage}
          onPress={() => void handleOpenLightbox()}
        />
      </View>

      {promptText || hasToolDetails ? (
        <View
          style={[
            styles.imageCaptionBar,
            {
              backgroundColor: colors.sidebar,
              borderTopColor: colors.borderSubtle,
            },
          ]}
        >
          <View style={styles.imageCaptionRow}>
            <View style={styles.imageCaptionLeft}>
              <ImageIcon size={13} color={colors.accent} />
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  fontSize: 12,
                  color: colors.foregroundMuted,
                }}
              >
                {promptText || item.toolName || '应景配图'}
              </Text>
            </View>

            {hasToolDetails ? (
              <Pressable
                onPress={() => setDetailsOpen((prev) => !prev)}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                style={styles.paramToggleBtn}
              >
                <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                  参数
                </Text>
                {detailsOpen ? (
                  <ChevronDown size={13} color={colors.foregroundMuted} />
                ) : (
                  <ChevronRight size={13} color={colors.foregroundMuted} />
                )}
              </Pressable>
            ) : null}
          </View>

          {detailsOpen && hasToolDetails ? (
            <View
              style={[
                styles.detailsBody,
                { borderTopColor: colors.borderSubtle },
              ]}
            >
              {item.arguments && Object.keys(item.arguments).length > 0 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={[
                    styles.jsonBox,
                    {
                      backgroundColor: colors.background,
                      borderColor: colors.border,
                      borderRadius: radii.md,
                    },
                  ]}
                >
                  <Text
                    selectable
                    style={[typography.code, { color: colors.foreground }]}
                  >
                    {safeJsonStringify(item.arguments, 2)}
                  </Text>
                </ScrollView>
              ) : null}
              {item.resultPreview ? (
                <Text
                  selectable
                  style={[
                    typography.code,
                    {
                      color: colors.foregroundMuted,
                      marginTop: 6,
                    },
                  ]}
                >
                  {item.resultPreview}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

// =============================================================================
// 普通 Skill / MCP 工具调用卡
// =============================================================================

/**
 * Skill / MCP 工具调用卡片与异步生图卡：
 * - 统一适配流式 StreamToolItem、持久化 AgentToolTraceEntry 与 MediaRefContentBlock；
 * - 生图任务实时订阅 useStreamStore.mediaStatusMap 自动由骨架屏平滑过渡至实图。
 */
export const ToolCallCard = memo(function ToolCallCard(props: ToolCallCardProps) {
  const { colors, radii, typography } = useTheme();
  const [expanded, setExpanded] = useState(false);

  const item = useMemo(
    () => normalizePropsToItem(props),
    [
      props.item,
      props.streamTool,
      props.traceEntry,
      props.mediaRef,
      props.resolvedMediaStatus,
    ],
  );

  if (!item) {
    return null;
  }

  if (item.isImageTool && item.mediaId) {
    return <AsyncImageCard item={item} style={props.style} />;
  }

  const friendlyLabel = BUILTIN_TOOL_LABELS[item.toolName];
  const isDirector = item.agent === 'back';
  const hasArguments = Boolean(
    item.arguments && Object.keys(item.arguments).length > 0,
  );
  const hasResult = Boolean(item.resultPreview && item.resultPreview.trim());
  const canExpand = hasArguments || hasResult;

  const statusMeta = {
    running: {
      label: '执行中',
      color: colors.statusDotRunning,
      icon: <ActivityIndicator size="small" color={colors.statusDotRunning} />,
    },
    done: {
      label: '已完成',
      color: colors.statusDotOnline,
      icon: <CheckCircle2 size={14} color={colors.statusDotOnline} />,
    },
    error: {
      label: '失败',
      color: colors.danger,
      icon: <XCircle size={14} color={colors.danger} />,
    },
  }[item.status];

  const borderColor =
    item.status === 'error'
      ? colors.danger
      : isDirector
        ? colors.directorWarn
        : colors.border;

  return (
    <View
      style={[
        styles.toolCard,
        {
          backgroundColor: colors.card,
          borderColor,
          borderRadius: radii.card,
        },
        props.style,
      ]}
    >
      <Pressable
        disabled={!canExpand}
        accessibilityRole="button"
        accessibilityState={{ expanded: canExpand ? expanded : undefined }}
        onPress={() => {
          if (canExpand) {
            setExpanded((prev) => !prev);
          }
        }}
        style={({ pressed }) => [
          styles.toolHeader,
          pressed && canExpand && { backgroundColor: colors.surfaceActive },
        ]}
      >
        <View style={styles.toolHeaderLeft}>
          {statusMeta.icon}
          <Wrench size={13} color={colors.foregroundMuted} />
          <Text
            numberOfLines={1}
            style={{
              fontFamily: 'monospace',
              fontSize: 12.5,
              fontWeight: '600',
              color: colors.foreground,
              flexShrink: 1,
            }}
          >
            {item.toolName}
          </Text>
          {friendlyLabel ? (
            <Text
              numberOfLines={1}
              style={{ fontSize: 11.5, color: colors.foregroundMuted }}
            >
              {friendlyLabel}
            </Text>
          ) : null}
          <PillBadge
            label={isDirector ? '导演' : '演员'}
            tone={isDirector ? 'warn' : 'neutral'}
          />
        </View>

        <View style={styles.toolHeaderRight}>
          <Text style={{ fontSize: 11.5, color: statusMeta.color, fontWeight: '500' }}>
            {statusMeta.label}
          </Text>
          {canExpand ? (
            expanded ? (
              <ChevronDown size={14} color={colors.foregroundMuted} />
            ) : (
              <ChevronRight size={14} color={colors.foregroundMuted} />
            )
          ) : null}
        </View>
      </Pressable>

      {expanded && canExpand ? (
        <View
          style={[
            styles.toolBody,
            {
              borderTopColor: colors.borderSubtle,
              backgroundColor: colors.sidebar,
            },
          ]}
        >
          {hasArguments ? (
            <View style={{ gap: 4 }}>
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: '600',
                  color: colors.foregroundMuted,
                }}
              >
                调用入参
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={[
                  styles.jsonBox,
                  {
                    backgroundColor: colors.background,
                    borderColor: colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Text
                  selectable
                  style={[typography.code, { color: colors.foreground }]}
                >
                  {safeJsonStringify(item.arguments, 2)}
                </Text>
              </ScrollView>
            </View>
          ) : null}

          {hasResult ? (
            <View style={{ gap: 4 }}>
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: '600',
                  color: colors.foregroundMuted,
                }}
              >
                返回值摘要
              </Text>
              <View
                style={[
                  styles.resultBox,
                  {
                    backgroundColor:
                      item.status === 'error'
                        ? colors.dangerSoft
                        : colors.background,
                    borderColor:
                      item.status === 'error' ? colors.danger : colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <Text
                  selectable
                  style={[
                    typography.code,
                    {
                      color:
                        item.status === 'error'
                          ? colors.danger
                          : colors.foregroundMuted,
                    },
                  ]}
                >
                  {item.resultPreview}
                </Text>
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const PendingImageSkeletonCard = memo(function PendingImageSkeletonCard({
  promptText,
  style,
}: {
  promptText: string | null;
  style?: StyleProp<ViewStyle>;
}) {
  const { colors, radii } = useTheme();
  const shimmerOpacity = useSharedValue(0.62);

  useEffect(() => {
    shimmerOpacity.value = withRepeat(
      withSequence(
        withTiming(1, { duration: 850 }),
        withTiming(0.62, { duration: 850 }),
      ),
      -1,
      false,
    );
  }, [shimmerOpacity]);

  const pulseStyle = useAnimatedStyle(() => ({
    opacity: shimmerOpacity.value,
  }));

  return (
    <View
      style={[
        styles.imageCard,
        {
          backgroundColor: colors.card,
          borderColor: colors.border,
          borderRadius: radii.card,
        },
        style,
      ]}
    >
      <Animated.View
        style={[
          styles.skeletonCanvas,
          pulseStyle,
          { backgroundColor: colors.sidebar },
        ]}
      >
        <View style={styles.skeletonBadgeWrap}>
          <PillBadge
            label="异步绘制中"
            tone="running"
            icon={<Sparkles size={11} color={colors.statusDotRunning} />}
          />
        </View>

        <View
          style={[
            styles.skeletonIconBox,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
              borderRadius: radii.card,
            },
          ]}
        >
          <ActivityIndicator size="small" color={colors.accent} />
        </View>

        <Text
          style={{
            marginTop: 10,
            fontSize: 14,
            fontWeight: '600',
            color: colors.foreground,
          }}
        >
          应景配图绘制中...
        </Text>

        {promptText ? (
          <Text
            numberOfLines={2}
            style={{
              marginTop: 4,
              fontSize: 12,
              lineHeight: 17,
              color: colors.foregroundMuted,
              textAlign: 'center',
              maxWidth: 260,
            }}
          >
            {promptText}
          </Text>
        ) : null}
      </Animated.View>
    </View>
  );
});

const styles = StyleSheet.create({
  toolCard: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    overflow: 'hidden',
  },
  toolHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    minHeight: 42,
  },
  toolHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  toolHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  toolBody: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    padding: 10,
    gap: 10,
  },
  jsonBox: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    padding: 8,
    maxHeight: 180,
  },
  resultBox: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    padding: 8,
  },
  imageCard: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    overflow: 'hidden',
    width: '100%',
    maxWidth: 440,
    alignSelf: 'center',
  },
  imageStage: {
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  skeletonCanvas: {
    width: '100%',
    aspectRatio: 16 / 10,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 16,
    position: 'relative',
  },
  skeletonBadgeWrap: {
    position: 'absolute',
    top: 10,
    right: 10,
  },
  skeletonIconBox: {
    width: 44,
    height: 44,
    borderWidth: StyleSheet.hairlineWidth * 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  failedCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: 12,
    borderWidth: StyleSheet.hairlineWidth * 2,
    width: '100%',
    maxWidth: 440,
    alignSelf: 'center',
  },
  readyImage: {
    width: '100%',
    aspectRatio: 4 / 3,
    maxHeight: 340,
    alignSelf: 'center',
  },
  imageCaptionBar: {
    width: '100%',
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  imageCaptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  imageCaptionLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  paramToggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  detailsBody: {
    marginTop: 8,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
});
