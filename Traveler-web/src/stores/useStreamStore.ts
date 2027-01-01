import { create } from 'zustand';
import type {
  MediaStatus,
  StreamPhase,
  WsConnectionStatus,
  WsPlayerPredictDeltaPayload,
  WsToolEndPayload,
  WsToolStartPayload,
  WsTransientFrame,
} from '@/api/types';

type PlayerPredictDeltaListener = (payload: WsPlayerPredictDeltaPayload) => void;
const playerPredictDeltaListeners = new Set<PlayerPredictDeltaListener>();

/**
 * 订阅帮写师（PlayerPredictor）实时流式吐字增量帧。
 */
export function subscribePlayerPredictDelta(
  listener: PlayerPredictDeltaListener,
): () => void {
  playerPredictDeltaListeners.add(listener);
  return () => {
    playerPredictDeltaListeners.delete(listener);
  };
}

export interface StreamToolItem {
  id: string;
  toolName: string;
  agent: 'main' | 'back';
  status: 'running' | 'done' | 'error';
  arguments?: Record<string, unknown>;
  resultPreview?: string;
  isImageTool?: boolean;
  mediaId?: string | null;
  mediaStatus?: string;
  startedAt: number;
  endedAt?: number;
}

/**
 * 流式内容分段结构：按 ReAct 工具循环步数与模型返回的 content_index 精确分组，
 * 保证流式渲染与落库持久化后的多步思考和正文分段排版一致。
 */
export interface StreamContentSegment {
  key: string;
  stepIndex: number;
  contentIndex: number;
  content: string;
}

export interface CardStreamState {
  cardId: string;
  phase: StreamPhase | null;
  turnId: string | null;
  /** 当前 ReAct 工具循环步数，每经历一次工具执行后进入下一轮输出时递增 */
  stepIndex: number;
  /** 本步是否已触发工具执行，用于下一次流式输出前推进 stepIndex */
  hasToolInCurrentStep: boolean;
  /** 按 (stepIndex, contentIndex) 顺序维护的思考分段列表 */
  thinkingSegments: StreamContentSegment[];
  /** 按 (stepIndex, contentIndex) 顺序维护的正文分段列表 */
  textSegments: StreamContentSegment[];
  /** 合并后的思考全文 */
  thinkingText: string;
  /** 按双换行合并后的正文全文（与 AssistantTurn 落库拼接规则保持一致） */
  responseText: string;
  /** 当前是否正处于深度思考输出阶段（兼容多步 ReAct 中的后续思考） */
  isActivelyThinking: boolean;
  /** 当前思考段的起始时间戳（毫秒） */
  thinkingStartedAt: number | null;
  /** 已完成思考阶段的累计耗时（毫秒） */
  thinkingAccumulatedMs: number;
  /** 截至目前的思考耗时汇总（毫秒） */
  thinkingDurationMs: number | null;
  tools: StreamToolItem[];
  supportsStatePhase: boolean;
  lastTextDeltaAt: number | null;
  isStreaming: boolean;
  updatedAt: number;
}

export interface StreamMediaEntry {
  mediaId: string;
  cardId: string | null;
  turnId: string | null;
  status: MediaStatus;
  promptUsed?: string | null;
  mimeType?: string;
  url?: string;
  error?: string;
  updatedAt: number;
}

export interface StreamStoreState {
  wsStatus: WsConnectionStatus;
  streamsByCard: Record<string, CardStreamState>;
  mediaStatusMap: Record<string, StreamMediaEntry>;

  setWsStatus: (status: WsConnectionStatus) => void;
  setPhase: (
    cardId: string,
    phase: StreamPhase | null,
    turnId?: string | null,
    toolNames?: string[],
    mode?: string,
    supportsStatePhase?: boolean,
  ) => void;
  appendThinkingDelta: (
    cardId: string,
    delta: string,
    turnId?: string | null,
    contentIndex?: number,
  ) => void;
  appendTextDelta: (
    cardId: string,
    delta: string,
    turnId?: string | null,
    contentIndex?: number,
  ) => void;
  handleToolStart: (cardId: string, payload: WsToolStartPayload) => void;
  handleToolEnd: (cardId: string, payload: WsToolEndPayload) => void;
  setMediaStatus: (
    mediaId: string,
    entry: Omit<StreamMediaEntry, 'mediaId' | 'updatedAt'>,
  ) => void;
  completeCardStream: (cardId: string, turnId?: string | null) => void;
  resetCardStream: (cardId: string) => void;
  handleTransientFrame: (frame: WsTransientFrame) => void;
}

