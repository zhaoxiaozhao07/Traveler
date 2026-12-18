import { verifyAuthToken } from '@/api/client';
import type {
  WsClientMessage,
  WsConnectionStatus,
  WsServerFrame,
} from '@/api/types';
import { useAuthStore } from '@/stores/useAuthStore';

// 指数退避阶梯（毫秒）：1s -> 2s -> 4s -> 8s -> 最大 15s
const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;
// 心跳保活发送间隔（毫秒）
const HEARTBEAT_INTERVAL_MS = 25_000;
// 心跳超时阈值（毫秒）：超过两个心跳周期未收到 pong 则主动断开重连
const HEARTBEAT_TIMEOUT_MS = 60_000;

type StatusListener = (status: WsConnectionStatus) => void;
type EventListener = (frame: WsServerFrame) => void;
type OpenListener = (info: { isReconnect: boolean }) => void;

/**
 * 单例 WebSocket 管理器。
 * 负责自动推导同源 ws:// / wss:// 地址、Token 透传、心跳保活、在线活跃卡片上报、
 * 指数退避重连及连接状态/事件订阅分发。
 */
class TravelerWebSocketManager {
  private socket: WebSocket | null = null;
  private status: WsConnectionStatus = 'disconnected';
  private shouldStayConnected = false;
  private hasConnectedOnce = false;
  private reconnectAttempt = 0;
  private consecutiveAbnormalCloses = 0;
  private authProbeInFlight = false;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private lastPongAt = 0;
  private activeCardId = '';

  private readonly statusListeners = new Set<StatusListener>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly openListeners = new Set<OpenListener>();

  public getStatus(): WsConnectionStatus {
    return this.status;
  }

  public subscribeStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public subscribeEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  public subscribeOpen(listener: OpenListener): () => void {
    this.openListeners.add(listener);
    return () => {
      this.openListeners.delete(listener);
    };
  }

  /**
   * 启动并维持 WebSocket 连接。
   */
  public connect(): void {
    this.shouldStayConnected = true;
    if (
      this.socket &&
      (this.socket.readyState === WebSocket.OPEN ||
        this.socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.clearReconnectTimer();
    this.openSocket();
  }

  /**
   * 主动断开连接并停止自动重连。
   */
  public disconnect(): void {
    this.shouldStayConnected = false;
    this.consecutiveAbnormalCloses = 0;
    this.clearReconnectTimer();
    this.stopHeartbeat();

    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (
          ws.readyState === WebSocket.OPEN ||
          ws.readyState === WebSocket.CONNECTING
        ) {
          ws.close(1000, 'Client disconnect');
        }
      } catch {
        // 忽略关闭异常
      }
    }
    this.setStatus('disconnected');
  }

