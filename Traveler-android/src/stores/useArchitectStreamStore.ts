/**
 * 角色卡构建师（Architect）流式对话与草稿变更状态 Store。
 * 100% 对齐 Traveler-web/src/stores/useArchitectStreamStore.ts，采用 32ms 节流合并增量输出。
 */

import { create } from 'zustand';
import type {
  UsageDetail,
  WsArchitectDeltaPayload,
  WsArchitectDonePayload,
  WsArchitectDraftUpdatedPayload,
  WsArchitectToolPayload,
} from '@/api/types';

export const ARCHITECT_DELTA_THROTTLE_MS = 32;

export interface ArchitectStreamToolItem {
  toolCallId: string;
  toolName: string;
  label: string;
  targetPath?: string | null;
  status: 'running' | 'done' | 'error';
  summary?: string | null;
  startedAt: number;
  endedAt?: number;
}

export interface ArchitectStreamState {
  sessionId: string | null;
  messageId: string | null;
  isStreaming: boolean;
  pendingUserMessage: string | null;
  thinkingText: string;
  /** thinkingText 的同步别名 */
  thinking: string;
  responseText: string;
  /** responseText 的同步别名 */
  text: string;
  isActivelyThinking: boolean;
  thinkingStartedAt: number | null;
  thinkingAccumulatedMs: number;
  thinkingDurationMs: number | null;
  toolEvents: ArchitectStreamToolItem[];
  lastStatus: 'idle' | 'completed' | 'aborted' | 'error';
  lastError: string | null;
  lastUsage: UsageDetail | null;
  lastChangedPaths: string[];
  lastDraftUpdateAt: number | null;
  draftUpdateTick: number;
  updatedAt: number;

  beginLocalStream: (sessionId: string, pendingUserMessage?: string | null) => void;
  handleDelta: (payload: WsArchitectDeltaPayload) => void;
  handleTool: (payload: WsArchitectToolPayload) => void;
  handleDraftUpdated: (payload: WsArchitectDraftUpdatedPayload) => void;
  handleDone: (payload: WsArchitectDonePayload) => void;
  clearPendingUserMessage: () => void;
  clearError: () => void;
  resetStream: () => void;
}

interface PendingArchitectDelta {
  sessionId: string;
  messageId: string;
  thinking: string;
  text: string;
}

let pendingDelta: PendingArchitectDelta | null = null;
let throttleTimer: ReturnType<typeof setTimeout> | null = null;

function cancelScheduledFlush(): void {
  if (throttleTimer !== null) {
    clearTimeout(throttleTimer);
    throttleTimer = null;
  }
}

export function flushArchitectDeltaBuffer(): void {
  cancelScheduledFlush();
  const buf = pendingDelta;
  pendingDelta = null;
  if (!buf || (!buf.thinking && !buf.text)) {
    return;
  }

  const now = Date.now();
  useArchitectStreamStore.setState((state) => {
    const isNewMessage = Boolean(
      buf.messageId && state.messageId && buf.messageId !== state.messageId,
    );
    const isNewSession = Boolean(
      buf.sessionId && state.sessionId && buf.sessionId !== state.sessionId,
    );
    const shouldResetContent = isNewMessage || isNewSession;

    let thinkingText = shouldResetContent ? '' : state.thinkingText;
    let responseText = shouldResetContent ? '' : state.responseText;
    let isActivelyThinking = shouldResetContent ? false : state.isActivelyThinking;
    let thinkingStartedAt = shouldResetContent ? null : state.thinkingStartedAt;
    let thinkingAccumulatedMs = shouldResetContent ? 0 : state.thinkingAccumulatedMs;
    let thinkingDurationMs = shouldResetContent ? null : state.thinkingDurationMs;
    const toolEvents = shouldResetContent ? [] : state.toolEvents;

    if (buf.thinking) {
      thinkingText += buf.thinking;
      if (!isActivelyThinking) {
        isActivelyThinking = true;
        thinkingStartedAt = now;
      }
    }

    if (buf.text) {
      responseText += buf.text;
      if (isActivelyThinking && thinkingStartedAt !== null) {
        thinkingAccumulatedMs += Math.max(0, now - thinkingStartedAt);
        thinkingDurationMs = thinkingAccumulatedMs;
        isActivelyThinking = false;
        thinkingStartedAt = null;
      }
    }

    return {
      sessionId: buf.sessionId || state.sessionId,
      messageId: buf.messageId || state.messageId,
      isStreaming: true,
      thinkingText,
      thinking: thinkingText,
      responseText,
      text: responseText,
      isActivelyThinking,
      thinkingStartedAt,
      thinkingAccumulatedMs,
      thinkingDurationMs,
      toolEvents,
      lastStatus: 'idle',
      lastError: null,
      updatedAt: now,
    };
  });
}