interface PendingDeltaItem {
  kind: 'thinking' | 'text';
  contentIndex: number;
  delta: string;
}

interface PendingDeltaBuffer {
  turnId: string | null;
  items: PendingDeltaItem[];
}

export function createEmptyCardStream(cardId: string): CardStreamState {
  return {
    cardId,
    phase: null,
    turnId: null,
    stepIndex: 0,
    hasToolInCurrentStep: false,
    thinkingSegments: [],
    textSegments: [],
    thinkingText: '',
    responseText: '',
    isActivelyThinking: false,
    thinkingStartedAt: null,
    thinkingAccumulatedMs: 0,
    thinkingDurationMs: null,
    tools: [],
    supportsStatePhase: false,
    lastTextDeltaAt: null,
    isStreaming: false,
    updatedAt: Date.now(),
  };
}

/**
 * 判断 phase 事件是否属于后台心跳检查或空闲收尾态，此类事件不得将前台输入框锁入流式态。
 */
function shouldIgnorePhaseEvent(
  phase: StreamPhase | null,
  mode?: string,
): boolean {
  return (
    mode === 'heartbeat' ||
    phase === 'heartbeat_checking' ||
    phase === 'idle'
  );
}

/**
 * 结算当前正在进行中的思考段耗时，便于多步 ReAct 累计真实思考时长。
 */
function settleActiveThinkingTiming(
  isActivelyThinking: boolean,
  thinkingStartedAt: number | null,
  thinkingAccumulatedMs: number,
  thinkingDurationMs: number | null,
  now: number,
): {
  isActivelyThinking: boolean;
  thinkingStartedAt: number | null;
  thinkingAccumulatedMs: number;
  thinkingDurationMs: number | null;
} {
  if (!isActivelyThinking || thinkingStartedAt === null) {
    return {
      isActivelyThinking: false,
      thinkingStartedAt: null,
      thinkingAccumulatedMs,
      thinkingDurationMs,
    };
  }
  const nextAccumulated =
    thinkingAccumulatedMs + Math.max(0, now - thinkingStartedAt);
  return {
    isActivelyThinking: false,
    thinkingStartedAt: null,
    thinkingAccumulatedMs: nextAccumulated,
    thinkingDurationMs: nextAccumulated,
  };
}

function appendSegmentDelta(
  segments: StreamContentSegment[],
  stepIndex: number,
  contentIndex: number,
  delta: string,
): StreamContentSegment[] {
  const key = `${stepIndex}:${contentIndex}`;
  const existingIdx = segments.findIndex((seg) => seg.key === key);
  if (existingIdx >= 0) {
    return segments.map((seg, idx) =>
      idx === existingIdx ? { ...seg, content: seg.content + delta } : seg,
    );
  }
  return [
    ...segments,
    {
      key,
      stepIndex,
      contentIndex,
      content: delta,
    },
  ];
}

function joinThinkingSegments(segments: StreamContentSegment[]): string {
  return segments
    .map((seg) => seg.content)
    .filter((text) => text.length > 0)
    .join('\n\n');
}

function joinTextSegments(segments: StreamContentSegment[]): string {
  return segments
    .map((seg) => seg.content)
    .filter((text) => text.length > 0)
    .join('\n\n');
}

// 模块级高频 Delta 合并缓冲队列（由 requestAnimationFrame 统一合批刷入 Store）
const pendingBuffers = new Map<string, PendingDeltaBuffer>();
let rafHandle: number | null = null;
let fallbackTimerHandle: number | null = null;

function scheduleBufferFlush(): void {
  if (rafHandle !== null || fallbackTimerHandle !== null) {
    return;
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function'
  ) {
    rafHandle = window.requestAnimationFrame(() => {
      rafHandle = null;
      flushAllDeltaBuffers();
    });
  } else {
    fallbackTimerHandle = globalThis.setTimeout(() => {
      fallbackTimerHandle = null;
      flushAllDeltaBuffers();
    }, 16) as unknown as number;
  }
}

