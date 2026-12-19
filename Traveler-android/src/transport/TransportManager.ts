/**
 * 全局双模式传输管理器（TransportManager）。
 * 职责：
 * 1. 维护当前活跃 HostProfile 与底层 TransportClient（DirectTransportClient / RelayTransportClient）；
 * 2. 对上层 45+ API、媒体缓存与同步 Hook 透明暴露统一方法，彻底隐藏直连与中转差异；
 * 3. 提供独立无副作用的 testConnection(profile, secrets) 连接诊断能力；
 * 4. 集成 NetInfo 网络切换秒级重连与 AppState 前后台双档保活策略（默认退后台 15s 无上传优雅断开；开启保活后联动 ForegroundKeepAlive 并将心跳放宽至 45s、清空 presence）。
 */

import type { CardRecord, WsConnectionStatus, WsServerFrame } from '@/api/types';
import { foregroundKeepAlive } from '@/background/ForegroundKeepAlive';
import { DirectTransportClient } from '@/transport/DirectTransportClient';
import { RelayTransportClient } from '@/transport/RelayTransportClient';
import { isReactNativeRuntime } from '@/transport/fileAdapter';
import {
  ApiError,
  TransportError,
  getServerIdentityKey,
  type ConnectionMode,
  type ConnectionTestResult,
  type HostProfile,
  type HostProfileSecrets,
  type TransportClient,
  type TransportDownloadOptions,
  type TransportDownloadResult,
  type TransportRequestOptions,
  type TransportUploadOptions,
  type WebSocketConstructor,
} from '@/transport/types';

const FOREGROUND_HEARTBEAT_MS = 25_000;
const BACKGROUND_KEEPALIVE_HEARTBEAT_MS = 45_000;
const BACKGROUND_IDLE_DISCONNECT_MS = 15_000;

type AppLifecycleState = 'active' | 'background' | 'inactive' | string;

interface NetInfoStateLike {
  isConnected: boolean | null;
  type: string;
}

interface NetInfoModuleLike {
  addEventListener(listener: (state: NetInfoStateLike) => void): () => void;
}

interface AppStateModuleLike {
  currentState?: AppLifecycleState;
  addEventListener(
    type: 'change',
    listener: (nextState: AppLifecycleState) => void,
  ): { remove(): void };
}

export class TransportManager {
  private activeProfile: HostProfile | null = null;
  private activeSecrets: HostProfileSecrets = {};
  private client: TransportClient | null = null;
  private status: WsConnectionStatus = 'disconnected';
  private activeCardId: string | null = null;
  private activeUploadsCount = 0;
  private wsCtorOverride: WebSocketConstructor | undefined;

  private backgroundKeepAliveEnabled = false;
  private currentAppState: AppLifecycleState = 'active';
  private backgroundDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private systemListenersAttached = false;
  private unsubNetInfo: (() => void) | null = null;
  private unsubAppState: (() => void) | null = null;
  private unsubKeepAliveStop: (() => void) | null = null;
  private lastNetConnected: boolean | null = null;
  private lastNetType: string | null = null;

  private unsubClientStatus: (() => void) | null = null;
  private unsubClientFrame: (() => void) | null = null;
  private unsubClientOpen: (() => void) | null = null;

  private readonly statusListeners = new Set<(status: WsConnectionStatus) => void>();
  private readonly frameListeners = new Set<(frame: WsServerFrame) => void>();
  private readonly openListeners = new Set<(info: { isReconnect: boolean }) => void>();
  private readonly profileListeners = new Set<(profile: HostProfile | null) => void>();
  private readonly authErrorListeners = new Set<(message: string) => void>();
  private readonly foregroundResumeListeners = new Set<() => void>();
  private readonly keepAliveUserStopListeners = new Set<() => void>();

  /**
   * 注入自定义 WebSocket 构造器（供 Vitest / Node 端到端实测注入 ws 包）。
   */
  public setWebSocketConstructor(ctor?: WebSocketConstructor): void {
    this.wsCtorOverride = ctor;
  }

