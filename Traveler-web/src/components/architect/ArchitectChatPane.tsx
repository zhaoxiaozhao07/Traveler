import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  FileCode2,
  Loader2,
  MessageSquareQuote,
  Send,
  Sparkles,
  Square,
  Wrench,
} from 'lucide-react';
import type {
  ArchitectChatMessage,
  ArchitectSession,
  ArchitectToolEvent,
} from '@/api/types';
import { MarkdownBlock } from '@/components/chat/MarkdownBlock';
import { ThinkingBlock } from '@/components/chat/ThinkingBlock';
import { cn, formatTimestamp } from '@/lib/utils';
import {
  useArchitectStreamStore,
  type ArchitectStreamToolItem,
} from '@/stores/useArchitectStreamStore';
import { getStageMeta } from './architectUtils';

export interface ArchitectChatPaneProps {
  session: ArchitectSession;
  isSending: boolean;
  isAborting: boolean;
  onSendMessage: (message: string) => Promise<boolean> | boolean | void;
  onAbort: () => void;
  /** 点击工具胶囊时联动定位右侧草稿文件、世界书分层视图或开场白管理面板 */
  onToolNavigate: (target: {
    kind: 'file' | 'worldbook' | 'greetings';
    path?: string;
  }) => void;
}

function isDesktopEnterSendEnv(): boolean {
  if (typeof window === 'undefined') {
    return true;
  }
  const isWideViewport = window.innerWidth >= 768;
  const isCoarsePointer =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;
  return isWideViewport && !isCoarsePointer;
}

interface NormalizedCapsule {
  key: string;
  toolName: string;
  label: string;
  targetPath?: string | null;
  status: 'running' | 'done' | 'error';
  summary?: string | null;
}

function resolveToolTarget(capsule: NormalizedCapsule): {
  kind: 'file' | 'worldbook' | 'greetings';
  path?: string;
} | null {
  if (capsule.toolName === 'classify_worldbook_entries') {
    return { kind: 'worldbook' };
  }
  if (capsule.toolName === 'update_greetings') {
    return { kind: 'greetings' };
  }
  if (capsule.targetPath && capsule.targetPath.trim()) {
    return { kind: 'file', path: capsule.targetPath.trim() };
  }
  return null;
}

function ToolCapsuleList({
  items,
  onNavigate,
}: {
  items: NormalizedCapsule[];
  onNavigate: ArchitectChatPaneProps['onToolNavigate'];
}) {
  if (items.length === 0) {
    return null;
  }

  return (
    <div className="my-2 flex flex-wrap gap-1.5">
      {items.map((item) => {
        const navTarget = resolveToolTarget(item);
        const clickable = Boolean(navTarget);

        const iconNode =
          item.status === 'running' ? (
            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--accent)]" />
          ) : item.status === 'error' ? (
            <AlertCircle className="h-3 w-3 shrink-0 text-[var(--danger)]" />
          ) : item.toolName === 'classify_worldbook_entries' ? (
            <BookOpen className="h-3 w-3 shrink-0 text-[var(--success)]" />
          ) : item.toolName === 'update_greetings' ? (
            <MessageSquareQuote className="h-3 w-3 shrink-0 text-[var(--success)]" />
          ) : item.targetPath ? (
            <FileCode2 className="h-3 w-3 shrink-0 text-[var(--success)]" />
          ) : (
            <CheckCircle2 className="h-3 w-3 shrink-0 text-[var(--success)]" />
          );

        const content = (
          <>
            {iconNode}
            <span className="max-w-[260px] truncate">{item.label}</span>
          </>
        );

        const baseClass = cn(
          'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-colors',
          item.status === 'error'
            ? 'border-[var(--danger)]/35 bg-[var(--danger-bg)]/60 text-[var(--danger)]'
            : item.status === 'running'
              ? 'border-[var(--accent)]/35 bg-[var(--accent-soft)]/50 text-[var(--accent)]'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)]',
          clickable &&
            'cursor-pointer hover:border-[var(--accent)]/50 hover:bg-[var(--bg-hover)]',
        );

        if (clickable && navTarget) {
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => onNavigate(navTarget)}
              title={
                item.summary
                  ? `${item.summary}（点击定位到右侧视图）`
                  : '点击定位到右侧对应文件或面板'
              }
              className={baseClass}
            >
              {content}
            </button>
          );
        }

        return (
          <span
            key={item.key}
            title={item.summary ?? item.toolName}
            className={baseClass}
          >
            {content}
          </span>
        );
      })}
    </div>
  );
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

