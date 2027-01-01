/**
 * 主对话实时流式状态 Store（useStreamStore）。
 * 100% 对齐 Traveler-web/src/stores/useStreamStore.ts，按 cardId 严格隔离，
 * 并采用 32ms 节流合并队列抑制移动端高频 text_delta / thinking_delta 引发的重渲染抖动。
 */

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

/** 高频增量文本合并刷盘节流窗口（毫秒） */
export const STREAM_DELTA_THROTTLE_MS = 32;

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
  stepIndex: number;
  hasToolInCurrentStep: boolean;
  thinkingSegments: StreamContentSegment[];
  textSegments: StreamContentSegment[];
  /** 合并后的思考全文 */
  thinkingText: string;
  /** 按双换行合并后的正文全文 */
  responseText: string;
  /** responseText 的同步别名，便于移动端流式视图直接读取 */
  streamText: string;
  isActivelyThinking: boolean;
  thinkingStartedAt: number | null;
  thinkingAccumulatedMs: number;
  thinkingDurationMs: number | null;
  tools: StreamToolItem[];
  /** tools 的同步别名 */
  activeTools: StreamToolItem[];
  /** 当前后端是否显式声明支持 state_settling / main_completed 阶段广播 */
  supportsStatePhase: boolean;
  /** 最近一次收到正文 text_delta 刷盘的毫秒时间戳（用于兼容旧版后端判断正文结束） */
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
  resetAllStreams: () => void;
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
  const emptyTools: StreamToolItem[] = [];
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
    streamText: '',
    isActivelyThinking: false,
    thinkingStartedAt: null,
    thinkingAccumulatedMs: 0,
    thinkingDurationMs: null,
    tools: emptyTools,
    activeTools: emptyTools,
    supportsStatePhase: false,
    lastTextDeltaAt: null,
    isStreaming: false,
    updatedAt: Date.now(),
  };
}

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

function joinSegments(segments: StreamContentSegment[]): string {
  return segments
    .map((seg) => seg.content)
    .filter((text) => text.length > 0)
    .join('\n\n');
}

// 32ms 节流合并缓冲队列
const pendingBuffers = new Map<string, PendingDeltaBuffer>();
let throttleTimerHandle: ReturnType<typeof setTimeout> | null = null;

// 记录本机刚刚通过 POST /turns 或 POST /turns/regenerate 权威写入缓存的轮次（5s 内有效），
// 用于让随后到达的 turn_completed 同步帧免于触发冗余 50 轮全量拉取，同时绝不误吞跨端 main_only 重生成。
const LOCAL_SETTLED_TURN_TTL_MS = 5_000;
const locallySettledTurns = new Map<string, { turnId: string; at: number }>();

export function markTurnSettledLocally(cardId: string, turnId: string): void {
  if (!cardId || !turnId) {
    return;
  }
  locallySettledTurns.set(cardId, { turnId, at: Date.now() });
}

export function isTurnSettledLocally(
  cardId: string,
  turnId: string | null | undefined,
): boolean {
  if (!cardId || !turnId) {
    return false;
  }
  const entry = locallySettledTurns.get(cardId);
  if (!entry) {
    return false;
  }
  if (Date.now() - entry.at > LOCAL_SETTLED_TURN_TTL_MS) {
    locallySettledTurns.delete(cardId);
    return false;
  }
  return entry.turnId === turnId;
}

export function clearLocallySettledTurns(): void {
  locallySettledTurns.clear();
}

function scheduleBufferFlush(): void {
  if (throttleTimerHandle !== null) {
    return;
  }
  throttleTimerHandle = setTimeout(() => {
    throttleTimerHandle = null;
    flushAllStreamDeltaBuffers();
  }, STREAM_DELTA_THROTTLE_MS);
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
  const isNewTurn = Boolean(
    buf.turnId && prev?.turnId && buf.turnId !== prev.turnId,
  );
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

  const thinkingText = joinSegments(thinkingSegments);
  const responseText = joinSegments(textSegments);

  return {
    ...base,
    turnId: buf.turnId ?? base.turnId,
    phase: nextPhase,
    stepIndex,
    hasToolInCurrentStep,
    thinkingSegments,
    textSegments,
    thinkingText,
    responseText,
    streamText: responseText,
    isActivelyThinking,
    thinkingStartedAt,
    thinkingAccumulatedMs,
    thinkingDurationMs,
    lastTextDeltaAt,
    isStreaming: true,
    updatedAt: now,
  };
}

/**
 * 立即将所有待刷盘的 32ms 节流增量合批写入 Store（亦供单元测试使用）。
 */
export function flushAllStreamDeltaBuffers(): void {
  if (throttleTimerHandle !== null) {
    clearTimeout(throttleTimerHandle);
    throttleTimerHandle = null;
  }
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
            streamText: nextResponseText,
            isActivelyThinking: timing.isActivelyThinking,
            thinkingStartedAt: timing.thinkingStartedAt,
            thinkingAccumulatedMs: timing.thinkingAccumulatedMs,
            thinkingDurationMs: timing.thinkingDurationMs,
            tools: nextTools,
            activeTools: nextTools,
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
    const callId = payload.tool_call_id || `tool-${now}-${payload.tool_name}`;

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
            activeTools: nextTools,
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
            activeTools: nextTools,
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
      // 严禁旧或乱序的 media_pending 覆写已进入 ready / failed 终态的媒体记录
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
      if (
        turnId &&
        current.turnId &&
        current.turnId !== turnId &&
        current.isStreaming
      ) {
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

  resetAllStreams: () => {
    pendingBuffers.clear();
    if (throttleTimerHandle !== null) {
      clearTimeout(throttleTimerHandle);
      throttleTimerHandle = null;
    }
    set({ streamsByCard: {}, mediaStatusMap: {} });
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
