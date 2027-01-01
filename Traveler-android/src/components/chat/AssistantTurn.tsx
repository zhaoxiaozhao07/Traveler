import React, { memo, useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  MoreHorizontal,
  OctagonX,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  Wrench,
} from 'lucide-react-native';
import type {
  AgentToolTraceEntry,
  MediaErrorTraceEntry,
  MediaRefContentBlock,
  MediaStatus,
  ThinkingContentBlock,
  ToolTraceEntry,
  TurnRecord,
} from '@/api/types';
import { AuthImage, toast } from '@/components/common';
import { formatStatePatch } from '@/lib/stateFormat';
import { formatTimestamp, formatTurnFooterMetrics } from '@/lib/utils';
import { useUIStore, type CardStreamState } from '@/stores';
import { useTheme } from '@/theme';
import { MarkdownBlock } from './MarkdownBlock';
import { StateChangesCard } from './StateChangesCard';
import { ThinkingBlock, type ThinkingSegment } from './ThinkingBlock';
import {
  extractPromptFromArgs,
  ToolCallCard,
  type NormalizedToolCallItem,
} from './ToolCallCard';
import type { TurnActionSheetInitialPanel } from './TurnActionSheet';

function isAgentToolTrace(entry: ToolTraceEntry): entry is AgentToolTraceEntry {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'tool_name' in entry &&
    typeof entry.tool_name === 'string' &&
    'agent' in entry &&
    (entry.agent === 'main' || entry.agent === 'back')
  );
}

function isMediaBackfillTrace(
  entry: ToolTraceEntry,
): entry is { type: 'media_backfill'; media_id: string } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'media_backfill' &&
    'media_id' in entry &&
    typeof entry.media_id === 'string'
  );
}

function isMediaErrorTrace(
  entry: ToolTraceEntry,
): entry is MediaErrorTraceEntry {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'media_error' &&
    'media_id' in entry &&
    typeof entry.media_id === 'string'
  );
}

function isProactiveMediaTrace(
  entry: ToolTraceEntry,
): entry is { type: 'proactive_media'; media_id: string; status?: MediaStatus } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'proactive_media' &&
    'media_id' in entry &&
    typeof entry.media_id === 'string'
  );
}

function isErrorTrace(
  entry: ToolTraceEntry,
): entry is { type: 'error'; message: string } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'error' &&
    'message' in entry &&
    typeof entry.message === 'string'
  );
}

function isStateErrorTrace(
  entry: ToolTraceEntry,
): entry is { type: 'state_error'; message: string } {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'state_error' &&
    'message' in entry &&
    typeof entry.message === 'string'
  );
}

function normalizeRawMediaStatus(raw?: string | null): MediaStatus | undefined {
  if (raw === 'ready' || raw === 'failed' || raw === 'pending') {
    return raw;
  }
  if (raw === 'queued') {
    return 'pending';
  }
  return undefined;
}

export interface AssistantTurnProps {
  cardId: string;
  cardName?: string;
  cardAvatarMediaId?: string | null;
  turn?: TurnRecord;
  stream?: CardStreamState;
  isLatestTurn?: boolean;
  isBusy?: boolean;
  stateEnabled?: boolean;
  isRegeneratingState?: boolean;
  isSelectingVariant?: boolean;
  fallbackContextWindow?: number | null;
  onQuickRegenerate?: () => void;
  onRegenerateState?: () => void;
  onSelectVariant?: (turnId: string, variantIndex: number) => void;
  onOpenActionSheet?: (
    turn: TurnRecord,
    isLatest: boolean,
    initialPanel?: TurnActionSheetInitialPanel,
  ) => void;
  /** 本轮状态变动卡片受控展开态与切换回调 */
  stateChangesExpanded?: boolean;
  onStateChangesExpandedChange?: (turnId: string, expanded: boolean) => void;
}

/**
 * 角色完整回复轮次组件（严格按序渲染）：
 * 1. 主动消息顶部居中胶囊；
 * 2. 阶段指示器（director_thinking -> 剧情酝酿中... 等）；
 * 3. 稳定挂载的可折叠 ThinkingBlock；
 * 4. 普通工具调用卡（非生图工具，置于正文之前）；
 * 5. 高性能块级 Memo MarkdownBlock；
 * 6. 应景配图与异步生图卡（统一置于正文末尾，按真实比例完整展示）；
 * 7. 中断 / 异常标签与本轮状态变动微标；
 * 8. 最新一轮常驻轻量快捷操作栏，所有历史轮次支持长按或点「更多」呼出 TurnActionSheet。
 */