function enqueueDeltaItem(
  cardId: string,
  kind: 'thinking' | 'text',
  delta: string,
  turnId: string | null,
  contentIndex: number,
): void {
  const normalizedIdx =
    Number.isFinite(contentIndex) && contentIndex >= 0
      ? Math.floor(contentIndex)
      : 0;

  const existing = pendingBuffers.get(cardId);
  if (existing) {
    if (turnId && existing.turnId && turnId !== existing.turnId) {
      flushSingleCardBuffer(cardId);
      pendingBuffers.set(cardId, {
        turnId,
        items: [{ kind, contentIndex: normalizedIdx, delta }],
      });
    } else {
      if (turnId) {
        existing.turnId = turnId;
      }
      const last = existing.items[existing.items.length - 1];
      if (last && last.kind === kind && last.contentIndex === normalizedIdx) {
        last.delta += delta;
      } else {
        existing.items.push({ kind, contentIndex: normalizedIdx, delta });
      }
    }
  } else {
    pendingBuffers.set(cardId, {
      turnId,
      items: [{ kind, contentIndex: normalizedIdx, delta }],
    });
  }
  scheduleBufferFlush();
}

function applyBufferedDeltaToCard(
  prev: CardStreamState | undefined,
  cardId: string,
  buf: PendingDeltaBuffer,
  now: number,
): CardStreamState {
  const isNewTurn =
    Boolean(buf.turnId && prev?.turnId && buf.turnId !== prev.turnId);
  const base = !prev || isNewTurn ? createEmptyCardStream(cardId) : prev;

  let stepIndex = base.stepIndex;
  let hasToolInCurrentStep = base.hasToolInCurrentStep;
  let thinkingSegments = base.thinkingSegments;
  let textSegments = base.textSegments;
  let isActivelyThinking = base.isActivelyThinking;
  let thinkingStartedAt = base.thinkingStartedAt;
  let thinkingAccumulatedMs = base.thinkingAccumulatedMs;
  let thinkingDurationMs = base.thinkingDurationMs;
  let nextPhase = base.phase;
  let lastTextDeltaAt = base.lastTextDeltaAt;

  // 若刚经历工具阶段并开始新一步流式输出，先推进步数防止新 step 的 content_index=0 与旧段粘连
  if (hasToolInCurrentStep && buf.items.length > 0) {
    stepIndex += 1;
    hasToolInCurrentStep = false;
  }

  for (const item of buf.items) {
    if (!item.delta) {
      continue;
    }
    if (item.kind === 'thinking') {
      thinkingSegments = appendSegmentDelta(
        thinkingSegments,
        stepIndex,
        item.contentIndex,
        item.delta,
      );
      if (!isActivelyThinking) {
        isActivelyThinking = true;
        thinkingStartedAt = now;
      }
      if (
        nextPhase === null ||
        nextPhase === 'director_thinking' ||
        nextPhase === 'narrative_polishing' ||
        nextPhase === 'tool_running'
      ) {
        nextPhase = 'main_streaming';
      }
    } else {
      textSegments = appendSegmentDelta(
        textSegments,
        stepIndex,
        item.contentIndex,
        item.delta,
      );
      const settled = settleActiveThinkingTiming(
        isActivelyThinking,
        thinkingStartedAt,
        thinkingAccumulatedMs,
        thinkingDurationMs,
        now,
      );
      isActivelyThinking = settled.isActivelyThinking;
      thinkingStartedAt = settled.thinkingStartedAt;
      thinkingAccumulatedMs = settled.thinkingAccumulatedMs;
      thinkingDurationMs = settled.thinkingDurationMs;
      nextPhase = 'main_streaming';
      lastTextDeltaAt = now;
    }
  }

  return {
    ...base,
    turnId: buf.turnId ?? base.turnId,
    phase: nextPhase,
    stepIndex,
    hasToolInCurrentStep,
    thinkingSegments,
    textSegments,
    thinkingText: joinThinkingSegments(thinkingSegments),
    responseText: joinTextSegments(textSegments),
    isActivelyThinking,
    thinkingStartedAt,
    thinkingAccumulatedMs,
    thinkingDurationMs,
    lastTextDeltaAt,
    isStreaming: true,
    updatedAt: now,
  };
}

function flushAllDeltaBuffers(): void {
  if (pendingBuffers.size === 0) {
    return;
  }
  const snapshot = Array.from(pendingBuffers.entries());
  pendingBuffers.clear();

  const now = Date.now();
  useStreamStore.setState((state) => {
    const nextStreams = { ...state.streamsByCard };
    for (const [cardId, buf] of snapshot) {
      if (buf.items.length === 0) {
        continue;
      }
      nextStreams[cardId] = applyBufferedDeltaToCard(
        nextStreams[cardId],
        cardId,
        buf,
        now,
      );
    }
    return { streamsByCard: nextStreams };
  });
}