  public getActiveProfile(): HostProfile | null {
    return this.activeProfile;
  }

  public getMode(): ConnectionMode | null {
    return this.activeProfile?.mode ?? null;
  }

  public getServerIdentityKey(): string {
    return getServerIdentityKey(this.activeProfile);
  }

  public getStatus(): WsConnectionStatus {
    return this.status;
  }

  public getAppState(): AppLifecycleState {
    return this.currentAppState;
  }

  public isBackground(): boolean {
    return this.currentAppState !== 'active';
  }

  public isBackgroundKeepAliveEnabled(): boolean {
    return this.backgroundKeepAliveEnabled;
  }

  /**
   * 配置是否开启增强档后台常驻保活模式。
   */
  public setBackgroundKeepAliveEnabled(enabled: boolean): void {
    this.backgroundKeepAliveEnabled = Boolean(enabled);
    if (!this.backgroundKeepAliveEnabled) {
      void foregroundKeepAlive.stop();
      this.client?.setHeartbeatIntervalMs?.(FOREGROUND_HEARTBEAT_MS);
    } else if (this.isBackground() && this.client) {
      this.clearBackgroundDisconnectTimer();
      this.client.setHeartbeatIntervalMs?.(BACKGROUND_KEEPALIVE_HEARTBEAT_MS);
      this.client.sendPresence('');
      void foregroundKeepAlive.start({ modeLabel: this.client.mode });
    }
  }

  /**
   * 激活并切换至指定主机连接档案（优雅断开旧连接、按模式实例化新引擎并建连）。
   */
  public async activateProfile(
    profile: HostProfile,
    secrets: HostProfileSecrets = {},
    options?: { autoConnect?: boolean },
  ): Promise<void> {
    this.clearBackgroundDisconnectTimer();
    this.detachCurrentClient();

    this.activeProfile = { ...profile };
    this.activeSecrets = { ...secrets };

    const nextClient = this.createClientForProfile(profile, secrets, (reason) => {
      this.emitAuthError(reason);
    });
    this.client = nextClient;

    this.unsubClientStatus = nextClient.subscribeStatus((nextStatus) => {
      this.setStatus(nextStatus);
    });
    this.unsubClientFrame = nextClient.subscribeFrame((frame) => {
      for (const cb of this.frameListeners) {
        try {
          cb(frame);
        } catch {
          // 隔离订阅者异常
        }
      }
    });
    this.unsubClientOpen = nextClient.subscribeAuthenticatedOpen((info) => {
      if (this.activeCardId && !this.isBackground()) {
        nextClient.sendPresence(this.activeCardId);
      }
      for (const cb of this.openListeners) {
        try {
          cb(info);
        } catch {
          // 隔离订阅者异常
        }
      }
    });

    this.emitProfileChange(this.activeProfile);

    if (options?.autoConnect !== false) {
      await nextClient.connect();
    }
  }

  /**
   * 断开并清空当前活跃主机连接。
   */
  public deactivate(): void {
    this.clearBackgroundDisconnectTimer();
    void foregroundKeepAlive.stop();
    this.detachCurrentClient();
    this.activeProfile = null;
    this.activeSecrets = {};
    this.setStatus('disconnected');
    this.emitProfileChange(null);
  }

  public connect(): Promise<void> {
    const client = this.requireClient();
    return client.connect();
  }

  public disconnect(): void {
    this.clearBackgroundDisconnectTimer();
    this.client?.disconnect();
  }

  public reconnectNow(): void {
    this.clearBackgroundDisconnectTimer();
    this.client?.reconnectNow();
  }

  public sendPresence(cardId: string | null): void {
    this.activeCardId = cardId;
    if (this.isBackground()) {
      this.client?.sendPresence('');
      return;
    }
    this.client?.sendPresence(cardId);
  }

  public requestJson<T>(
    path: string,
    options?: TransportRequestOptions,
  ): Promise<T> {
    const client = this.requireClient();
    return client.requestJson<T>(path, options);
  }