export const AssistantTurn = memo(function AssistantTurn({
  cardId,
  cardName,
  cardAvatarMediaId = null,
  turn,
  stream,
  isLatestTurn = false,
  isBusy = false,
  stateEnabled = true,
  isRegeneratingState = false,
  isSelectingVariant = false,
  fallbackContextWindow = null,
  onQuickRegenerate,
  onRegenerateState,
  onSelectVariant,
  onOpenActionSheet,
  stateChangesExpanded,
  onStateChangesExpandedChange,
}: AssistantTurnProps) {
  const { colors, isDark, radii } = useTheme();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const [copied, setCopied] = useState(false);

  const isLiveStreaming = Boolean(stream?.isStreaming);
  const isSettlingState =
    isLiveStreaming && stream?.phase === 'state_settling';
  const isMainTextSettled =
    isLiveStreaming &&
    (stream?.phase === 'state_settling' || stream?.phase === 'main_completed');

  const parsedTurn = useMemo(() => {
    const thinkingBlocks: ThinkingContentBlock[] = [];
    const textParts: string[] = [];
    const mediaRefs: MediaRefContentBlock[] = [];
    const agentTools: AgentToolTraceEntry[] = [];
    const backfilledMediaIds = new Set<string>();
    const mediaErrorMap = new Map<string, string>();
    const proactiveMedias: Array<{ media_id: string; status?: MediaStatus }> = [];
    const errorMessages: string[] = [];
    const stateErrorMessages: string[] = [];

    if (turn?.assistant_content) {
      for (const block of turn.assistant_content) {
        if (block.type === 'thinking') {
          thinkingBlocks.push(block);
        } else if (block.type === 'text' && block.text) {
          textParts.push(block.text);
        } else if (block.type === 'media_ref' && block.media_id) {
          mediaRefs.push(block);
        }
      }
    }

    if (turn?.tool_trace) {
      for (const entry of turn.tool_trace) {
        if (isAgentToolTrace(entry)) {
          agentTools.push(entry);
        } else if (isMediaBackfillTrace(entry)) {
          backfilledMediaIds.add(entry.media_id);
        } else if (isMediaErrorTrace(entry)) {
          mediaErrorMap.set(
            entry.media_id,
            entry.error?.trim() || '配图生成失败，请检查生图服务日志',
          );
        } else if (isProactiveMediaTrace(entry)) {
          proactiveMedias.push(entry);
        } else if (isStateErrorTrace(entry) && entry.message.trim()) {
          stateErrorMessages.push(entry.message.trim());
        } else if (isErrorTrace(entry) && entry.message.trim()) {
          errorMessages.push(entry.message.trim());
        }
      }
    }

    return {
      thinkingBlocks,
      responseText: textParts.join('\n\n'),
      mediaRefs,
      agentTools,
      backfilledMediaIds,
      mediaErrorMap,
      proactiveMedias,
      errorMessages,
      stateErrorMessages,
    };
  }, [turn]);

  const displayText = isLiveStreaming
    ? stream?.responseText || (isMainTextSettled ? parsedTurn.responseText : '') || ''
    : parsedTurn.responseText || stream?.responseText || '';

  const thinkingProps = useMemo(() => {
    if (isLiveStreaming && stream) {
      const liveSegments: ThinkingSegment[] =
        stream.thinkingSegments.length > 0
          ? stream.thinkingSegments.map((seg) => ({
              content: seg.content,
              redacted: false,
            }))
          : stream.thinkingText
            ? [{ content: stream.thinkingText, redacted: false }]
            : [];
      if (liveSegments.length === 0) {
        return null;
      }
      const isCurrentlyThinking = stream.isActivelyThinking;
      return {
        segments: liveSegments,
        isThinking: isCurrentlyThinking,
        hasResponseStarted:
          (!isCurrentlyThinking && stream.responseText.length > 0) ||
          stream.phase === 'state_settling' ||
          stream.phase === 'main_completed',
        startedAt: stream.thinkingStartedAt,
        baseElapsedMs: stream.thinkingAccumulatedMs,
        durationMs: isCurrentlyThinking ? null : stream.thinkingDurationMs,
        defaultExpanded: undefined as boolean | undefined,
      };
    }

    if (parsedTurn.thinkingBlocks.length > 0) {
      return {
        segments: parsedTurn.thinkingBlocks.map((block) => ({
          content: block.thinking,
          redacted: Boolean(block.redacted),
        })),
        isThinking: false,
        hasResponseStarted: true,
        startedAt: null as number | null,
        baseElapsedMs: 0,
        durationMs: null as number | null,
        defaultExpanded: false as boolean | undefined,
      };
    }

    return null;
  }, [isLiveStreaming, parsedTurn.thinkingBlocks, stream]);

  const visibleToolItems = useMemo<NormalizedToolCallItem[]>(() => {
    const items: NormalizedToolCallItem[] = [];
    const seenMediaIds = new Set<string>();

    if (isLiveStreaming && stream) {
      for (const t of stream.tools) {
        if (!directorDebugMode && t.agent === 'back' && !t.isImageTool) {
          continue;
        }
        if (t.isImageTool && t.mediaId) {
          if (seenMediaIds.has(t.mediaId)) {
            continue;
          }
          seenMediaIds.add(t.mediaId);
        }
        items.push({
          key: t.id,
          cardId,
          toolName: t.toolName,
          agent: t.agent,
          status: t.status,
          arguments: t.arguments,
          resultPreview: t.resultPreview,
          isImageTool: Boolean(t.isImageTool),
          mediaId: t.mediaId ?? null,
          initialMediaStatus: normalizeRawMediaStatus(t.mediaStatus),
          promptSummary: extractPromptFromArgs(t.arguments),
        });
      }
      return items;
    }

    const mediaRefStatusMap = new Map<string, MediaStatus>();
    const mediaRefByMediaId = new Map<string, MediaRefContentBlock>();
    for (const ref of parsedTurn.mediaRefs) {
      if (ref.status) {
        mediaRefStatusMap.set(ref.media_id, ref.status);
      }
      mediaRefByMediaId.set(ref.media_id, ref);
      if (Array.isArray(ref.variants)) {
        for (const v of ref.variants) {
          if (v.media_id) {
            mediaRefByMediaId.set(v.media_id, ref);
            if (v.status) {
              mediaRefStatusMap.set(v.media_id, v.status);
            }
          }
        }
      }
    }
    for (const pm of parsedTurn.proactiveMedias) {
      if (pm.status && !mediaRefStatusMap.has(pm.media_id)) {
        mediaRefStatusMap.set(pm.media_id, pm.status);
      }
    }

    const resolveHistoricalMediaStatus = (
      mediaId: string,
      fallbackRaw?: string | null,
    ): MediaStatus => {
      if (parsedTurn.backfilledMediaIds.has(mediaId)) {
        return 'ready';
      }
      if (parsedTurn.mediaErrorMap.has(mediaId)) {
        return 'failed';
      }
      return (
        mediaRefStatusMap.get(mediaId) ??
        normalizeRawMediaStatus(fallbackRaw) ??
        'pending'
      );
    };

    const buildNormalizedVariants = (
      primaryMediaId: string | null,
      primaryFallbackStatus?: string | null,
      traceVariants?: Array<{ media_id: string; status?: MediaStatus }>,
      linkedRef?: MediaRefContentBlock,
    ) => {
      const orderedIds: string[] = [];
      const fallbackMap = new Map<string, string | null | undefined>();
      const pushVariant = (mid?: string | null, rawSt?: string | null) => {
        const cleaned = (mid ?? '').trim();
        if (!cleaned) {
          return;
        }
        if (!orderedIds.includes(cleaned)) {
          orderedIds.push(cleaned);
        }
        if (rawSt && !fallbackMap.has(cleaned)) {
          fallbackMap.set(cleaned, rawSt);
        }
      };

      if (linkedRef?.variants && linkedRef.variants.length > 0) {
        for (const v of linkedRef.variants) {
          pushVariant(v.media_id, v.status);
        }
      }
      if (traceVariants && traceVariants.length > 0) {
        for (const v of traceVariants) {
          pushVariant(v.media_id, v.status);
        }
      }
      if (primaryMediaId) {
        pushVariant(primaryMediaId, primaryFallbackStatus);
      }
      if (linkedRef?.media_id) {
        pushVariant(linkedRef.media_id, linkedRef.status);
      }

      return orderedIds.map((vid) => ({
        mediaId: vid,
        initialStatus: resolveHistoricalMediaStatus(vid, fallbackMap.get(vid)),
        mediaError: parsedTurn.mediaErrorMap.get(vid) ?? null,
      }));
    };

    const turnId = turn?.id ?? null;

    for (let i = 0; i < parsedTurn.agentTools.length; i += 1) {
      const entry = parsedTurn.agentTools[i];
      const isImg = Boolean(entry.is_image_tool);
      if (!directorDebugMode && entry.agent === 'back' && !isImg) {
        continue;
      }
      const mediaId = entry.media_id ?? null;
      const linkedRef =
        (mediaId ? mediaRefByMediaId.get(mediaId) : undefined) ??
        entry.variants
          ?.map((v) => mediaRefByMediaId.get(v.media_id))
          .find((r): r is MediaRefContentBlock => Boolean(r));
      const variants = isImg
        ? buildNormalizedVariants(
            mediaId,
            entry.media_status,
            entry.variants,
            linkedRef,
          )
        : undefined;

      if (isImg && variants && variants.length > 0) {
        if (variants.some((v) => seenMediaIds.has(v.mediaId))) {
          continue;
        }
        for (const v of variants) {
          seenMediaIds.add(v.mediaId);
        }
      }

      const effectiveMediaId =
        linkedRef?.media_id ??
        (variants && variants.length > 0
          ? variants[variants.length - 1].mediaId
          : mediaId);

      items.push({
        key: entry.tool_call_id || `trace-${i}-${entry.tool_name}`,
        cardId,
        turnId,
        toolName: entry.tool_name,
        agent: entry.agent,
        status: entry.is_error ? 'error' : 'done',
        arguments: entry.arguments,
        resultPreview: entry.result_preview,
        isImageTool: isImg,
        mediaId: effectiveMediaId,
        initialMediaStatus: effectiveMediaId
          ? resolveHistoricalMediaStatus(effectiveMediaId, entry.media_status)
          : undefined,
        mediaError: effectiveMediaId
          ? parsedTurn.mediaErrorMap.get(effectiveMediaId)
          : undefined,
        promptSummary: extractPromptFromArgs(entry.arguments),
        variants,
      });
    }

    for (const ref of parsedTurn.mediaRefs) {
      const variants = buildNormalizedVariants(
        ref.media_id,
        ref.status,
        undefined,
        ref,
      );
      if (variants.some((v) => seenMediaIds.has(v.mediaId))) {
        continue;
      }
      for (const v of variants) {
        seenMediaIds.add(v.mediaId);
      }
      items.push({
        key: `media-ref-${ref.media_id}`,
        cardId,
        turnId,
        toolName: '应景配图',
        agent: 'main',
        status: 'done',
        isImageTool: true,
        mediaId: ref.media_id,
        initialMediaStatus: resolveHistoricalMediaStatus(
          ref.media_id,
          ref.status,
        ),
        mediaError: parsedTurn.mediaErrorMap.get(ref.media_id),
        variants,
      });
    }

    for (const pm of parsedTurn.proactiveMedias) {
      if (seenMediaIds.has(pm.media_id)) {
        continue;
      }
      const linkedRef = mediaRefByMediaId.get(pm.media_id);
      const variants = buildNormalizedVariants(
        pm.media_id,
        pm.status,
        undefined,
        linkedRef,
      );
      for (const v of variants) {
        seenMediaIds.add(v.mediaId);
      }
      items.push({
        key: `proactive-media-${pm.media_id}`,
        cardId,
        turnId,
        toolName: '主动配图',
        agent: 'main',
        status: 'done',
        isImageTool: true,
        mediaId: pm.media_id,
        initialMediaStatus: resolveHistoricalMediaStatus(
          pm.media_id,
          pm.status,
        ),
        mediaError: parsedTurn.mediaErrorMap.get(pm.media_id),
        variants,
      });
    }

    return items;
  }, [cardId, directorDebugMode, isLiveStreaming, parsedTurn, stream, turn?.id]);

  // 拆分普通工具调用（正文前）与生图/配图卡片（正文末尾）
  const nonImageToolItems = useMemo(
    () => visibleToolItems.filter((item) => !item.isImageTool),
    [visibleToolItems],
  );
  const imageToolItems = useMemo(
    () => visibleToolItems.filter((item) => item.isImageTool),
    [visibleToolItems],
  );

  const phaseIndicator = useMemo(() => {
    if (
      !isLiveStreaming ||
      !stream ||
      stream.phase === 'state_settling' ||
      stream.phase === 'main_completed'
    ) {
      return null;
    }
    if (stream.phase === 'director_thinking') {
      return { icon: 'sparkles' as const, text: '剧情酝酿中...' };
    }
    if (stream.phase === 'narrative_polishing') {
      return { icon: 'sparkles' as const, text: '正在润色叙事视角...' };
    }
    if (stream.phase === 'tool_running') {
      const runningNames = stream.tools
        .filter((t) => t.status === 'running')
        .map((t) => t.toolName);
      return {
        icon: 'tool' as const,
        text:
          runningNames.length > 0
            ? `正在调用工具：${runningNames.join('、')}`
            : '正在调用工具...',
      };
    }
    if (stream.phase === 'main_streaming') {
      if (stream.responseText.length > 0 || stream.thinkingText.length > 0) {
        return null;
      }
      return { icon: 'sparkles' as const, text: '正在组织回复...' };
    }
    if (
      !stream.responseText &&
      !stream.thinkingText &&
      stream.tools.length === 0
    ) {
      return { icon: 'sparkles' as const, text: '正在准备回应...' };
    }
    return null;
  }, [isLiveStreaming, stream]);

  const visibleStatePatches = useMemo(() => {
    if (
      isLiveStreaming ||
      !turn?.state_patches ||
      turn.state_patches.length === 0
    ) {
      return [];
    }
    return turn.state_patches
      .filter((p) => p && p.key && (directorDebugMode || !p.hidden))
      .map((p) => formatStatePatch(p));
  }, [directorDebugMode, isLiveStreaming, turn?.state_patches]);

  const handleCopyText = useCallback(async () => {
    const trimmed = displayText.trim();
    if (!trimmed) {
      toast.info('当前轮次没有可复制的正文内容');
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      await Clipboard.setStringAsync(trimmed);
      setCopied(true);
      toast.success('已复制正文');
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error('复制失败');
    }
  }, [displayText]);

  const handleLongPress = useCallback(() => {
    if (!turn || isLiveStreaming || turn.status === 'running') {
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    onOpenActionSheet?.(turn, isLatestTurn, 'menu');
  }, [isLatestTurn, isLiveStreaming, onOpenActionSheet, turn]);

  const isProactive = turn?.origin === 'proactive';
  const isOpeningGreeting = Boolean(
    isProactive && turn?.turn_index === 1 && !turn?.model_used_main,
  );
  const canQuickRegenerate = Boolean(
    isLatestTurn && !isBusy && !isOpeningGreeting && onQuickRegenerate,
  );
  const variantCount = turn?.variants?.length ?? 0;
  const activeVariantIndex =
    turn?.active_variant_index ?? (variantCount > 0 ? variantCount - 1 : 0);
  const showVariantSwitcher = Boolean(
    isLatestTurn &&
      !isOpeningGreeting &&
      variantCount > 1 &&
      turn &&
      onSelectVariant,
  );
  const showActions = !isLiveStreaming && Boolean(turn) && turn?.status !== 'running';
  const footerMetricsText = useMemo(
    () => formatTurnFooterMetrics(turn?.usage, fallbackContextWindow),
    [fallbackContextWindow, turn?.usage],
  );

  const turnCardBg = colors.background;
  const turnCardBorder = colors.border;
  const actionBtnBg = colors.sidebar;

  return (
    <Pressable
      onLongPress={handleLongPress}
      delayLongPress={320}
      style={styles.container}
    >
      {/* 1. 主动消息居中时间线与胶囊 */}
      {isProactive && turn ? (
        <View style={styles.proactiveWrap}>
          <View
            style={[styles.proactiveLine, { backgroundColor: colors.border }]}
          />
          <View
            style={[
              styles.proactivePill,
              {
                backgroundColor: turnCardBg,
                borderColor: turnCardBorder,
                borderRadius: radii.pill,
              },
            ]}
          >
            <Clock size={11.5} color={colors.accent} />
            <Text
              style={{
                fontSize: 11.5,
                fontWeight: '500',
                color: colors.foregroundMuted,
              }}
            >
              {formatTimestamp(turn.created_at, 'time')} ·{' '}
              {turn.turn_index === 1 && !turn.model_used_main ? '故事开场' : '主动消息'}
            </Text>
          </View>
          <View
            style={[styles.proactiveLine, { backgroundColor: colors.border }]}
          />
        </View>
      ) : null}

      {/* 角色回复精致阅读卡片主体 */}
      <View
        style={[
          styles.turnCard,
          {
            backgroundColor: turnCardBg,
            borderColor: turnCardBorder,
            borderRadius: radii.card,
          },
        ]}
      >
        {/* 角色身份锚点顶栏：圆形头像 + 角色名 + 时间 + 轮次/生成中徽标 */}
        <View style={styles.roleHeader}>
          <View style={styles.roleHeaderLeft}>
            <AuthImage
              mediaId={cardAvatarMediaId}
              fallbackText={cardName || '角'}
              borderRadius={14}
              style={[
                styles.roleAvatar,
                { borderColor: colors.border },
              ]}
            />
            <Text
              numberOfLines={1}
              style={{
                fontSize: 13.5,
                fontWeight: '700',
                color: colors.foreground,
                flexShrink: 1,
              }}
            >
              {cardName || '角色'}
            </Text>
            {turn?.created_at ? (
              <Text
                style={{
                  fontSize: 11.5,
                  color: colors.foregroundExtraMuted,
                  fontVariant: ['tabular-nums'],
                }}
              >
                {formatTimestamp(turn.created_at, 'time')}
              </Text>
            ) : null}
          </View>

          {isLiveStreaming ? (
            <View
              style={[
                styles.liveBadge,
                {
                  backgroundColor: colors.accentSoft,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <View
                style={[styles.liveDot, { backgroundColor: colors.accent }]}
              />
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: '600',
                  color: colors.accent,
                }}
              >
                {isSettlingState ? '状态结算中' : '回应中'}
              </Text>
            </View>
          ) : turn ? (
            <View
              style={[
                styles.turnIndexBadge,
                {
                  backgroundColor: colors.sidebar,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 10.5,
                  fontWeight: '600',
                  color: colors.foregroundMuted,
                  fontVariant: ['tabular-nums'],
                }}
              >
                #{turn.turn_index}
              </Text>
            </View>
          ) : null}
        </View>

        {/* 2. 阶段指示器 */}
        {phaseIndicator ? (
          <View
            style={[
              styles.phasePill,
              {
                backgroundColor: colors.accentSoft,
                borderRadius: radii.pill,
              },
            ]}
          >
            {phaseIndicator.icon === 'sparkles' ? (
              <Sparkles size={13} color={colors.accent} />
            ) : (
              <ActivityIndicator size="small" color={colors.accent} />
            )}
            <Text
              style={{
                fontSize: 12.5,
                color: colors.accent,
                fontWeight: '600',
              }}
            >
              {phaseIndicator.text}
            </Text>
            {phaseIndicator.icon === 'tool' ? (
              <Wrench size={12} color={colors.accent} />
            ) : null}
          </View>
        ) : null}

        {/* 后台运行中且尚未捕获本地流式帧的兜底 */}
        {!isLiveStreaming && turn?.status === 'running' && !displayText ? (
          <View
            style={[
              styles.phasePill,
              {
                backgroundColor: colors.sidebar,
                borderRadius: radii.pill,
              },
            ]}
          >
            <Sparkles size={13} color={colors.accent} />
            <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
              角色正在回应中...
            </Text>
          </View>
        ) : null}

        {/* 3. 稳定挂载的可折叠思考面板 */}
        {thinkingProps ? (
          <ThinkingBlock
            segments={thinkingProps.segments}
            isThinking={thinkingProps.isThinking}
            hasResponseStarted={thinkingProps.hasResponseStarted}
            startedAt={thinkingProps.startedAt}
            baseElapsedMs={thinkingProps.baseElapsedMs}
            durationMs={thinkingProps.durationMs}
            defaultExpanded={thinkingProps.defaultExpanded}
          />
        ) : null}

        {/* 4. 普通工具调用卡（非生图工具置于正文前） */}
        {nonImageToolItems.length > 0 ? (
          <View style={{ gap: 8 }}>
            {nonImageToolItems.map((toolItem) => (
              <ToolCallCard key={toolItem.key} item={toolItem} />
            ))}
          </View>
        ) : null}

        {/* 5. 块级 Memo 富文本正文 */}
        {displayText ? (
          <View style={styles.markdownWrap}>
            <MarkdownBlock
              content={displayText}
              isStreaming={isLiveStreaming && !isMainTextSettled}
            />
          </View>
        ) : null}

        {/* 5.2. 应景配图与异步生图卡（统一置于正文末尾） */}
        {imageToolItems.length > 0 ? (
          <View style={{ gap: 8, marginTop: 4 }}>
            {imageToolItems.map((toolItem) => (
              <ToolCallCard key={toolItem.key} item={toolItem} />
            ))}
          </View>
        ) : null}

        {/* 中断 / 异常标签（最新轮次内置快捷重试按钮） */}
        {!isLiveStreaming && turn?.status === 'aborted' ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <View
              style={[
                styles.statusPill,
                {
                  backgroundColor: colors.sidebar,
                  borderColor: colors.border,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <OctagonX size={13} color={colors.directorWarn} />
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                生成已中断
              </Text>
            </View>
            {canQuickRegenerate ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="重新生成"
                onPress={onQuickRegenerate}
                style={({ pressed }) => [
                  styles.statusPill,
                  {
                    backgroundColor: pressed ? colors.accentSoft : colors.accentSoft,
                    borderColor: colors.accent,
                    borderRadius: radii.pill,
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
              >
                <RotateCw size={12} color={colors.accent} />
                <Text style={{ fontSize: 12, fontWeight: '600', color: colors.accent }}>
                  重新生成
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {!isLiveStreaming && turn?.status === 'error' ? (
          <View
            style={[
              styles.errorBox,
              {
                backgroundColor: colors.dangerSoft,
                borderColor: colors.danger,
                borderRadius: radii.card,
              },
            ]}
          >
            <AlertCircle size={15} color={colors.danger} />
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: '600',
                  color: colors.danger,
                }}
              >
                本轮生成出现异常
              </Text>
              {parsedTurn.errorMessages.length > 0 ? (
                <Text
                  style={{
                    marginTop: 2,
                    fontSize: 12,
                    lineHeight: 17,
                    color: colors.foregroundMuted,
                  }}
                >
                  {parsedTurn.errorMessages.join('；')}
                </Text>
              ) : null}
            </View>
            {canQuickRegenerate ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="重试本轮"
                onPress={onQuickRegenerate}
                style={({ pressed }) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: radii.sm,
                  backgroundColor: colors.background,
                  borderWidth: StyleSheet.hairlineWidth * 2,
                  borderColor: colors.danger,
                  opacity: pressed ? 0.78 : 1,
                })}
              >
                <RotateCw size={12} color={colors.danger} />
                <Text style={{ fontSize: 11.5, fontWeight: '700', color: colors.danger }}>
                  重试
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* 5.5 状态师结算进度（置底显示防正文位移，结算期即可提前复制正文）与降级快捷重试提示 */}
        {isSettlingState ? (
          <View style={styles.stateSettlingFooter}>
            <View
              style={[
                styles.phasePill,
                { backgroundColor: colors.sidebar, borderRadius: radii.pill },
              ]}
            >
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                状态师正在结算本轮状态...
              </Text>
            </View>
            {displayText.trim().length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="复制正文"
                onPress={() => void handleCopyText()}
                hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                style={({ pressed }) => [
                  styles.quickBtn,
                  {
                    borderRadius: radii.pill,
                    backgroundColor: pressed
                      ? colors.surfaceActive
                      : actionBtnBg,
                  },
                ]}
              >
                {copied ? (
                  <Check size={13} color={colors.statusDotOnline} />
                ) : (
                  <Copy size={13} color={colors.foregroundMuted} />
                )}
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '500',
                    color: copied
                      ? colors.statusDotOnline
                      : colors.foregroundMuted,
                  }}
                >
                  {copied ? '已复制' : '复制'}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {!isLiveStreaming && isLatestTurn && isRegeneratingState ? (
          <View
            style={[
              styles.phasePill,
              { backgroundColor: colors.sidebar, borderRadius: radii.pill },
            ]}
          >
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              状态师正在重新结算本轮状态...
            </Text>
          </View>
        ) : null}

        {!isLiveStreaming &&
        !(isLatestTurn && isRegeneratingState) &&
        parsedTurn.stateErrorMessages.length > 0 ? (
          <View
            style={[
              styles.errorBox,
              {
                backgroundColor: colors.warnSoft,
                borderColor: colors.directorWarn,
                borderRadius: radii.card,
              },
            ]}
          >
            <AlertCircle size={15} color={colors.directorWarn} />
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 12,
                  lineHeight: 17,
                  color: colors.directorWarn,
                  fontWeight: '600',
                }}
              >
                {parsedTurn.stateErrorMessages.join('；')}
              </Text>
            </View>
            {isLatestTurn && !isBusy && !isOpeningGreeting && stateEnabled && onRegenerateState ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="重跑状态师"
                onPress={onRegenerateState}
                style={({ pressed }) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: radii.sm,
                  backgroundColor: colors.background,
                  borderWidth: StyleSheet.hairlineWidth * 2,
                  borderColor: colors.directorWarn,
                  opacity: pressed ? 0.78 : 1,
                })}
              >
                <RotateCw size={12} color={colors.directorWarn} />
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: '700',
                    color: colors.directorWarn,
                  }}
                >
                  重跑状态师
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* 6. 本轮状态变动结构化卡片（整齐左右对齐，支持持久化展开态与底部展开跟进） */}
        {visibleStatePatches.length > 0 ? (
          <StateChangesCard
            patches={visibleStatePatches}
            turnIndex={turn?.turn_index}
            expanded={stateChangesExpanded}
            onExpandedChange={
              turn && onStateChangesExpandedChange
                ? (next) => onStateChangesExpandedChange(turn.id, next)
                : undefined
            }
          />
        ) : null}

        {/* 7. 触控友好消息操作栏 + 右侧模型元信息 */}
        {showActions && turn ? (
          <View
            style={[
              styles.actionBar,
              { borderTopColor: colors.borderSubtle },
            ]}
          >
            <View style={styles.actionGroup}>
              {showVariantSwitcher && turn ? (
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    borderRadius: radii.pill,
                    borderWidth: StyleSheet.hairlineWidth * 2,
                    borderColor: colors.accent,
                    backgroundColor: colors.accentSoft,
                    minHeight: 34,
                    paddingHorizontal: 2,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="上一个回复版本"
                    disabled={isBusy || activeVariantIndex <= 0}
                    hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      onSelectVariant?.(turn.id, activeVariantIndex - 1);
                    }}
                    style={{
                      width: 28,
                      height: 30,
                      alignItems: 'center',
                      justifyContent: 'center',
                      opacity: isBusy || activeVariantIndex <= 0 ? 0.35 : 1,
                    }}
                  >
                    <ChevronLeft size={14} color={colors.accent} />
                  </Pressable>
                  <View
                    style={{
                      minWidth: 34,
                      alignItems: 'center',
                      justifyContent: 'center',
                      paddingHorizontal: 2,
                    }}
                  >
                    {isSelectingVariant ? (
                      <ActivityIndicator size="small" color={colors.accent} />
                    ) : (
                      <Text
                        style={{
                          fontSize: 11.5,
                          fontWeight: '700',
                          color: colors.accent,
                          fontVariant: ['tabular-nums'],
                        }}
                      >
                        {activeVariantIndex + 1}/{variantCount}
                      </Text>
                    )}
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="下一个回复版本"
                    disabled={isBusy || activeVariantIndex >= variantCount - 1}
                    hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      onSelectVariant?.(turn.id, activeVariantIndex + 1);
                    }}
                    style={{
                      width: 28,
                      height: 30,
                      alignItems: 'center',
                      justifyContent: 'center',
                      opacity:
                        isBusy || activeVariantIndex >= variantCount - 1
                          ? 0.35
                          : 1,
                    }}
                  >
                    <ChevronRight size={14} color={colors.accent} />
                  </Pressable>
                </View>
              ) : null}

              {isLatestTurn ? (
                <>
                  <Pressable
                    testID={`turn-copy-btn-${turn.turn_index}`}
                    onPress={() => void handleCopyText()}
                    hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                    style={({ pressed }) => [
                      styles.quickBtn,
                      {
                        borderRadius: radii.pill,
                        backgroundColor: pressed
                          ? colors.surfaceActive
                          : actionBtnBg,
                      },
                    ]}
                  >
                    {copied ? (
                      <Check size={13} color={colors.statusDotOnline} />
                    ) : (
                      <Copy size={13} color={colors.foregroundMuted} />
                    )}
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: '500',
                        color: copied
                          ? colors.statusDotOnline
                          : colors.foregroundMuted,
                      }}
                    >
                      {copied ? '已复制' : '复制'}
                    </Text>
                  </Pressable>

                  {!isOpeningGreeting ? (
                    <Pressable
                      testID={`turn-regen-btn-${turn.turn_index}`}
                      disabled={isBusy}
                      onPress={onQuickRegenerate}
                      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                      style={({ pressed }) => [
                        styles.quickBtn,
                        {
                          borderRadius: radii.pill,
                          backgroundColor: pressed
                            ? colors.surfaceActive
                            : actionBtnBg,
                          opacity: isBusy ? 0.45 : 1,
                        },
                      ]}
                    >
                      <RotateCw size={13} color={colors.foregroundMuted} />
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: '500',
                          color: colors.foregroundMuted,
                        }}
                      >
                        重生成
                      </Text>
                    </Pressable>
                  ) : null}
                </>
              ) : null}

              {directorDebugMode ? (
                <Pressable
                  testID={`turn-director-btn-${turn.turn_index}`}
                  onPress={() =>
                    onOpenActionSheet?.(turn, isLatestTurn, 'director_details')
                  }
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  style={({ pressed }) => [
                    styles.quickBtn,
                    {
                      borderRadius: radii.pill,
                      backgroundColor: pressed
                        ? colors.surfaceActive
                        : colors.warnSoft,
                    },
                  ]}
                >
                  <SlidersHorizontal size={12.5} color={colors.directorWarn} />
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '600',
                      color: colors.directorWarn,
                    }}
                  >
                    导演详情
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                testID={`turn-more-btn-${turn.turn_index}`}
                accessibilityRole="button"
                accessibilityLabel={`第 ${turn.turn_index} 轮更多操作`}
                onPress={() => onOpenActionSheet?.(turn, isLatestTurn, 'menu')}
                hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                style={({ pressed }) => [
                  styles.quickBtn,
                  {
                    borderRadius: radii.pill,
                    backgroundColor: pressed
                      ? colors.surfaceActive
                      : actionBtnBg,
                  },
                ]}
              >
                <MoreHorizontal size={14} color={colors.foregroundMuted} />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '500',
                    color: colors.foregroundMuted,
                  }}
                >
                  更多
                </Text>
              </Pressable>
            </View>

            {footerMetricsText ? (
              <Text
                style={{
                  fontSize: 10.5,
                  lineHeight: 15,
                  fontFamily: 'monospace',
                  color: colors.foregroundMuted,
                  flexShrink: 1,
                }}
              >
                {footerMetricsText}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  container: {
    width: '100%',
    gap: 10,
  },
  proactiveWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginVertical: 2,
    paddingHorizontal: 4,
  },
  proactiveLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth * 2,
  },
  proactivePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 4,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  turnCard: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 15,
    paddingVertical: 13,
    gap: 11,
  },
  roleHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  roleHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  roleAvatar: {
    width: 26,
    height: 26,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  liveBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  turnIndexBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  markdownWrap: {
    paddingTop: 1,
  },
  phasePill: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  stateSettlingFooter: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 2,
  },
  statusPill: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 11,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  actionBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingTop: 10,
    marginTop: 2,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
  actionGroup: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  quickBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4.5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    minHeight: 34,
  },
});
