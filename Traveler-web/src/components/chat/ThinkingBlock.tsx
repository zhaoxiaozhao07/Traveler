import { memo, useEffect, useRef, useState } from 'react';
import { Brain, ChevronDown, ChevronRight, Lock } from 'lucide-react';
import { cn, formatDurationMs } from '@/lib/utils';

export interface ThinkingSegment {
  content: string;
  redacted?: boolean;
}

export interface ThinkingBlockProps {
  /** 单段思考正文内容（向后兼容） */
  content?: string;
  /** 同一回合多步思考分段（如工具调用前后多轮推理），将整合在同一个折叠面板中 */
  segments?: ThinkingSegment[];
  /** 是否正在流式思考中 */
  isThinking?: boolean;
  /** 正文回复是否已经开始输出（未手动操作时触发自动折叠） */
  hasResponseStarted?: boolean;
  /** 已完成的思考耗时（毫秒） */
  durationMs?: number | null;
  /** 流式思考开始时间戳（毫秒），用于实时跳动计时 */
  startedAt?: number | null;
  /** 多步 ReAct 中前序步骤已累计的思考耗时（毫秒） */
  baseElapsedMs?: number;
  /** 是否为服务商脱敏隐藏的思考块 */
  redacted?: boolean;
  /** 初始默认展开状态（默认流式且未开始正文时展开，历史记录折叠） */
  defaultExpanded?: boolean;
  className?: string;
}

/**
 * 可折叠流式思考面板：
 * - 同一回合内多步 ReAct 工具循环产生的多段推理会自动整合至唯一面板，避免堆叠多条重复折叠条；
 * - 正文尚未输出时流式默认展开，正文开始吐字后自动折叠；
 * - 一旦用户手动点击展开/收起，严格尊重用户选择不再强制覆盖；
 * - 支持历史持久化 ThinkingContentBlock 与 redacted 脱敏思考提示。
 */
export const ThinkingBlock = memo(function ThinkingBlock({
  content = '',
  segments,
  isThinking = false,
  hasResponseStarted = false,
  durationMs = null,
  startedAt = null,
  baseElapsedMs = 0,
  redacted = false,
  defaultExpanded,
  className,
}: ThinkingBlockProps) {
  const initialExpanded =
    defaultExpanded !== undefined
      ? defaultExpanded
      : isThinking && !hasResponseStarted;

  const [expanded, setExpanded] = useState<boolean>(initialExpanded);
  const userToggledRef = useRef(false);
  const prevHasResponseRef = useRef(hasResponseStarted);
  const [liveElapsedMs, setLiveElapsedMs] = useState<number>(() =>
    startedAt ? baseElapsedMs + Math.max(0, Date.now() - startedAt) : baseElapsedMs,
  );

  // 流式思考期间刷新耗时显示（多步 ReAct 自动叠加前序步骤累计耗时）
  useEffect(() => {
    if (!isThinking || !startedAt) {
      return;
    }
    const updateElapsed = () => {
      setLiveElapsedMs(baseElapsedMs + Math.max(0, Date.now() - startedAt));
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 250);
    return () => {
      window.clearInterval(timer);
    };
  }, [baseElapsedMs, isThinking, startedAt]);

  // 正文尚未开始且处于流式思考时自动保持展开；正文开始输出后默认自动折叠（严格尊重用户手动切换）
  useEffect(() => {
    if (userToggledRef.current) {
      prevHasResponseRef.current = hasResponseStarted;
      return;
    }

    if (isThinking && !hasResponseStarted) {
      setExpanded(true);
    } else if (!prevHasResponseRef.current && hasResponseStarted) {
      setExpanded(false);
    }

    prevHasResponseRef.current = hasResponseStarted;
  }, [isThinking, hasResponseStarted]);

  const handleToggle = () => {
    userToggledRef.current = true;
    setExpanded((prev) => !prev);
  };

  // 统一归一化为分段列表，过滤空文本非脱敏段
  const normalizedSegments: ThinkingSegment[] =
    segments && segments.length > 0
      ? segments
          .map((seg) => ({
            content: (seg.content ?? '').trim(),
            redacted: Boolean(seg.redacted),
          }))
          .filter((seg) => Boolean(seg.content) || seg.redacted)
      : content.trim() || redacted
        ? [{ content: content.trim(), redacted }]
        : [];

  if (normalizedSegments.length === 0 && !isThinking) {
    return null;
  }

  const allRedacted =
    normalizedSegments.length > 0 &&
    normalizedSegments.every((seg) => seg.redacted && !seg.content);

  const displayDurationMs =
    durationMs !== null && durationMs !== undefined
      ? durationMs
      : isThinking && startedAt
        ? liveElapsedMs
        : null;

  const titleText = allRedacted
    ? '思考过程已脱敏隐藏'
    : isThinking
      ? '深度思考中…'
      : '思考过程';

  return (
    <div
      className={cn(
        'my-2 overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] transition-colors',
        className,
      )}
    >
      <button
        type="button"
        onClick={handleToggle}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]/55 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]"
      >
        <span className="flex min-w-0 items-center gap-2">
          {allRedacted ? (
            <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
          ) : (
            <Brain
              className={cn(
                'h-4 w-4 shrink-0 text-[var(--accent)]',
                isThinking && 'animate-breathe',
              )}
            />
          )}
          <span
            className={cn(
              'truncate text-xs font-medium text-[var(--text-primary)]',
              isThinking && 'animate-breathe',
            )}
          >
            {titleText}
          </span>
          {normalizedSegments.length > 1 && (
            <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] tabular-nums">
              {normalizedSegments.length} 步
            </span>
          )}
          {displayDurationMs !== null && displayDurationMs > 0 && (
            <span className="shrink-0 rounded-full bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] tabular-nums">
              {formatDurationMs(displayDurationMs)}
            </span>
          )}
        </span>

        <span className="flex shrink-0 items-center gap-1 text-[11px] text-[var(--text-secondary)]">
          <span>{expanded ? '收起' : '展开'}</span>
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-[var(--border-subtle)]/80 px-3.5 py-3">
          {normalizedSegments.length === 0 ? (
            <div className="text-[13px] leading-relaxed text-[var(--text-secondary)]">
              {isThinking ? '正在整理思路…' : ''}
            </div>
          ) : normalizedSegments.length === 1 ? (
            normalizedSegments[0].redacted && !normalizedSegments[0].content ? (
              <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                该轮次的内部推理内容已由上游模型服务商脱敏隐藏，思维链签名已完整保存用于后续多轮推理延续。
              </p>
            ) : (
              <div className="max-h-[340px] overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[var(--text-secondary)]">
                {normalizedSegments[0].content}
              </div>
            )
          ) : (
            <div className="max-h-[380px] space-y-3 overflow-y-auto pr-1">
              {normalizedSegments.map((seg, idx) => (
                <div
                  key={`think-seg-${idx}`}
                  className={cn(
                    idx > 0 && 'border-t border-[var(--border-subtle)]/70 pt-3',
                  )}
                >
                  <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]/85">
                    <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px]">
                      步骤 {idx + 1}
                    </span>
                    {seg.redacted && !seg.content && <span>已脱敏隐藏</span>}
                  </div>
                  {seg.redacted && !seg.content ? (
                    <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                      该步骤内部推理已由上游模型服务商脱敏隐藏，思维链签名已保留。
                    </p>
                  ) : (
                    <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[var(--text-secondary)]">
                      {seg.content}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