  public downloadToFile(
    path: string,
    destFileUri: string,
    options?: TransportDownloadOptions,
  ): Promise<TransportDownloadResult> {
    const client = this.requireClient();
    return client.downloadToFile(path, destFileUri, options);
  }

  public async uploadMultipart<T>(
    path: string,
    options: TransportUploadOptions,
  ): Promise<T> {
    const client = this.requireClient();
    this.activeUploadsCount += 1;
    try {
      return await client.uploadMultipart<T>(path, options);
    } finally {
      this.activeUploadsCount = Math.max(0, this.activeUploadsCount - 1);
      // 若上传结束时 App 已在后台且未开启保活，重新安排 15s 后优雅断开
      if (
        this.isBackground() &&
        !this.backgroundKeepAliveEnabled &&
        this.activeUploadsCount === 0
      ) {
        this.scheduleBackgroundDisconnect();
      }
    }
  }

  /**
   * 独立无副作用的连接测试：使用临时客户端真实完成建连、Noise_NK 握手（Relay）及 /api/v1/cards 鉴权探测。
   */
  public async testConnection(
    profile: HostProfile,
    secrets: HostProfileSecrets = {},
  ): Promise<ConnectionTestResult> {
    const startedAt = Date.now();
    let probeClient: TransportClient | null = null;
    try {
      probeClient = this.createClientForProfile(profile, secrets);
      if (profile.mode === 'relay') {
        await probeClient.connect();
      }
      const cards = await probeClient.requestJson<CardRecord[]>('/api/v1/cards', {
        method: 'GET',
        timeoutMs: 15_000,
      });
      return {
        ok: true,
        latencyMs: Math.max(1, Date.now() - startedAt),
        cardCount: Array.isArray(cards) ? cards.length : 0,
      };
    } catch (err) {
      const latencyMs = Math.max(1, Date.now() - startedAt);
      if (err instanceof TransportError) {
        return {
          ok: false,
          latencyMs,
          errorCode: err.code,
          errorMessage: err.message,
          detail: err.causeDetail,
        };
      }
      if (err instanceof ApiError) {
        return {
          ok: false,
          latencyMs,
          errorCode: err.status === 401 ? 'AUTH_INVALID' : 'API_ERROR',
          errorMessage:
            err.status === 401
              ? '访问令牌无效或缺失 (401/1008)'
              : err.message,
          detail: err.detail,
        };
      }
      return {
        ok: false,
        latencyMs,
        errorCode: 'NETWORK_ERROR',
        errorMessage:
          err instanceof Error && err.message ? err.message : '连接测试失败',
        detail: err,
      };
    } finally {
      try {
        probeClient?.disconnect();
      } catch {
        // 忽略探测连接关闭异常
      }
    }
  }

  // ===========================================================================
  // 订阅接口
  // ===========================================================================