function scheduleArchitectDeltaFlush(): void {
  if (throttleTimer !== null) {
    return;
  }
  throttleTimer = setTimeout(() => {
    throttleTimer = null;
    flushArchitectDeltaBuffer();
  }, ARCHITECT_DELTA_THROTTLE_MS);
}

export const useArchitectStreamStore = create<ArchitectStreamState>((set) => ({
  sessionId: null,
  messageId: null,
  isStreaming: false,
  pendingUserMessage: null,
  thinkingText: '',
  thinking: '',
  responseText: '',
  text: '',
  isActivelyThinking: false,
  thinkingStartedAt: null,
  thinkingAccumulatedMs: 0,
  thinkingDurationMs: null,
  toolEvents: [],
  lastStatus: 'idle',
  lastError: null,
  lastUsage: null,
  lastChangedPaths: [],
  lastDraftUpdateAt: null,
  draftUpdateTick: 0,
  updatedAt: 0,

  beginLocalStream: (sessionId, pendingUserMessage = null) => {
    cancelScheduledFlush();
    pendingDelta = null;
    set({
      sessionId,
      messageId: null,
      isStreaming: true,
      pendingUserMessage,
      thinkingText: '',
      thinking: '',
      responseText: '',
      text: '',
      isActivelyThinking: false,
      thinkingStartedAt: null,
      thinkingAccumulatedMs: 0,
      thinkingDurationMs: null,
      toolEvents: [],
      lastStatus: 'idle',
      lastError: null,
      lastUsage: null,
      updatedAt: Date.now(),
    });
  },

  handleDelta: (payload) => {
    if (!payload.delta) {
      return;
    }
    if (
      pendingDelta &&
      (pendingDelta.sessionId !== payload.session_id ||
        pendingDelta.messageId !== payload.message_id)
    ) {
      flushArchitectDeltaBuffer();
    }
    if (!pendingDelta) {
      pendingDelta = {
        sessionId: payload.session_id,
        messageId: payload.message_id,
        thinking: '',
        text: '',
      };
    }
    if (payload.kind === 'thinking') {
      pendingDelta.thinking += payload.delta;
    } else {
      pendingDelta.text += payload.delta;
    }
    scheduleArchitectDeltaFlush();
  },

  handleTool: (payload) => {
    flushArchitectDeltaBuffer();
    const now = Date.now();
    const callId =
      payload.tool_call_id || `arch-tool-${now}-${payload.tool_name}`;

    set((state) => {
      const isNewMessage = Boolean(
        payload.message_id &&
          state.messageId &&
          payload.message_id !== state.messageId,
      );
      const baseTools = isNewMessage ? [] : state.toolEvents;

      let isActivelyThinking = isNewMessage ? false : state.isActivelyThinking;
      let thinkingStartedAt = isNewMessage ? null : state.thinkingStartedAt;
      let thinkingAccumulatedMs = isNewMessage ? 0 : state.thinkingAccumulatedMs;
      let thinkingDurationMs = isNewMessage ? null : state.thinkingDurationMs;
      if (isActivelyThinking && thinkingStartedAt !== null) {
        thinkingAccumulatedMs += Math.max(0, now - thinkingStartedAt);
        thinkingDurationMs = thinkingAccumulatedMs;
        isActivelyThinking = false;
        thinkingStartedAt = null;
      }

      const existingIdx = baseTools.findIndex(
        (item) =>
          item.toolCallId === callId ||
          (payload.phase === 'end' &&
            item.status === 'running' &&
            item.toolName === payload.tool_name),
      );

      let nextTools: ArchitectStreamToolItem[];
      if (payload.phase === 'start') {
        const entry: ArchitectStreamToolItem = {
          toolCallId: callId,
          toolName: payload.tool_name,
          label: payload.label || payload.tool_name,
          targetPath: payload.target_path ?? null,
          status: 'running',
          summary: payload.summary ?? null,
          startedAt: now,
        };
        nextTools =
          existingIdx >= 0
            ? baseTools.map((item, idx) => (idx === existingIdx ? entry : item))
            : [...baseTools, entry];
      } else {
        const resolvedStatus: 'done' | 'error' = payload.is_error ? 'error' : 'done';
        if (existingIdx >= 0) {
          nextTools = baseTools.map((item, idx) =>
            idx === existingIdx
              ? {
                  ...item,
                  label: payload.label || item.label,
                  targetPath: payload.target_path ?? item.targetPath,
                  status: resolvedStatus,
                  summary: payload.summary ?? item.summary,
                  endedAt: now,
                }
              : item,
          );
        } else {
          nextTools = [
            ...baseTools,
            {
              toolCallId: callId,
              toolName: payload.tool_name,
              label: payload.label || payload.tool_name,
              targetPath: payload.target_path ?? null,
              status: resolvedStatus,
              summary: payload.summary ?? null,
              startedAt: now,
              endedAt: now,
            },
          ];
        }
      }

      const nextThinking = isNewMessage ? '' : state.thinkingText;
      const nextText = isNewMessage ? '' : state.responseText;

      return {
        sessionId: payload.session_id || state.sessionId,
        messageId: payload.message_id || state.messageId,
        isStreaming: true,
        thinkingText: nextThinking,
        thinking: nextThinking,
        responseText: nextText,
        text: nextText,
        isActivelyThinking,
        thinkingStartedAt,
        thinkingAccumulatedMs,
        thinkingDurationMs,
        toolEvents: nextTools,
        updatedAt: now,
      };
    });
  },

  handleDraftUpdated: (payload) => {
    const now = Date.now();
    const paths = [
      ...(Array.isArray(payload.changed_paths) ? payload.changed_paths : []),
      ...(Array.isArray(payload.deleted_paths) ? payload.deleted_paths : []),
    ];
    set((state) => ({
      sessionId: payload.session_id || state.sessionId,
      lastChangedPaths: paths,
      lastDraftUpdateAt: now,
      draftUpdateTick: state.draftUpdateTick + 1,
      updatedAt: now,
    }));
  },

  handleDone: (payload) => {
    flushArchitectDeltaBuffer();
    const now = Date.now();
    set((state) => {
      let thinkingAccumulatedMs = state.thinkingAccumulatedMs;
      let thinkingDurationMs = state.thinkingDurationMs;
      if (state.isActivelyThinking && state.thinkingStartedAt !== null) {
        thinkingAccumulatedMs += Math.max(0, now - state.thinkingStartedAt);
        thinkingDurationMs = thinkingAccumulatedMs;
      }

      const settledTools = state.toolEvents.map((tool) =>
        tool.status === 'running'
          ? {
              ...tool,
              status:
                payload.status === 'error'
                  ? ('error' as const)
                  : ('done' as const),
              endedAt: now,
            }
          : tool,
      );

      return {
        sessionId: payload.session_id || state.sessionId,
        messageId: payload.message_id || state.messageId,
        isStreaming: false,
        pendingUserMessage: null,
        isActivelyThinking: false,
        thinkingStartedAt: null,
        thinkingAccumulatedMs,
        thinkingDurationMs,
        toolEvents: settledTools,
        lastStatus: payload.status,
        lastError: payload.error ?? null,
        lastUsage: payload.usage ?? null,
        updatedAt: now,
      };
    });
  },

  clearPendingUserMessage: () => {
    set((state) =>
      state.pendingUserMessage === null ? state : { pendingUserMessage: null },
    );
  },

  clearError: () => {
    set({ lastError: null });
  },

  resetStream: () => {
    cancelScheduledFlush();
    pendingDelta = null;
    set({
      sessionId: null,
      messageId: null,
      isStreaming: false,
      pendingUserMessage: null,
      thinkingText: '',
      thinking: '',
      responseText: '',
      text: '',
      isActivelyThinking: false,
      thinkingStartedAt: null,
      thinkingAccumulatedMs: 0,
      thinkingDurationMs: null,
      toolEvents: [],
      lastStatus: 'idle',
      lastError: null,
      lastUsage: null,
      lastChangedPaths: [],
      lastDraftUpdateAt: null,
      updatedAt: Date.now(),
    });
  },
}));