/**
 * 构建师左侧对话区：
 * - 复用 MarkdownBlock 与 ThinkingBlock 呈现多轮讨论与实时流式生成；
 * - 工具调用渲染为可点击胶囊，一键联动定位右侧草稿文件、世界书分层或开场白面板；
 * - 内置当前阶段快捷引导提示按钮与停止生成控制。
 */
export function ArchitectChatPane({
  session,
  isSending,
  isAborting,
  onSendMessage,
  onAbort,
  onToolNavigate,
}: ArchitectChatPaneProps) {
  const [inputText, setInputText] = useState('');
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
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

  // 检测后端消息列表是否已经包含流式 messageId，避免流式收口瞬间重复渲染同一条助手消息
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

  // 若本地乐观用户消息尚未落库出现在末尾，临时补充展示一条用户气泡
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

  // 监听用户滚动位置，接近底部时自动跟随流式输出滚动
  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) {
      return;
    }
    const distToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    autoScrollRef.current = distToBottom < 96;
  };

  useEffect(() => {
    if (!autoScrollRef.current) {
      return;
    }
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    messages.length,
    responseText,
    thinkingText,
    streamTools.length,
    showPendingUserBubble,
  ]);

  // 自动调节输入区高度
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
  }, [inputText]);

  const isComposingRef = useRef(false);

  const handleSubmit = async () => {
    const trimmed = inputText.trim();
    if (!trimmed || isGenerating) {
      return;
    }
    autoScrollRef.current = true;
    clearError();
    const prevDraft = inputText;
    setInputText('');
    const result = await onSendMessage(trimmed);
    if (result === false) {
      setInputText((current) => (current.trim() ? current : prevDraft));
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter') {
      return;
    }
    if (
      isComposingRef.current ||
      e.nativeEvent.isComposing ||
      e.keyCode === 229
    ) {
      return;
    }
    if (!isDesktopEnterSendEnv()) {
      return;
    }
    if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) {
      return;
    }
    e.preventDefault();
    void handleSubmit();
  };

  return (
    <section
      aria-label="构建师对话区"
      className="flex h-full min-h-0 flex-col bg-[var(--bg-canvas)]"
    >
      {/* 对话滚动流 */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto px-3.5 py-4 sm:px-5"
      >
        {messages.length === 0 && !showLiveStreamBubble && !showPendingUserBubble ? (
          <div className="mx-auto flex max-w-md flex-col items-center justify-center py-10 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)]">
              <Sparkles className="h-5 w-5" />
            </div>
            <h3 className="mt-3 text-sm font-semibold text-[var(--text-primary)]">
              阶段 {stageMeta.stage}：{stageMeta.title}
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
              {stageMeta.description}
            </p>
            <p className="mt-2 text-[11px] text-[var(--text-secondary)]/85">
              你可以点击下方快捷引导立即启动，或直接输入你的具体修改想法。
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {messages.map((msg) => {
              if (msg.role === 'user') {
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[88%] rounded-2xl rounded-tr-sm bg-[var(--bg-user-bubble)] px-3.5 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-primary)]">
                      {msg.content}
                    </div>
                  </div>
                );
              }

              const capsules = mapPersistedTools(msg.id, msg.tool_events);
              return (
                <div key={msg.id} className="space-y-1.5">
                  <div className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                    <span className="inline-flex items-center gap-1 font-semibold text-[var(--text-primary)]">
                      <Wrench className="h-3 w-3 text-[var(--accent)]" />
                      角色卡构建师
                    </span>
                    {msg.stage && (
                      <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 text-[10px]">
                        阶段 {msg.stage}
                      </span>
                    )}
                    {msg.created_at > 0 && (
                      <span>{formatTimestamp(msg.created_at, 'time')}</span>
                    )}
                  </div>

                  {msg.thinking && (
                    <ThinkingBlock
                      content={msg.thinking}
                      defaultExpanded={false}
                    />
                  )}

                  <ToolCapsuleList items={capsules} onNavigate={onToolNavigate} />

                  {msg.content && (
                    <div className="rounded-2xl border border-[var(--border-subtle)]/80 bg-[var(--bg-surface)] px-3.5 py-3">
                      <MarkdownBlock
                        content={msg.content}
                        className="text-[13.5px]"
                      />
                    </div>
                  )}
                </div>
              );
            })}

            {/* 本地乐观用户消息 */}
            {showPendingUserBubble && pendingUserMessage && (
              <div className="flex justify-end">
                <div className="max-w-[88%] rounded-2xl rounded-tr-sm bg-[var(--bg-user-bubble)] px-3.5 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-primary)]">
                  {pendingUserMessage}
                </div>
              </div>
            )}

            {/* 实时流式输出气泡 */}
            {showLiveStreamBubble && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                  <span className="inline-flex items-center gap-1 font-semibold text-[var(--text-primary)]">
                    <Wrench className="h-3 w-3 text-[var(--accent)]" />
                    角色卡构建师
                  </span>
                  {isGenerating && (
                    <span className="inline-flex items-center gap-1 text-[var(--accent)]">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      正在推演与编辑草稿…
                    </span>
                  )}
                </div>

                {(thinkingText || isActivelyThinking) && (
                  <ThinkingBlock
                    content={thinkingText}
                    isThinking={isActivelyThinking}
                    hasResponseStarted={Boolean(responseText)}
                    startedAt={thinkingStartedAt}
                    baseElapsedMs={thinkingAccumulatedMs}
                    durationMs={thinkingDurationMs}
                  />
                )}

                <ToolCapsuleList
                  items={mapStreamTools(streamTools)}
                  onNavigate={onToolNavigate}
                />

                {responseText ? (
                  <div className="rounded-2xl border border-[var(--accent)]/35 bg-[var(--bg-surface)] px-3.5 py-3">
                    <MarkdownBlock
                      content={responseText}
                      isStreaming={isGenerating}
                      className="text-[13.5px]"
                    />
                  </div>
                ) : (
                  isGenerating &&
                  !thinkingText &&
                  streamTools.length === 0 && (
                    <div className="inline-flex items-center gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-xs text-[var(--text-secondary)]">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                      <span className="animate-breathe">构建师正在分析当前草稿…</span>
                    </div>
                  )
                )}
              </div>
            )}

            {/* 流式异常横幅 */}
            {lastError && isSameSessionStream && (
              <div className="flex items-start gap-2 rounded-xl border border-[var(--danger)]/35 bg-[var(--danger-bg)]/70 px-3 py-2.5 text-xs text-[var(--danger)]">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="min-w-0 flex-1 break-words">{lastError}</div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 阶段快捷引导提示栏 */}
      <div className="shrink-0 border-t border-[var(--border-subtle)]/70 bg-[var(--bg-surface-subtle)]/60 px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {stageMeta.quickPrompts.map((prompt) => (
            <button
              key={prompt.label}
              type="button"
              disabled={isGenerating}
              onClick={() => {
                autoScrollRef.current = true;
                clearError();
                onSendMessage(prompt.message);
              }}
              className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent)]/45 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Sparkles className="h-3 w-3 shrink-0 text-[var(--accent)]" />
              <span>{prompt.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* 底部输入与发送 / 停止控制栏 */}
      <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="flex items-end gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 shadow-xs transition-colors focus-within:border-[var(--accent)]">
          <textarea
            ref={textareaRef}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            rows={1}
            placeholder={
              isGenerating
                ? '构建师正在回复与更新草稿，可提前起草下一条反馈或点击右侧停止…'
                : '与构建师讨论设定、提出修改要求或推进阶段…（Enter 发送，Shift+Enter 换行）'
            }
            className="max-h-[168px] min-h-[24px] min-w-0 flex-1 resize-none bg-transparent text-[13.5px] leading-relaxed text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)]/70"
          />

          {isGenerating ? (
            <button
              type="button"
              onClick={onAbort}
              disabled={isAborting}
              title="停止生成"
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--danger)] px-3 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-60 dark:text-[#131314]"
            >
              {isAborting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Square className="h-3 w-3 fill-current" />
              )}
              <span>停止</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={!inputText.trim()}
              aria-label="发送消息"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent)] text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-40 dark:text-[#131314]"
            >
              <Send className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