function flushSingleCardBuffer(cardId: string): void {
  const buf = pendingBuffers.get(cardId);
  if (!buf) {
    return;
  }
  pendingBuffers.delete(cardId);
  if (buf.items.length === 0) {
    return;
  }
  const now = Date.now();
  useStreamStore.setState((state) => ({
    streamsByCard: {
      ...state.streamsByCard,
      [cardId]: applyBufferedDeltaToCard(
        state.streamsByCard[cardId],
        cardId,
        buf,
        now,
      ),
    },
  }));
}

function discardSingleCardBuffer(cardId: string): void {
  pendingBuffers.delete(cardId);
}

/**
 * 流式状态管理 Store（按 cardId 严格隔离，内置 rAF 帧合并队列与多步 ReAct 分段累积）。
 */
export const useStreamStore = create<StreamStoreState>((set, get) => ({
  wsStatus: 'disconnected',
  streamsByCard: {},
  mediaStatusMap: {},

  setWsStatus: (wsStatus) => {
    if (get().wsStatus === wsStatus) {
      return;
    }
    set({ wsStatus });
  },

  setPhase: (cardId, phase, turnId = null, toolNames, mode, supportsStatePhase) => {
    // 忽略后台心跳检查与空闲状态事件，防止心跳 SKIP 永久锁死前台输入框
    if (shouldIgnorePhaseEvent(phase, mode)) {
      return;
    }

    flushSingleCardBuffer(cardId);
    const now = Date.now();

    set((state) => {
      const prev = state.streamsByCard[cardId];
      const isMainSettledPhase =
        phase === 'state_settling' || phase === 'main_completed';
      // 仅在已有同轮次活跃流时接受 state_settling / main_completed，防止中途接入或 state_only 场景误建空正文流
      if (isMainSettledPhase) {
        if (!prev?.isStreaming) {
          return state;
        }
        if (turnId && prev.turnId && turnId !== prev.turnId) {
          return state;
        }
      }

      const isNewTurn =
        Boolean(turnId && prev?.turnId && turnId !== prev.turnId) ||
        (phase === 'director_thinking' && !prev?.isStreaming);

      const base = !prev || isNewTurn ? createEmptyCardStream(cardId) : prev;
      let nextTools = base.tools;
      let nextStepIndex = base.stepIndex;
      let nextHasToolInCurrentStep = base.hasToolInCurrentStep;
      let nextTextSegments = base.textSegments;
      let nextResponseText = base.responseText;
      let timing = {
        isActivelyThinking: base.isActivelyThinking,
        thinkingStartedAt: base.thinkingStartedAt,
        thinkingAccumulatedMs: base.thinkingAccumulatedMs,
        thinkingDurationMs: base.thinkingDurationMs,
      };

      // 旁白校对重写阶段：清空第一遍未通过视角审校的草稿正文，衔接紧随其后的润色重写流
      if (phase === 'narrative_polishing') {
        timing = settleActiveThinkingTiming(
          timing.isActivelyThinking,
          timing.thinkingStartedAt,
          timing.thinkingAccumulatedMs,
          timing.thinkingDurationMs,
          now,
        );
        nextTextSegments = [];
        nextResponseText = '';
        nextHasToolInCurrentStep = false;
      } else if (phase === 'tool_running') {
        nextHasToolInCurrentStep = true;
        // 思考完直接发起工具调用时，及时结算本步思考耗时
        timing = settleActiveThinkingTiming(
          timing.isActivelyThinking,
          timing.thinkingStartedAt,
          timing.thinkingAccumulatedMs,
          timing.thinkingDurationMs,
          now,
        );

        if (toolNames && toolNames.length > 0) {
          const existingRunningNames = new Set(
            base.tools
              .filter((item) => item.status === 'running')
              .map((item) => item.toolName),
          );
          const appended: StreamToolItem[] = [];
          for (let i = 0; i < toolNames.length; i += 1) {
            const name = toolNames[i];
            if (!existingRunningNames.has(name)) {
              appended.push({
                id: `phase-tool-${now}-${i}-${name}`,
                toolName: name,
                agent: 'main',
                status: 'running',
                startedAt: now,
              });
            }
          }
          if (appended.length > 0) {
            nextTools = [...base.tools, ...appended];
          }
        }
      } else if (phase === 'main_streaming') {
        if (base.phase === 'tool_running') {
          // 进入下一轮流式输出时，将未收到独立 tool_end 的工具收口为完成态
          nextTools = base.tools.map((item) =>
            item.status === 'running'
              ? { ...item, status: 'done', endedAt: now }
              : item,
          );
        }
        if (nextHasToolInCurrentStep) {
          nextStepIndex += 1;
          nextHasToolInCurrentStep = false;
        }
      } else if (isMainSettledPhase) {
        // 主模型正文已完成（进入状态师结算或无状态收尾）：立即收口思考计时与未结束工具态，完整保留已输出正文
        timing = settleActiveThinkingTiming(
          timing.isActivelyThinking,
          timing.thinkingStartedAt,
          timing.thinkingAccumulatedMs,
          timing.thinkingDurationMs,
          now,
        );
        if (base.tools.some((item) => item.status === 'running')) {
          nextTools = base.tools.map((item) =>
            item.status === 'running'
              ? { ...item, status: 'done', endedAt: now }
              : item,
          );
        }
      }

      return {
        streamsByCard: {
          ...state.streamsByCard,
          [cardId]: {
            ...base,
            phase,
            turnId: turnId ?? base.turnId,
            stepIndex: nextStepIndex,
            hasToolInCurrentStep: nextHasToolInCurrentStep,
            textSegments: nextTextSegments,
            responseText: nextResponseText,
            isActivelyThinking: timing.isActivelyThinking,
            thinkingStartedAt: timing.thinkingStartedAt,
            thinkingAccumulatedMs: timing.thinkingAccumulatedMs,
            thinkingDurationMs: timing.thinkingDurationMs,
            tools: nextTools,
            supportsStatePhase: Boolean(
              supportsStatePhase || base.supportsStatePhase,
            ),
            isStreaming: phase !== null,
            updatedAt: now,
          },
        },
      };
    });
  },

  appendThinkingDelta: (cardId, delta, turnId = null, contentIndex = 0) => {
    if (!delta) {
      return;
    }
    enqueueDeltaItem(cardId, 'thinking', delta, turnId, contentIndex);
  },

  appendTextDelta: (cardId, delta, turnId = null, contentIndex = 0) => {
    if (!delta) {
      return;
    }
    enqueueDeltaItem(cardId, 'text', delta, turnId, contentIndex);
  },

  handleToolStart: (cardId, payload) => {
    flushSingleCardBuffer(cardId);
    const now = Date.now();
    const callId =
      payload.tool_call_id || `tool-${now}-${payload.tool_name}`;

    set((state) => {
      const prev = state.streamsByCard[cardId];
      const isNewTurn = Boolean(
        payload.turn_id && prev?.turnId && payload.turn_id !== prev.turnId,
      );
      const base = !prev || isNewTurn ? createEmptyCardStream(cardId) : prev;

      const timing = settleActiveThinkingTiming(
        base.isActivelyThinking,
        base.thinkingStartedAt,
        base.thinkingAccumulatedMs,
        base.thinkingDurationMs,
        now,
      );

      const idx = base.tools.findIndex(
        (t) =>
          t.id === callId ||
          (t.status === 'running' &&
            t.id.startsWith('phase-tool-') &&
            t.toolName === payload.tool_name),
      );

      const nextTool: StreamToolItem = {
        id: callId,
        toolName: payload.tool_name,
        agent: payload.agent ?? 'main',
        status: 'running',
        arguments: payload.arguments,
        startedAt: now,
      };

      const nextTools =
        idx >= 0
          ? base.tools.map((item, i) => (i === idx ? nextTool : item))
          : [...base.tools, nextTool];

      return {
        streamsByCard: {
          ...state.streamsByCard,
          [cardId]: {
            ...base,
            phase: 'tool_running',
            turnId: payload.turn_id ?? base.turnId,
            hasToolInCurrentStep: true,
            isActivelyThinking: timing.isActivelyThinking,
            thinkingStartedAt: timing.thinkingStartedAt,
            thinkingAccumulatedMs: timing.thinkingAccumulatedMs,
            thinkingDurationMs: timing.thinkingDurationMs,
            tools: nextTools,
            isStreaming: true,
            updatedAt: now,
          },
        },
      };
    });
  },

  handleToolEnd: (cardId, payload) => {
    flushSingleCardBuffer(cardId);
    const now = Date.now();

    set((state) => {
      const prev = state.streamsByCard[cardId] ?? createEmptyCardStream(cardId);
      const matchIndex = prev.tools.findIndex((item) => {
        if (payload.tool_call_id && item.id === payload.tool_call_id) {
          return true;
        }
        return item.status === 'running' && item.toolName === payload.tool_name;
      });

      const resolvedStatus: 'done' | 'error' = payload.is_error
        ? 'error'
        : 'done';

      let nextTools: StreamToolItem[];
      if (matchIndex >= 0) {
        nextTools = prev.tools.map((item, idx) =>
          idx === matchIndex
            ? {
                ...item,
                status: resolvedStatus,
                arguments: payload.arguments ?? item.arguments,
                resultPreview: payload.result_preview ?? item.resultPreview,
                isImageTool: payload.is_image_tool ?? item.isImageTool,
                mediaId: payload.media_id ?? item.mediaId,
                mediaStatus: payload.media_status ?? item.mediaStatus,
                endedAt: now,
              }
            : item,
        );
      } else {
        nextTools = [
          ...prev.tools,
          {
            id: payload.tool_call_id || `tool-end-${now}-${payload.tool_name}`,
            toolName: payload.tool_name,
            agent: payload.agent ?? 'main',
            status: resolvedStatus,
            arguments: payload.arguments,
            resultPreview: payload.result_preview,
            isImageTool: payload.is_image_tool,
            mediaId: payload.media_id,
            mediaStatus: payload.media_status ?? undefined,
            startedAt: now,
            endedAt: now,
          },
        ];
      }

      return {
        streamsByCard: {
          ...state.streamsByCard,
          [cardId]: {
            ...prev,
            turnId: payload.turn_id ?? prev.turnId,
            hasToolInCurrentStep: true,
            tools: nextTools,
            updatedAt: now,
          },
        },
      };
    });
  },

  setMediaStatus: (mediaId, entry) => {
    if (!mediaId) {
      return;
    }
    set((state) => {
      const prev = state.mediaStatusMap[mediaId];
      // 严禁迟到或重放的 media_pending 覆写已进入终态（ready / failed）的媒体记录
      if (
        entry.status === 'pending' &&
        prev &&
        (prev.status === 'ready' || prev.status === 'failed')
      ) {
        return state;
      }
      return {
        mediaStatusMap: {
          ...state.mediaStatusMap,
          [mediaId]: {
            mediaId,
            cardId: entry.cardId ?? prev?.cardId ?? null,
            turnId: entry.turnId ?? prev?.turnId ?? null,
            status: entry.status,
            promptUsed: entry.promptUsed ?? prev?.promptUsed,
            mimeType: entry.mimeType ?? prev?.mimeType,
            url: entry.url ?? prev?.url,
            error: entry.error,
            updatedAt: Date.now(),
          },
        },
      };
    });
  },

  completeCardStream: (cardId, turnId = null) => {
    discardSingleCardBuffer(cardId);
    set((state) => {
      const current = state.streamsByCard[cardId];
      if (!current) {
        return state;
      }
      // 若正在运行更新的一轮，则忽略过期的旧 turn_completed
      if (turnId && current.turnId && current.turnId !== turnId && current.isStreaming) {
        return state;
      }
      const nextStreams = { ...state.streamsByCard };
      delete nextStreams[cardId];
      return { streamsByCard: nextStreams };
    });
  },

  resetCardStream: (cardId) => {
    discardSingleCardBuffer(cardId);
    set((state) => {
      if (!(cardId in state.streamsByCard)) {
        return state;
      }
      const nextStreams = { ...state.streamsByCard };
      delete nextStreams[cardId];
      return { streamsByCard: nextStreams };
    });
  },

  handleTransientFrame: (frame) => {
    const cardId = frame.card_id;
    if (!cardId) {
      return;
    }
    const actions = get();
    switch (frame.event_type) {
      case 'phase':
        actions.setPhase(
          cardId,
          frame.payload.phase,
          frame.payload.turn_id ?? null,
          frame.payload.tools,
          frame.payload.mode,
          frame.payload.supports_state_phase,
        );
        break;
      case 'thinking_delta':
        actions.appendThinkingDelta(
          cardId,
          frame.payload.delta,
          frame.payload.turn_id ?? null,
          frame.payload.content_index,
        );
        break;
      case 'text_delta':
        actions.appendTextDelta(
          cardId,
          frame.payload.delta,
          frame.payload.turn_id ?? null,
          frame.payload.content_index,
        );
        break;
      case 'tool_start':
        actions.handleToolStart(cardId, frame.payload);
        break;
      case 'tool_end':
        actions.handleToolEnd(cardId, frame.payload);
        break;
      case 'player_predict_delta':
        for (const listener of playerPredictDeltaListeners) {
          try {
            listener(frame.payload);
          } catch {
            // 隔离订阅者异常
          }
        }
        break;
      default:
        break;
    }
  },
}));
