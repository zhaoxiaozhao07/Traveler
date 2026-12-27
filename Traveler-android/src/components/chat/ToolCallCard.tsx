import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { useQueryClient } from '@tanstack/react-query';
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
  ChevronLeft,
  ChevronRight,
  Image as ImageIcon,
  RefreshCw,
  RotateCw,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react-native';
import {
  getMediaUrl,
  listMedia,
  queryKeys,
  regenerateTurnMedia,
} from '@/api/endpoints';
import { mediaCache } from '@/api/mediaCache';
import type {
  AgentToolTraceEntry,
  MediaAssetWithUrl,
  MediaRefContentBlock,
  MediaStatus,
  MediaVariantItem,
} from '@/api/types';
import { AuthImage, toast } from '@/components/common';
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

export interface NormalizedMediaVariant {
  mediaId: string;
  initialStatus?: MediaStatus;
  mediaError?: string | null;
}

export interface NormalizedToolCallItem {
  key: string;
  cardId?: string;
  turnId?: string | null;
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
  variants?: NormalizedMediaVariant[];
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

interface ResolvedMediaVariant {
  mediaId: string;
  status: MediaStatus;
  error: string | null;
  promptUsed: string | null;
}

function AsyncImageCard({
  item,
  style,
}: {
  item: NormalizedToolCallItem;
  style?: StyleProp<ViewStyle>;
}) {
  const { colors, radii, typography } = useTheme();
  const queryClient = useQueryClient();
  const openLightbox = useUIStore((s) => s.openLightbox);
  const mediaStatusMap = useStreamStore((s) => s.mediaStatusMap);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [optimisticVariants, setOptimisticVariants] = useState<
    MediaVariantItem[] | null
  >(null);
  const [selectedMediaId, setSelectedMediaId] = useState<string | null>(null);
  const [dismissedFailedId, setDismissedFailedId] = useState<string | null>(
    null,
  );

  // 合并持久化版本列表、本地触发重绘返回的版本列表与全局实时 mediaStatusMap
  const resolvedVariants = useMemo<ResolvedMediaVariant[]>(() => {
    const baseList: NormalizedMediaVariant[] =
      item.variants && item.variants.length > 0
        ? item.variants
        : item.mediaId
          ? [
              {
                mediaId: item.mediaId,
                initialStatus: item.initialMediaStatus ?? 'pending',
                mediaError: item.mediaError ?? null,
              },
            ]
          : [];

    const orderedIds: string[] = [];
    const fallbackStatusMap = new Map<string, MediaStatus>();
    const fallbackErrorMap = new Map<string, string | null>();

    const appendCandidate = (
      mid: string,
      status?: MediaStatus,
      err?: string | null,
    ) => {
      const cleaned = mid.trim();
      if (!cleaned) {
        return;
      }
      if (!orderedIds.includes(cleaned)) {
        orderedIds.push(cleaned);
      }
      if (status) {
        fallbackStatusMap.set(cleaned, status);
      }
      if (err !== undefined && err !== null) {
        fallbackErrorMap.set(cleaned, err);
      }
    };

    if (optimisticVariants && optimisticVariants.length > 0) {
      const serverIds = new Set(baseList.map((v) => v.mediaId));
      const latestOptId =
        optimisticVariants[optimisticVariants.length - 1]?.media_id;
      if (latestOptId && serverIds.has(latestOptId)) {
        for (const v of baseList) {
          appendCandidate(v.mediaId, v.initialStatus, v.mediaError);
        }
      } else {
        for (const v of optimisticVariants) {
          appendCandidate(v.media_id, v.status ?? 'pending', null);
        }
      }
    } else {
      for (const v of baseList) {
        appendCandidate(v.mediaId, v.initialStatus, v.mediaError);
      }
    }

    return orderedIds.map((mid) => {
      const live = mediaStatusMap[mid];
      const status: MediaStatus =
        live?.status ?? fallbackStatusMap.get(mid) ?? 'pending';
      const error =
        live?.error ??
        fallbackErrorMap.get(mid) ??
        (status === 'failed' ? item.mediaError ?? null : null);
      const promptUsed = live?.promptUsed?.trim() || null;
      return { mediaId: mid, status, error, promptUsed };
    });
  }, [
    item.initialMediaStatus,
    item.mediaError,
    item.mediaId,
    item.variants,
    mediaStatusMap,
    optimisticVariants,
  ]);

  const readyVariants = useMemo(
    () => resolvedVariants.filter((v) => v.status === 'ready'),
    [resolvedVariants],
  );
  const pendingVariant = useMemo(
    () => resolvedVariants.find((v) => v.status === 'pending') ?? null,
    [resolvedVariants],
  );
  const latestFailedVariant = useMemo(() => {
    const last = resolvedVariants[resolvedVariants.length - 1];
    return last && last.status === 'failed' ? last : null;
  }, [resolvedVariants]);

  // 新版本落盘就绪时自动平滑切换至最新图
  const lastReadyTailRef = useRef<string | null>(
    readyVariants[readyVariants.length - 1]?.mediaId ?? null,
  );
  useEffect(() => {
    const tailId = readyVariants[readyVariants.length - 1]?.mediaId ?? null;
    if (tailId && tailId !== lastReadyTailRef.current) {
      setSelectedMediaId(tailId);
    }
    lastReadyTailRef.current = tailId;
  }, [readyVariants]);

  // 历史 pending 态兜底校验终态，避免页面刷新或重进后永久卡在骨架屏
  const pendingMediaId = pendingVariant?.mediaId ?? '';
  useEffect(() => {
    if (!pendingMediaId) {
      return;
    }
    const liveMedia = useStreamStore.getState().mediaStatusMap[pendingMediaId];
    if (liveMedia && Date.now() - liveMedia.updatedAt < 5000) {
      return;
    }
    const lastChecked = checkedPendingMediaMap.get(pendingMediaId) ?? 0;
    if (Date.now() - lastChecked < PENDING_CHECK_COOLDOWN_MS) {
      return;
    }
    checkedPendingMediaMap.set(pendingMediaId, Date.now());

    let cancelled = false;
    void (async () => {
      try {
        const assets = await fetchCardMediaListDeduped(item.cardId);
        if (cancelled) {
          return;
        }
        const matched = assets.find((asset) => asset.id === pendingMediaId);
        if (matched && matched.status !== 'pending') {
          useStreamStore.getState().setMediaStatus(pendingMediaId, {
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
        checkedPendingMediaMap.delete(pendingMediaId);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [item.cardId, item.mediaError, pendingMediaId]);

  const promptText =
    resolvedVariants.find((v) => v.promptUsed)?.promptUsed ||
    item.promptSummary?.trim() ||
    extractPromptFromArgs(item.arguments) ||
    null;

  const hasToolDetails = Boolean(
    (item.arguments && Object.keys(item.arguments).length > 0) ||
      item.resultPreview,
  );

  const anchorMediaId =
    readyVariants[readyVariants.length - 1]?.mediaId ??
    resolvedVariants[resolvedVariants.length - 1]?.mediaId ??
    item.mediaId ??
    '';

  const canRegenerate = Boolean(item.cardId && item.turnId && anchorMediaId);

  const handleRegenerate = useCallback(async () => {
    if (!item.cardId || !item.turnId || !anchorMediaId) {
      return;
    }
    if (regenerating || pendingVariant) {
      return;
    }
    setRegenerating(true);
    setDismissedFailedId(null);
    try {
      const res = await regenerateTurnMedia(
        item.cardId,
        item.turnId,
        anchorMediaId,
      );
      useStreamStore.getState().setMediaStatus(res.media_id, {
        cardId: item.cardId,
        turnId: item.turnId,
        status: 'pending',
        promptUsed: promptText,
      });
      setOptimisticVariants(res.variants);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.turns(item.cardId),
      });
      void queryClient.invalidateQueries({ queryKey: ['media'] });
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : '重新生成配图失败，请稍后重试',
      );
    } finally {
      setRegenerating(false);
    }
  }, [
    anchorMediaId,
    item.cardId,
    item.turnId,
    pendingVariant,
    promptText,
    queryClient,
    regenerating,
  ]);

  const resolvedIndex = selectedMediaId
    ? readyVariants.findIndex((v) => v.mediaId === selectedMediaId)
    : -1;
  const activeIndex =
    resolvedIndex >= 0 ? resolvedIndex : Math.max(0, readyVariants.length - 1);
  const activeVariant = readyVariants[activeIndex] ?? null;

  const handleOpenLightbox = useCallback(async () => {
    const activeId = activeVariant?.mediaId ?? '';
    if (!activeId) {
      return;
    }
    const localUri = await mediaCache
      .getCachedMediaUri(activeId)
      .catch(() => getMediaUrl(activeId));
    openLightbox({
      uri: localUri,
      mediaId: activeId,
      title: item.toolName || '应景配图',
      caption: promptText ?? undefined,
    });
  }, [activeVariant?.mediaId, item.toolName, openLightbox, promptText]);

  // 形态 1：尚无成功图且绘制中 -> 骨架屏
  if (readyVariants.length === 0 && pendingVariant) {
    return <PendingImageSkeletonCard promptText={promptText} style={style} />;
  }

  // 形态 2：尚无成功图且失败 -> 错误卡片 + 一键重试
  if (readyVariants.length === 0) {
    const errorMessage =
      latestFailedVariant?.error ||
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
        <AlertCircle size={16} color={colors.danger} style={{ marginTop: 2 }} />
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
        {canRegenerate ? (
          <Pressable
            disabled={regenerating}
            onPress={() => void handleRegenerate()}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            style={[
              styles.retryPillBtn,
              {
                backgroundColor: colors.background,
                borderColor: colors.danger,
                borderRadius: radii.md,
                opacity: regenerating ? 0.55 : 1,
              },
            ]}
          >
            {regenerating ? (
              <ActivityIndicator size={12} color={colors.danger} />
            ) : (
              <RotateCw size={12} color={colors.danger} />
            )}
            <Text
              style={{
                fontSize: 12,
                fontWeight: '600',
                color: colors.danger,
              }}
            >
              {regenerating ? '提交中' : '重试'}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  // 形态 3：已有 >= 1 张就绪实图 -> 左右切换保留版本 + 后台绘制不遮挡旧图 + 再画一张
  const hasMultipleReady = readyVariants.length > 1;
  const showAppendFailedBar = Boolean(
    latestFailedVariant &&
      !pendingVariant &&
      dismissedFailedId !== latestFailedVariant.mediaId,
  );

  const goPrev = () => {
    if (activeIndex > 0) {
      setSelectedMediaId(readyVariants[activeIndex - 1].mediaId);
    }
  };
  const goNext = () => {
    if (activeIndex < readyVariants.length - 1) {
      setSelectedMediaId(readyVariants[activeIndex + 1].mediaId);
    }
  };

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
          key={activeVariant!.mediaId}
          mediaId={activeVariant!.mediaId}
          fallbackText="配图"
          showLoadingIndicator
          contentFit="cover"
          borderRadius={0}
          style={styles.readyImage}
          onPress={() => void handleOpenLightbox()}
        />

        {hasMultipleReady ? (
          <View pointerEvents="none" style={styles.counterPill}>
            <Text style={styles.overlayPillText}>
              {activeIndex + 1} / {readyVariants.length}
            </Text>
          </View>
        ) : null}

        {pendingVariant ? (
          <View pointerEvents="none" style={styles.pendingOverlayPill}>
            <ActivityIndicator size={11} color="#FFFFFF" />
            <Text style={styles.overlayPillText}>新图绘制中...</Text>
          </View>
        ) : null}

        {hasMultipleReady ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="上一张生成图"
              disabled={activeIndex <= 0}
              onPress={goPrev}
              hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
              style={[
                styles.carouselArrowBtn,
                styles.carouselArrowLeft,
                activeIndex <= 0 && { opacity: 0.25 },
              ]}
            >
              <ChevronLeft size={16} color="#FFFFFF" />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="下一张生成图"
              disabled={activeIndex >= readyVariants.length - 1}
              onPress={goNext}
              hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
              style={[
                styles.carouselArrowBtn,
                styles.carouselArrowRight,
                activeIndex >= readyVariants.length - 1 && { opacity: 0.25 },
              ]}
            >
              <ChevronRight size={16} color="#FFFFFF" />
            </Pressable>

            <View style={styles.dotsBar}>
              {readyVariants.map((v, idx) => {
                const isCurrent = idx === activeIndex;
                return (
                  <Pressable
                    key={v.mediaId}
                    onPress={() => setSelectedMediaId(v.mediaId)}
                    hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                    style={[
                      styles.carouselDot,
                      isCurrent
                        ? styles.carouselDotActive
                        : styles.carouselDotInactive,
                    ]}
                  />
                );
              })}
            </View>
          </>
        ) : null}
      </View>

      {showAppendFailedBar && latestFailedVariant ? (
        <View
          style={[
            styles.appendFailedBar,
            {
              backgroundColor: colors.dangerSoft,
              borderTopColor: colors.borderSubtle,
            },
          ]}
        >
          <View style={styles.appendFailedLeft}>
            <AlertCircle size={13} color={colors.danger} />
            <Text
              numberOfLines={1}
              style={{ flex: 1, fontSize: 11.5, color: colors.danger }}
            >
              新图生成失败：{latestFailedVariant.error || '请稍后重试'}
            </Text>
          </View>
          <View style={styles.captionRightActions}>
            {canRegenerate ? (
              <Pressable
                disabled={regenerating}
                onPress={() => void handleRegenerate()}
                hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                style={[
                  styles.inlineActionBtn,
                  { backgroundColor: colors.background, borderRadius: radii.sm },
                ]}
              >
                <RotateCw size={11} color={colors.danger} />
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: '600',
                    color: colors.danger,
                  }}
                >
                  重试
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => setDismissedFailedId(latestFailedVariant.mediaId)}
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
            >
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                忽略
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {promptText || hasToolDetails || canRegenerate ? (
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

            <View style={styles.captionRightActions}>
              {canRegenerate ? (
                <Pressable
                  disabled={regenerating || Boolean(pendingVariant)}
                  onPress={() => void handleRegenerate()}
                  hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                  style={[
                    styles.paramToggleBtn,
                    {
                      opacity:
                        regenerating || Boolean(pendingVariant) ? 0.55 : 1,
                    },
                  ]}
                >
                  {regenerating || Boolean(pendingVariant) ? (
                    <ActivityIndicator size={11} color={colors.accent} />
                  ) : (
                    <RefreshCw size={12} color={colors.foregroundMuted} />
                  )}
                  <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                    {regenerating || Boolean(pendingVariant)
                      ? '绘制中'
                      : '再画一张'}
                  </Text>
                </Pressable>
              ) : null}

              {hasToolDetails ? (
                <Pressable
                  onPress={() => setDetailsOpen((prev) => !prev)}
                  hitSlop={{ top: 8, bottom: 8, left: 6, right: 8 }}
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
    position: 'relative',
  },
  counterPill: {
    position: 'absolute',
    top: 10,
    left: 10,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: 'rgba(18, 18, 20, 0.56)',
  },
  pendingOverlayPill: {
    position: 'absolute',
    top: 10,
    right: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: 'rgba(18, 18, 20, 0.62)',
  },
  overlayPillText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#FFFFFF',
  },
  carouselArrowBtn: {
    position: 'absolute',
    top: '50%',
    marginTop: -16,
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(18, 18, 20, 0.52)',
  },
  carouselArrowLeft: {
    left: 10,
  },
  carouselArrowRight: {
    right: 10,
  },
  dotsBar: {
    position: 'absolute',
    bottom: 10,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: 'rgba(18, 18, 20, 0.4)',
  },
  carouselDot: {
    height: 6,
    borderRadius: 3,
  },
  carouselDotActive: {
    width: 14,
    backgroundColor: '#FFFFFF',
  },
  carouselDotInactive: {
    width: 6,
    backgroundColor: 'rgba(255, 255, 255, 0.55)',
  },
  retryPillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth * 2,
    alignSelf: 'center',
  },
  appendFailedBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
  appendFailedLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flex: 1,
    minWidth: 0,
  },
  captionRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  inlineActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 7,
    paddingVertical: 3,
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