  public subscribeStatus(cb: (status: WsConnectionStatus) => void): () => void {
    this.statusListeners.add(cb);
    cb(this.status);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  public subscribeFrame(cb: (frame: WsServerFrame) => void): () => void {
    this.frameListeners.add(cb);
    return () => {
      this.frameListeners.delete(cb);
    };
  }

  public subscribeAuthenticatedOpen(
    cb: (info: { isReconnect: boolean }) => void,
  ): () => void {
    this.openListeners.add(cb);
    return () => {
      this.openListeners.delete(cb);
    };
  }

  public subscribeProfileChange(
    cb: (profile: HostProfile | null) => void,
  ): () => void {
    this.profileListeners.add(cb);
    return () => {
      this.profileListeners.delete(cb);
    };
  }

  public subscribeAuthError(cb: (message: string) => void): () => void {
    this.authErrorListeners.add(cb);
    return () => {
      this.authErrorListeners.delete(cb);
    };
  }

  public subscribeForegroundResume(cb: () => void): () => void {
    this.foregroundResumeListeners.add(cb);
    return () => {
      this.foregroundResumeListeners.delete(cb);
    };
  }

  public subscribeKeepAliveStoppedByUser(cb: () => void): () => void {
    this.keepAliveUserStopListeners.add(cb);
    return () => {
      this.keepAliveUserStopListeners.delete(cb);
    };
  }

  // ===========================================================================
  // 系统级 NetInfo + AppState 生命周期集成
  // ===========================================================================

  /**
   * 挂载 NetInfo 与 AppState 监听（幂等，应在根 Layout 中启动一次）。
   */
  public attachSystemListeners(): () => void {
    if (this.systemListenersAttached) {
      return () => this.detachSystemListeners();
    }
    this.systemListenersAttached = true;

    this.unsubKeepAliveStop = foregroundKeepAlive.onUserRequestStop(() => {
      this.backgroundKeepAliveEnabled = false;
      this.client?.setHeartbeatIntervalMs?.(FOREGROUND_HEARTBEAT_MS);
      if (this.isBackground() && this.activeUploadsCount === 0) {
        this.client?.disconnect();
      }
      for (const cb of this.keepAliveUserStopListeners) {
        try {
          cb();
        } catch {
          // 隔离异常
        }
      }
    });

    if (isReactNativeRuntime()) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const netInfoMod = require('@react-native-community/netinfo') as {
          default?: NetInfoModuleLike;
        };
        const netInfo = netInfoMod?.default;
        if (netInfo && typeof netInfo.addEventListener === 'function') {
          this.unsubNetInfo = netInfo.addEventListener((state) => {
            this.handleNetworkChange(state.isConnected, state.type);
          });
        }
      } catch {
        // 忽略非原生环境缺失 NetInfo
      }

      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const rn = require('react-native') as { AppState?: AppStateModuleLike };
        const appState = rn?.AppState;
        if (appState && typeof appState.addEventListener === 'function') {
          if (appState.currentState) {
            this.currentAppState = appState.currentState;
          }
          const sub = appState.addEventListener('change', (next) => {
            this.handleAppStateChange(next);
          });
          this.unsubAppState = () => sub.remove();
        }
      } catch {
        // 忽略非原生环境缺失 AppState
      }
    }

    return () => this.detachSystemListeners();
  }

  public detachSystemListeners(): void {
    this.systemListenersAttached = false;
    this.clearBackgroundDisconnectTimer();
    if (this.unsubNetInfo) {
      this.unsubNetInfo();
      this.unsubNetInfo = null;
    }
    if (this.unsubAppState) {
      this.unsubAppState();
      this.unsubAppState = null;
    }
    if (this.unsubKeepAliveStop) {
      this.unsubKeepAliveStop();
      this.unsubKeepAliveStop = null;
    }
  }

  /**
   * 供外部测试或系统回调触发网络变更处理。
   */
  public handleNetworkChange(
    isConnected: boolean | null,
    networkType: string,
  ): void {
    const prevConnected = this.lastNetConnected;
    const prevType = this.lastNetType;
    this.lastNetConnected = isConnected;
    this.lastNetType = networkType;

    if (!this.client || !isConnected) {
      return;
    }

    const recoveredFromOffline = prevConnected === false && isConnected === true;
    const switchedNetwork =
      prevType !== null &&
      prevType !== 'unknown' &&
      prevType !== 'none' &&
      networkType !== prevType;

    if (
      (recoveredFromOffline || switchedNetwork) &&
      (!this.isBackground() || this.backgroundKeepAliveEnabled)
    ) {
      this.client.reconnectNow();
    }
  }

  /**
   * 供外部测试或系统回调触发 AppState 切换处理。
   */
  public handleAppStateChange(nextState: AppLifecycleState): void {
    const prevState = this.currentAppState;
    this.currentAppState = nextState;

    if (prevState === nextState) {
      return;
    }

    if (nextState === 'background') {
      if (!this.client) {
        return;
      }
      if (this.backgroundKeepAliveEnabled) {
        this.clearBackgroundDisconnectTimer();
        this.client.setHeartbeatIntervalMs?.(BACKGROUND_KEEPALIVE_HEARTBEAT_MS);
        this.client.sendPresence('');
        void foregroundKeepAlive.start({ modeLabel: this.client.mode });
      } else {
        this.client.sendPresence('');
        this.scheduleBackgroundDisconnect();
      }
      return;
    }

    if (nextState === 'active') {
      this.clearBackgroundDisconnectTimer();
      if (foregroundKeepAlive.isRunning()) {
        void foregroundKeepAlive.stop();
      }
      if (this.client) {
        this.client.setHeartbeatIntervalMs?.(FOREGROUND_HEARTBEAT_MS);
        const currentStatus = this.client.getStatus();
        if (currentStatus === 'disconnected' || currentStatus === 'reconnecting') {
          this.client.reconnectNow();
        } else if (currentStatus === 'connected') {
          this.client.pingNow?.();
          if (this.activeCardId) {
            this.client.sendPresence(this.activeCardId);
          }
        }
      }
      for (const cb of this.foregroundResumeListeners) {
        try {
          cb();
        } catch {
          // 隔离异常
        }
      }
    }
  }

  // ===========================================================================
  // 内部辅助
  // ===========================================================================

  private createClientForProfile(
    profile: HostProfile,
    secrets: HostProfileSecrets,
    onAuthInvalid?: (reason: string) => void,
  ): TransportClient {
    if (profile.mode === 'relay') {
      return new RelayTransportClient({
        profile,
        secrets,
        WebSocketImpl: this.wsCtorOverride,
        onAuthInvalid,
      });
    }
    return new DirectTransportClient({
      profile,
      secrets,
      WebSocketImpl: this.wsCtorOverride,
      onAuthInvalid,
    });
  }

  private requireClient(): TransportClient {
    if (!this.client) {
      throw new TransportError(
        'NOT_CONFIGURED',
        '尚未配置或激活后端主机连接档案',
      );
    }
    return this.client;
  }

  private detachCurrentClient(): void {
    if (this.unsubClientStatus) {
      this.unsubClientStatus();
      this.unsubClientStatus = null;
    }
    if (this.unsubClientFrame) {
      this.unsubClientFrame();
      this.unsubClientFrame = null;
    }
    if (this.unsubClientOpen) {
      this.unsubClientOpen();
      this.unsubClientOpen = null;
    }
    if (this.client) {
      try {
        this.client.disconnect();
      } catch {
        // 忽略断开异常
      }
      this.client = null;
    }
  }

  private scheduleBackgroundDisconnect(): void {
    this.clearBackgroundDisconnectTimer();
    this.backgroundDisconnectTimer = setTimeout(() => {
      this.backgroundDisconnectTimer = null;
      if (
        this.isBackground() &&
        !this.backgroundKeepAliveEnabled &&
        this.activeUploadsCount === 0
      ) {
        this.client?.disconnect();
      }
    }, BACKGROUND_IDLE_DISCONNECT_MS);
  }

  private clearBackgroundDisconnectTimer(): void {
    if (this.backgroundDisconnectTimer !== null) {
      clearTimeout(this.backgroundDisconnectTimer);
      this.backgroundDisconnectTimer = null;
    }
  }

  private setStatus(next: WsConnectionStatus): void {
    if (this.status === next) {
      return;
    }
    this.status = next;
    for (const cb of this.statusListeners) {
      try {
        cb(next);
      } catch {
        // 隔离异常
      }
    }
  }

  private emitProfileChange(profile: HostProfile | null): void {
    for (const cb of this.profileListeners) {
      try {
        cb(profile);
      } catch {
        // 隔离异常
      }
    }
  }

  private emitAuthError(message: string): void {
    for (const cb of this.authErrorListeners) {
      try {
        cb(message);
      } catch {
        // 隔离异常
      }
    }
  }
}

/** 全局单例双模式传输管理器 */
export const transportManager = new TransportManager();
