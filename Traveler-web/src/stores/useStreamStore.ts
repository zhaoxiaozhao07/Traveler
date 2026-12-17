import { create } from 'zustand';
import type {
  MediaStatus,
  StreamPhase,
  WsConnectionStatus,
  WsToolEndPayload,
  WsToolStartPayload,
  WsTransientFrame,
} from '@/api/types';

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

export interface CardStreamState {
  cardId: string;
  phase: StreamPhase | null;
  turnId: string | null;
  thinkingText: string;
  responseText: string;
  thinkingStartedAt: number | null;
  thinkingDurationMs: number | null;
  tools: StreamToolItem[];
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
  ) => void;
  appendThinkingDelta: (
    cardId: string,
    delta: string,
    turnId?: string | null,
  ) => void;
  appendTextDelta: (
    cardId: string,
    delta: string,
    turnId?: string | null,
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

interface PendingDeltaBuffer {
  turnId: string | null;
  thinking: string;
  text: string;
}

function createEmptyCardStream(cardId: string): CardStreamState {
  return {
    cardId,
    phase: null,
    turnId: null,
    thinkingText: '',
    responseText: '',
    thinkingStartedAt: null,
    thinkingDurationMs: null,
    tools: [],
    isStreaming: false,
    updatedAt: Date.now(),
  };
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

function applyBufferedDeltaToCard(
  prev: CardStreamState | undefined,
  cardId: string,
  buf: PendingDeltaBuffer,
  now: number,
): CardStreamState {
  const isNewTurn =
    Boolean(buf.turnId && prev?.turnId && buf.turnId !== prev.turnId);
  const base = !prev || isNewTurn ? createEmptyCardStream(cardId) : prev;

  let thinkingStartedAt = base.thinkingStartedAt;
  let thinkingDurationMs = base.thinkingDurationMs;
  let nextPhase = base.phase;

  if (buf.thinking) {
    if (thinkingStartedAt === null) {
      thinkingStartedAt = now;
    }
    if (nextPhase === null || nextPhase === 'director_thinking') {
      nextPhase = 'main_streaming';
    }
  }

  if (buf.text) {
    if (thinkingStartedAt !== null && thinkingDurationMs === null) {
      thinkingDurationMs = Math.max(0, now - thinkingStartedAt);
    }
    nextPhase = 'main_streaming';
  }

  return {
    ...base,
    turnId: buf.turnId ?? base.turnId,
    phase: nextPhase,
    thinkingText: buf.thinking
      ? base.thinkingText + buf.thinking
      : base.thinkingText,
    responseText: buf.text ? base.responseText + buf.text : base.responseText,
    thinkingStartedAt,
    thinkingDurationMs,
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
      if (!buf.thinking && !buf.text) {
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
  if (!buf.thinking && !buf.text) {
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
 * 流式状态管理 Store（按 cardId 严格隔离，内置 rAF 帧合并队列防高频卡顿）。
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

  setPhase: (cardId, phase, turnId = null, toolNames) => {
    flushSingleCardBuffer(cardId);
    const now = Date.now();

    set((state) => {
      const prev = state.streamsByCard[cardId];
      const isNewTurn =
        Boolean(turnId && prev?.turnId && turnId !== prev.turnId) ||
        (phase === 'director_thinking' && !prev?.isStreaming);

      const base = !prev || isNewTurn ? createEmptyCardStream(cardId) : prev;
      let nextTools = base.tools;

      // 兼容后端 phase='tool_running' 附带 tools 名称列表的场景
      if (phase === 'tool_running' && toolNames && toolNames.length > 0) {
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
      } else if (phase === 'main_streaming' && base.phase === 'tool_running') {
        // 进入下一轮流式正文输出时，将未收到独立 tool_end 的工具收口为完成态
        nextTools = base.tools.map((item) =>
          item.status === 'running'
            ? { ...item, status: 'done', endedAt: now }
            : item,
        );
      }

      return {
        streamsByCard: {
          ...state.streamsByCard,
          [cardId]: {
            ...base,
            phase,
            turnId: turnId ?? base.turnId,
            tools: nextTools,
            isStreaming: phase !== null,
            updatedAt: now,
          },
        },
      };
    });
  },

  appendThinkingDelta: (cardId, delta, turnId = null) => {
    if (!delta) {
      return;
    }
    const existing = pendingBuffers.get(cardId);
    if (existing) {
      if (turnId && existing.turnId && turnId !== existing.turnId) {
        flushSingleCardBuffer(cardId);
        pendingBuffers.set(cardId, { turnId, thinking: delta, text: '' });
      } else {
        existing.thinking += delta;
        if (turnId) {
          existing.turnId = turnId;
        }
      }
    } else {
      pendingBuffers.set(cardId, { turnId, thinking: delta, text: '' });
    }
    scheduleBufferFlush();
  },

  appendTextDelta: (cardId, delta, turnId = null) => {
    if (!delta) {
      return;
    }
    const existing = pendingBuffers.get(cardId);
    if (existing) {
      if (turnId && existing.turnId && turnId !== existing.turnId) {
        flushSingleCardBuffer(cardId);
        pendingBuffers.set(cardId, { turnId, thinking: '', text: delta });
      } else {
        existing.text += delta;
        if (turnId) {
          existing.turnId = turnId;
        }
      }
    } else {
      pendingBuffers.set(cardId, { turnId, thinking: '', text: delta });
    }
    scheduleBufferFlush();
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
        );
        break;
      case 'thinking_delta':
        actions.appendThinkingDelta(
          cardId,
          frame.payload.delta,
          frame.payload.turn_id ?? null,
        );
        break;
      case 'text_delta':
        actions.appendTextDelta(
          cardId,
          frame.payload.delta,
          frame.payload.turn_id ?? null,
        );
        break;
      case 'tool_start':
        actions.handleToolStart(cardId, frame.payload);
        break;
      case 'tool_end':
        actions.handleToolEnd(cardId, frame.payload);
        break;
      default:
        break;
    }
  },
}));
