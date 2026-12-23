/**
 * 角色卡构建师「构建对话」主视图（ArchitectChatTab）。
 * - 展示历史 session.messages 与 useArchitectStreamStore 实时流式消息（可折叠思考块、Markdown 正文、工具胶囊）；
 * - 点击 upsert_draft_file / patch_draft_file / classify_worldbook_entries / update_greetings 等动作胶囊，
 *   立即联动切至「草稿审核」视图并打开对应文件或面板；
 * - 底部使用 KeyboardStickyView 贴合软键盘，流式生成时右侧按钮切换为红色中断按钮调用 abortArchitectChat()。
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  ArrowDown,
  BookOpen,
  CheckCircle2,
  FileCode2,
  MessageSquareQuote,
  Send,
  Sparkles,
  Square,
  Wrench,
} from 'lucide-react-native';
import type {
  ArchitectChatMessage,
  ArchitectSession,
  ArchitectToolEvent,
} from '@/api/types';
import { MarkdownBlock, ThinkingBlock } from '@/components/chat';
import { formatTimestamp } from '@/lib/utils';
import {
  useArchitectStreamStore,
  type ArchitectStreamToolItem,
} from '@/stores/useArchitectStreamStore';
import { useTheme } from '@/theme';
import {
  getShortDraftPath,
  getStageMeta,
  resolveArchitectToolTarget,
  type ArchitectToolNavTarget,
} from './architectUtils';

export interface ArchitectChatTabProps {
  session: ArchitectSession;
  isSending: boolean;
  isAborting: boolean;
  onSendMessage: (message: string) => Promise<boolean> | boolean | void;
  onAbort: () => void;
  onToolNavigate: (target: ArchitectToolNavTarget) => void;
}

interface NormalizedCapsule {
  key: string;
  toolName: string;
  label: string;
  targetPath?: string | null;
  status: 'running' | 'done' | 'error';
  summary?: string | null;
}

function mapPersistedTools(
  msgId: string,
  events?: ArchitectToolEvent[],
): NormalizedCapsule[] {
  if (!events || events.length === 0) {
    return [];
  }
  return events.map((ev, idx) => ({
    key: ev.tool_call_id || `${msgId}-tool-${idx}`,
    toolName: ev.tool_name,
    label: ev.label || ev.tool_name,
    targetPath: ev.target_path,
    status: ev.is_error ? 'error' : 'done',
    summary: ev.summary,
  }));
}

function mapStreamTools(events: ArchitectStreamToolItem[]): NormalizedCapsule[] {
  return events.map((ev, idx) => ({
    key: ev.toolCallId || `stream-tool-${idx}`,
    toolName: ev.toolName,
    label: ev.label,
    targetPath: ev.targetPath,
    status: ev.status,
    summary: ev.summary,
  }));
}

function ToolCapsuleList({
  items,
  onNavigate,
}: {
  items: NormalizedCapsule[];
  onNavigate: (target: ArchitectToolNavTarget) => void;
}) {
  const { colors, radii } = useTheme();

  if (items.length === 0) {
    return null;
  }

  return (
    <View style={styles.capsuleWrap}>
      {items.map((item) => {
        const navTarget = resolveArchitectToolTarget(
          item.toolName,
          item.targetPath,
        );
        const clickable = Boolean(navTarget);

        const bg =
          item.status === 'error'
            ? colors.dangerSoft
            : item.status === 'running'
              ? colors.accentSoft
              : colors.background;

        const borderColor =
          item.status === 'error'
            ? colors.danger
            : item.status === 'running'
              ? colors.accent
              : colors.border;

        const fg =
          item.status === 'error'
            ? colors.danger
            : item.status === 'running'
              ? colors.accent
              : colors.foreground;

        const iconNode =
          item.status === 'running' ? (
            <ActivityIndicator size={12} color={colors.accent} />
          ) : item.status === 'error' ? (
            <AlertCircle size={13} color={colors.danger} />
          ) : item.toolName === 'classify_worldbook_entries' ? (
            <BookOpen size={13} color={colors.statusDotOnline} />
          ) : item.toolName === 'update_greetings' ? (
            <MessageSquareQuote size={13} color={colors.statusDotOnline} />
          ) : item.targetPath ? (
            <FileCode2 size={13} color={colors.statusDotOnline} />
          ) : (
            <CheckCircle2 size={13} color={colors.statusDotOnline} />
          );

        const shortTarget = item.targetPath
          ? getShortDraftPath(item.targetPath)
          : null;
        const showSecondaryPath =
          Boolean(shortTarget) &&
          shortTarget !== null &&
          !item.label.includes(shortTarget);

        const inner = (
          <>
            {iconNode}
            <Text
              numberOfLines={1}
              style={[styles.capsuleLabel, { color: fg }]}
            >
              {item.label}
            </Text>
            {showSecondaryPath && shortTarget ? (
              <Text
                numberOfLines={1}
                style={[
                  styles.capsulePath,
                  { color: colors.foregroundMuted },
                ]}
              >
                {shortTarget}
              </Text>
            ) : null}
          </>
        );

        if (clickable && navTarget) {
          return (
            <Pressable
              key={item.key}
              testID={`architect-tool-capsule-${item.toolName}`}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                onNavigate(navTarget);
              }}
              accessibilityRole="button"
              accessibilityLabel={`${item.label}，点击查看对应草稿`}
              style={({ pressed }) => [
                styles.capsulePill,
                {
                  backgroundColor: pressed ? colors.surfaceActive : bg,
                  borderColor,
                  borderRadius: radii.pill,
                },
              ]}
            >
              {inner}
            </Pressable>
          );
        }

        return (
          <View
            key={item.key}
            style={[
              styles.capsulePill,
              {
                backgroundColor: bg,
                borderColor,
                borderRadius: radii.pill,
              },
            ]}
          >
            {inner}
          </View>
        );
      })}
    </View>
  );
}

/**
 * 构建师对话流与底部贴合键盘输入视图。
 */