  /**
   * 立即重置退避计时并重建 WebSocket 连接（用于点击状态胶囊重连或更新 Token 后）。
   */
  public reconnectNow(): void {
    this.reconnectAttempt = 0;
    this.consecutiveAbnormalCloses = 0;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close(1000, 'Client reconnect');
      } catch {
        // 忽略关闭异常
      }
    }
    this.shouldStayConnected = true;
    this.openSocket();
  }

  /**
   * 上报当前正在查看的角色卡 ID，供后端空闲调度参考。
   */
  public sendPresence(cardId: string | null): void {
    this.activeCardId = cardId ?? '';
    this.sendRaw({ type: 'presence', card_id: this.activeCardId });
  }

  private buildWsUrl(): string {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const base = `${protocol}//${window.location.host}/ws`;
    const token = useAuthStore.getState().token;
    if (token) {
      return `${base}?token=${encodeURIComponent(token)}`;
    }
    return base;
  }

  private openSocket(): void {
    const isReconnect = this.hasConnectedOnce;
    this.setStatus(isReconnect ? 'reconnecting' : 'connecting');

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.buildWsUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws) {
        return;
      }
      const wasReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.reconnectAttempt = 0;
      this.consecutiveAbnormalCloses = 0;
      this.lastPongAt = Date.now();
      this.setStatus('connected');
      this.startHeartbeat();

      // 建连后立刻同步当前活跃角色卡
      if (this.activeCardId) {
        this.sendRaw({ type: 'presence', card_id: this.activeCardId });
      }

      for (const listener of this.openListeners) {
        try {
          listener({ isReconnect: wasReconnect });
        } catch {
          // 隔离订阅者异常
        }
      }
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws || typeof event.data !== 'string') {
        return;
      }
      let frame: WsServerFrame;
      try {
        frame = JSON.parse(event.data) as WsServerFrame;
      } catch {
        return;
      }

      if (frame.kind === 'control' && frame.event_type === 'pong') {
        this.lastPongAt = Date.now();
      }

      for (const listener of this.eventListeners) {
        try {
          listener(frame);
        } catch {
          // 隔离订阅者异常
        }
      }
    };

    ws.onerror = () => {
      // 错误后浏览器必然触发 onclose，统一在 onclose 处理退避重连
    };

    ws.onclose = (event) => {
      if (this.socket !== ws) {
        return;
      }
      this.socket = null;
      this.stopHeartbeat();

      // 服务端明确返回 1008（Unauthorized），触发鉴权弹窗并暂停盲目重连
      if (event.code === 1008) {
        this.shouldStayConnected = false;
        this.consecutiveAbnormalCloses = 0;
        this.setStatus('disconnected');
        useAuthStore.getState().markUnauthorized();
        return;
      }

      if (!this.shouldStayConnected) {
        this.setStatus('disconnected');
        return;
      }

      // 浏览器在 WS 握手阶段被服务端 403/1008 拒绝时往往仅上报 1006；
      // 连续出现 1006 时触发轻量 HTTP 鉴权探测，防止拿不到 1008 陷入无限重连
      if (event.code === 1006) {
        this.consecutiveAbnormalCloses += 1;
        if (
          this.consecutiveAbnormalCloses >= 2 &&
          this.consecutiveAbnormalCloses % 2 === 0
        ) {
          void this.probeAuthOnAbnormalClose();
        }
      } else {
        this.consecutiveAbnormalCloses = 0;
      }

      this.scheduleReconnect();
    };
  }

  /**
   * 连续遇到 1006 异常断连时轻探测受保护接口，确认是否因鉴权失效被拒绝握手。
   */
  private async probeAuthOnAbnormalClose(): Promise<void> {
    if (this.authProbeInFlight || !this.shouldStayConnected) {
      return;
    }
    this.authProbeInFlight = true;
    try {
      const ok = await verifyAuthToken(useAuthStore.getState().token);
      if (!ok && this.shouldStayConnected) {
        this.shouldStayConnected = false;
        this.consecutiveAbnormalCloses = 0;
        this.clearReconnectTimer();
        this.stopHeartbeat();
        this.setStatus('disconnected');
        useAuthStore.getState().markUnauthorized();
      }
    } catch {
      // 网络暂不可达或服务端重启中，保留指数退避重连
    } finally {
      this.authProbeInFlight = false;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const delay =
      RECONNECT_BACKOFF_MS[
        Math.min(this.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)
      ];
    this.reconnectAttempt += 1;
    this.setStatus('reconnecting');

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldStayConnected) {
        this.openSocket();
      }
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        return;
      }
      if (
        this.lastPongAt > 0 &&
        Date.now() - this.lastPongAt > HEARTBEAT_TIMEOUT_MS
      ) {
        // 判定为僵尸连接，关闭以触发指数退避重连
        try {
          this.socket.close(4000, 'Heartbeat timeout');
        } catch {
          // 忽略关闭异常
        }
        return;
      }
      this.sendRaw({ type: 'ping' });
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sendRaw(message: WsClientMessage): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      try {
        this.socket.send(JSON.stringify(message));
      } catch {
        // 发送失败时交由 onclose 流程恢复
      }
    }
  }

  private setStatus(next: WsConnectionStatus): void {
    if (this.status === next) {
      return;
    }
    this.status = next;
    for (const listener of this.statusListeners) {
      try {
        listener(next);
      } catch {
        // 隔离订阅者异常
      }
    }
  }
}

export const wsManager = new TravelerWebSocketManager();