export function ArchitectChatTab({
  session,
  isSending,
  isAborting,
  onSendMessage,
  onAbort,
  onToolNavigate,
}: ArchitectChatTabProps) {
  const { colors, radii, spacing } = useTheme();

  const [inputText, setInputText] = useState('');
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const scrollRef = useRef<ScrollView | null>(null);
  const autoScrollRef = useRef(true);

  const streamSessionId = useArchitectStreamStore((s) => s.sessionId);
  const streamMessageId = useArchitectStreamStore((s) => s.messageId);
  const isLocalStreaming = useArchitectStreamStore((s) => s.isStreaming);
  const pendingUserMessage = useArchitectStreamStore((s) => s.pendingUserMessage);
  const thinkingText = useArchitectStreamStore((s) => s.thinkingText);
  const responseText = useArchitectStreamStore((s) => s.responseText);
  const isActivelyThinking = useArchitectStreamStore((s) => s.isActivelyThinking);
  const thinkingStartedAt = useArchitectStreamStore((s) => s.thinkingStartedAt);
  const thinkingAccumulatedMs = useArchitectStreamStore(
    (s) => s.thinkingAccumulatedMs,
  );
  const thinkingDurationMs = useArchitectStreamStore((s) => s.thinkingDurationMs);
  const streamTools = useArchitectStreamStore((s) => s.toolEvents);
  const lastError = useArchitectStreamStore((s) => s.lastError);
  const clearError = useArchitectStreamStore((s) => s.clearError);

  const isSameSessionStream =
    !streamSessionId || streamSessionId === session.id;
  const isGenerating =
    (isLocalStreaming && isSameSessionStream) ||
    session.is_generating ||
    isSending;

  const messages: ArchitectChatMessage[] = session.messages ?? [];

  const streamAlreadyPersisted = useMemo(() => {
    if (!streamMessageId) {
      return false;
    }
    return messages.some((m) => m.id === streamMessageId);
  }, [messages, streamMessageId]);

  const showLiveStreamBubble =
    isSameSessionStream &&
    !streamAlreadyPersisted &&
    (isGenerating ||
      Boolean(thinkingText) ||
      Boolean(responseText) ||
      streamTools.length > 0);

  const showPendingUserBubble = useMemo(() => {
    if (!isSameSessionStream || !pendingUserMessage) {
      return false;
    }
    const lastMsg = messages[messages.length - 1];
    if (
      lastMsg &&
      lastMsg.role === 'user' &&
      lastMsg.content.trim() === pendingUserMessage.trim()
    ) {
      return false;
    }
    return true;
  }, [isSameSessionStream, messages, pendingUserMessage]);

  const stageMeta = getStageMeta(session.stage);

  const scrollToBottom = (animated = true) => {
    scrollRef.current?.scrollToEnd({ animated });
  };

  const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distToBottom =
      contentSize.height - contentOffset.y - layoutMeasurement.height;
    const nearBottom = distToBottom < 90;
    autoScrollRef.current = nearBottom;
    setShowScrollBottom(!nearBottom && contentSize.height > layoutMeasurement.height + 120);
  };

  useEffect(() => {
    if (autoScrollRef.current) {
      scrollToBottom(false);
    }
  }, [
    messages.length,
    responseText,
    thinkingText,
    streamTools.length,
    showPendingUserBubble,
  ]);

  // 软键盘弹出时若原本接近底部，自动滚到底部避免对话被输入框遮挡
  useEffect(() => {
    const sub = Keyboard.addListener('keyboardDidShow', () => {
      if (autoScrollRef.current) {
        setTimeout(() => scrollToBottom(true), 60);
      }
    });
    return () => {
      sub.remove();
    };
  }, []);

  const handleSubmit = async () => {
    const trimmed = inputText.trim();
    if (!trimmed || isGenerating) {
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    autoScrollRef.current = true;
    clearError();
    const prevDraft = inputText;
    setInputText('');
    const ok = await onSendMessage(trimmed);
    if (ok === false) {
      setInputText((current) => (current.trim() ? current : prevDraft));
    }
  };

  return (
    <KeyboardAvoidingView
      behavior="padding"
      style={[styles.container, { backgroundColor: colors.background }]}
    >
      {/* 对话滚动主体 */}
      <View style={styles.listWrapper}>
        <ScrollView
          ref={scrollRef}
          onScroll={handleScroll}
          scrollEventThrottle={32}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            styles.scrollContent,
            {
              paddingHorizontal: spacing.md,
              paddingTop: spacing.md,
              paddingBottom: spacing.lg,
            },
          ]}
        >
          {messages.length === 0 &&
          !showLiveStreamBubble &&
          !showPendingUserBubble ? (
            <View style={styles.emptyStageHero}>
              <View
                style={[
                  styles.heroIcon,
                  {
                    backgroundColor: colors.accentSoft,
                    borderRadius: radii.card,
                  },
                ]}
              >
                <Sparkles size={22} color={colors.accent} />
              </View>
              <Text style={[styles.heroTitle, { color: colors.foreground }]}>
                阶段 {stageMeta.stage}：{stageMeta.title}
              </Text>
              <Text style={[styles.heroDesc, { color: colors.foregroundMuted }]}>
                {stageMeta.description}
              </Text>
              <Text
                style={[
                  styles.heroHint,
                  { color: colors.foregroundExtraMuted },
                ]}
              >
                点击下方快捷引导立即启动，或直接输入你的设定与修改意见。
              </Text>
            </View>
          ) : (
            <View style={{ gap: spacing.md }}>
              {messages.map((msg) => {
                if (msg.role === 'user') {
                  return (
                    <View key={msg.id} style={styles.userRow}>
                      <View
                        style={[
                          styles.userBubble,
                          {
                            backgroundColor: colors.sidebar,
                            borderTopLeftRadius: radii.card,
                            borderTopRightRadius: radii.card,
                            borderBottomLeftRadius: radii.card,
                            borderBottomRightRadius: radii.xs,
                          },
                        ]}
                      >
                        <Text
                          selectable
                          style={[styles.userText, { color: colors.foreground }]}
                        >
                          {msg.content}
                        </Text>
                      </View>
                    </View>
                  );
                }

                const capsules = mapPersistedTools(msg.id, msg.tool_events);

                return (
                  <View key={msg.id} style={styles.assistantTurn}>
                    <View style={styles.assistantMetaRow}>
                      <Wrench size={12} color={colors.accent} />
                      <Text
                        style={[
                          styles.assistantName,
                          { color: colors.foreground },
                        ]}
                      >
                        角色卡构建师
                      </Text>
                      {msg.stage ? (
                        <View
                          style={[
                            styles.stageMiniTag,
                            {
                              backgroundColor: colors.sidebar,
                              borderRadius: radii.sm,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.stageMiniTagText,
                              { color: colors.foregroundMuted },
                            ]}
                          >
                            阶段 {msg.stage}
                          </Text>
                        </View>
                      ) : null}
                      {msg.created_at > 0 ? (
                        <Text
                          style={[
                            styles.timeText,
                            { color: colors.foregroundExtraMuted },
                          ]}
                        >
                          {formatTimestamp(msg.created_at, 'time')}
                        </Text>
                      ) : null}
                    </View>

                    {msg.thinking ? (
                      <ThinkingBlock
                        content={msg.thinking}
                        defaultExpanded={false}
                      />
                    ) : null}

                    <ToolCapsuleList
                      items={capsules}
                      onNavigate={onToolNavigate}
                    />

                    {msg.content ? (
                      <View
                        style={[
                          styles.assistantCard,
                          {
                            backgroundColor: colors.card,
                            borderColor: colors.borderSubtle,
                            borderRadius: radii.card,
                          },
                        ]}
                      >
                        <MarkdownBlock content={msg.content} />
                      </View>
                    ) : null}
                  </View>
                );
              })}

              {/* 乐观用户气泡 */}
              {showPendingUserBubble && pendingUserMessage ? (
                <View style={styles.userRow}>
                  <View
                    style={[
                      styles.userBubble,
                      {
                        backgroundColor: colors.sidebar,
                        borderTopLeftRadius: radii.card,
                        borderTopRightRadius: radii.card,
                        borderBottomLeftRadius: radii.card,
                        borderBottomRightRadius: radii.xs,
                      },
                    ]}
                  >
                    <Text
                      selectable
                      style={[styles.userText, { color: colors.foreground }]}
                    >
                      {pendingUserMessage}
                    </Text>
                  </View>
                </View>
              ) : null}

              {/* 实时流式输出气泡 */}
              {showLiveStreamBubble ? (
                <View style={styles.assistantTurn}>
                  <View style={styles.assistantMetaRow}>
                    <Wrench size={12} color={colors.accent} />
                    <Text
                      style={[
                        styles.assistantName,
                        { color: colors.foreground },
                      ]}
                    >
                      角色卡构建师
                    </Text>
                    {isGenerating ? (
                      <View style={styles.streamingBadge}>
                        <ActivityIndicator size={11} color={colors.accent} />
                        <Text
                          style={{
                            fontSize: 11.5,
                            fontWeight: '600',
                            color: colors.accent,
                          }}
                        >
                          正在推演与编辑草稿...
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  {thinkingText || isActivelyThinking ? (
                    <ThinkingBlock
                      content={thinkingText}
                      isThinking={isActivelyThinking}
                      hasResponseStarted={Boolean(responseText)}
                      startedAt={thinkingStartedAt}
                      baseElapsedMs={thinkingAccumulatedMs}
                      durationMs={thinkingDurationMs}
                    />
                  ) : null}

                  <ToolCapsuleList
                    items={mapStreamTools(streamTools)}
                    onNavigate={onToolNavigate}
                  />

                  {responseText ? (
                    <View
                      style={[
                        styles.assistantCard,
                        {
                          backgroundColor: colors.background,
                          borderColor: colors.accent,
                          borderRadius: radii.card,
                        },
                      ]}
                    >
                      <MarkdownBlock
                        content={responseText}
                        isStreaming={isGenerating}
                      />
                    </View>
                  ) : isGenerating &&
                    !thinkingText &&
                    streamTools.length === 0 ? (
                    <View
                      style={[
                        styles.waitingCard,
                        {
                          backgroundColor: colors.card,
                          borderColor: colors.border,
                          borderRadius: radii.card,
                        },
                      ]}
                    >
                      <ActivityIndicator size="small" color={colors.accent} />
                      <Text
                        style={{
                          fontSize: 13,
                          color: colors.foregroundMuted,
                        }}
                      >
                        构建师正在分析当前草稿...
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}

              {/* 流式异常提示 */}
              {lastError && isSameSessionStream ? (
                <View
                  style={[
                    styles.errorBanner,
                    {
                      backgroundColor: colors.dangerSoft,
                      borderColor: colors.danger,
                      borderRadius: radii.md,
                    },
                  ]}
                >
                  <AlertCircle size={16} color={colors.danger} />
                  <Text style={[styles.errorText, { color: colors.danger }]}>
                    {lastError}
                  </Text>
                </View>
              ) : null}
            </View>
          )}
        </ScrollView>

        {showScrollBottom ? (
          <Pressable
            onPress={() => {
              autoScrollRef.current = true;
              scrollToBottom(true);
            }}
            accessibilityRole="button"
            accessibilityLabel="回到底部最新消息"
            style={[
              styles.scrollBottomFab,
              {
                backgroundColor: colors.background,
                borderColor: colors.border,
              },
            ]}
          >
            <ArrowDown size={17} color={colors.foreground} />
          </Pressable>
        ) : null}
      </View>

      {/* 底部随键盘整体上移的快捷引导与输入区 */}
      <View
        style={[
          styles.composerOuter,
          {
            backgroundColor: colors.background,
            borderTopColor: colors.border,
          },
        ]}
      >
          {/* 当前阶段快捷引导胶囊条 */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.quickPromptRow}
          >
            {stageMeta.quickPrompts.map((prompt) => (
              <Pressable
                key={prompt.label}
                disabled={isGenerating}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  autoScrollRef.current = true;
                  clearError();
                  onSendMessage(prompt.message);
                }}
                style={({ pressed }) => [
                  styles.quickPromptChip,
                  {
                    backgroundColor: pressed ? colors.surfaceActive : colors.card,
                    borderColor: colors.border,
                    borderRadius: radii.pill,
                    opacity: isGenerating ? 0.45 : 1,
                  },
                ]}
              >
                <Sparkles size={12} color={colors.accent} />
                <Text
                  style={[
                    styles.quickPromptText,
                    { color: colors.foregroundMuted },
                  ]}
                >
                  {prompt.label}
                </Text>
              </Pressable>
            ))}
          </ScrollView>

          {/* 主胶囊输入行 */}
          <View
            style={[
              styles.inputBar,
              {
                backgroundColor: colors.card,
                borderColor: colors.border,
                borderRadius: radii.composerExpanded,
              },
            ]}
          >
            <TextInput
              testID="architect-chat-input"
              accessibilityLabel="向构建师发送消息"
              value={inputText}
              onChangeText={setInputText}
              multiline
              placeholder={
                isGenerating
                  ? '构建师正在回复与更新草稿，可提前起草下一条反馈或点右侧停止...'
                  : '与构建师讨论设定、提出修改要求或推进阶段...'
              }
              placeholderTextColor={colors.foregroundExtraMuted}
              style={[styles.textInput, { color: colors.foreground }]}
            />

            {isGenerating ? (
              <Pressable
                testID="architect-chat-send-btn"
                accessibilityRole="button"
                accessibilityLabel="中断构建师生成"
                disabled={isAborting}
                onPress={() => {
                  void Haptics.impactAsync(
                    Haptics.ImpactFeedbackStyle.Medium,
                  ).catch(() => {});
                  onAbort();
                }}
                style={({ pressed }) => [
                  styles.actionCircleBtn,
                  {
                    backgroundColor: colors.danger,
                    opacity: isAborting ? 0.6 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                {isAborting ? (
                  <ActivityIndicator size="small" color="#FFFFFF" />
                ) : (
                  <Square size={14} color="#FFFFFF" fill="#FFFFFF" />
                )}
              </Pressable>
            ) : (
              <Pressable
                testID="architect-chat-send-btn"
                accessibilityRole="button"
                accessibilityLabel="发送消息给构建师"
                disabled={!inputText.trim()}
                onPress={handleSubmit}
                style={({ pressed }) => [
                  styles.actionCircleBtn,
                  {
                    backgroundColor: colors.primary,
                    opacity: !inputText.trim() ? 0.35 : pressed ? 0.82 : 1,
                  },
                ]}
              >
                <Send size={15} color={colors.primaryFg} />
              </Pressable>
            )}
          </View>
        </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  listWrapper: {
    flex: 1,
    position: 'relative',
  },
  scrollContent: {
    flexGrow: 1,
  },
  emptyStageHero: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 36,
    paddingHorizontal: 20,
    gap: 8,
  },
  heroIcon: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  heroDesc: {
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: 'center',
  },
  heroHint: {
    fontSize: 12,
    textAlign: 'center',
    marginTop: 4,
  },
  userRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  userBubble: {
    maxWidth: '86%',
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  userText: {
    fontSize: 14.5,
    lineHeight: 22,
  },
  assistantTurn: {
    gap: 8,
  },
  assistantMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  assistantName: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  stageMiniTag: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
  },
  stageMiniTagText: {
    fontSize: 10.5,
    fontWeight: '600',
  },
  timeText: {
    fontSize: 11,
  },
  streamingBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  assistantCard: {
    borderWidth: 1,
    paddingHorizontal: 13,
    paddingVertical: 11,
  },
  waitingCard: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  capsuleWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  capsulePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
    maxWidth: '100%',
  },
  capsuleLabel: {
    fontSize: 12,
    fontWeight: '600',
    flexShrink: 1,
  },
  capsulePath: {
    fontFamily: 'monospace',
    fontSize: 11,
    flexShrink: 1,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    padding: 12,
    borderWidth: 1,
  },
  errorText: {
    flex: 1,
    fontSize: 12.5,
    lineHeight: 18,
  },
  scrollBottomFab: {
    position: 'absolute',
    right: 14,
    bottom: 12,
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 3,
  },
  composerOuter: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    paddingTop: 8,
    paddingBottom: 8,
    paddingHorizontal: 12,
    gap: 8,
  },
  quickPromptRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  quickPromptChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
  },
  quickPromptText: {
    fontSize: 12,
    fontWeight: '500',
  },
  inputBar: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    borderWidth: 1,
    paddingLeft: 14,
    paddingRight: 6,
    paddingVertical: 6,
  },
  textInput: {
    flex: 1,
    fontSize: 14.5,
    lineHeight: 21,
    maxHeight: 120,
    minHeight: 34,
    paddingVertical: 6,
  },
  actionCircleBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
