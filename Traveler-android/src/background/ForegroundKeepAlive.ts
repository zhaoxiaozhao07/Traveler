/**
 * Android 合规前台服务（Foreground Service · dataSync）后台保活控制器。
 * - 默认关闭，用户可在「全局设置 -> 外观、连接与通知」中手动开启；
 * - 开启后退至后台时拉起低优静默常驻通知，附带「断开后台保活」快捷按钮；
 * - 在 Node/Vitest 或非 Android 原生环境下自动优雅降级为空操作，零报错。
 */

import { isReactNativeRuntime } from '@/transport/fileAdapter';

export const KEEPALIVE_CHANNEL_ID = 'traveler-keepalive';
export const KEEPALIVE_NOTIFICATION_ID = 'traveler-keepalive-fg';
export const ACTION_STOP_KEEPALIVE = 'traveler_stop_keepalive';

interface NotifeeEventLike {
  type: number;
  detail?: {
    pressAction?: { id?: string };
    notification?: { id?: string; data?: Record<string, unknown> };
  };
}

interface NotifeeModuleLike {
  createChannel(channel: {
    id: string;
    name: string;
    description?: string;
    importance?: number;
    vibration?: boolean;
    sound?: string;
    lights?: boolean;
  }): Promise<string>;
  displayNotification(notification: Record<string, unknown>): Promise<string>;
  stopForegroundService(): Promise<void>;
  cancelNotification(id: string): Promise<void>;
  registerForegroundService(runner: (notification: unknown) => Promise<void>): void;
  onForegroundEvent(observer: (event: NotifeeEventLike) => void): () => void;
  onBackgroundEvent(observer: (event: NotifeeEventLike) => Promise<void>): void;
}

interface NotifeePackageLike {
  default?: NotifeeModuleLike;
  AndroidImportance?: { LOW: number; DEFAULT: number; HIGH: number };
  AndroidForegroundServiceType?: {
    FOREGROUND_SERVICE_TYPE_DATA_SYNC: number;
  };
  EventType?: {
    ACTION_PRESS: number;
    PRESS: number;
  };
}

let cachedNotifee: NotifeePackageLike | null | undefined;

function getNotifee(): NotifeePackageLike | null {
  if (cachedNotifee !== undefined) {
    return cachedNotifee;
  }
  if (!isReactNativeRuntime()) {
    cachedNotifee = null;
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@notifee/react-native') as NotifeePackageLike;
    cachedNotifee = mod?.default ? mod : null;
  } catch {
    cachedNotifee = null;
  }
  return cachedNotifee;
}

function isAndroidPlatform(): boolean {
  if (!isReactNativeRuntime()) {
    return false;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as { Platform?: { OS?: string } };
    return rn?.Platform?.OS === 'android';
  } catch {
    return false;
  }
}

export type StopKeepAliveHandler = () => void;
export type NotificationPressHandler = (data: Record<string, unknown>) => void;

/**
 * 前台服务保活控制器单例。
 * 同时承担应用内唯一的 Notifee onBackgroundEvent / onForegroundEvent 中枢分发职责，
 * 避免多个模块重复注册 onBackgroundEvent 导致后台通知点击事件被覆盖丢失。
 */
class ForegroundKeepAliveController {
  private active = false;
  private initialized = false;
  private lastError: string | null = null;
  private foregroundPromiseResolve: (() => void) | null = null;
  private unsubForegroundEvent: (() => void) | null = null;
  private readonly stopListeners = new Set<StopKeepAliveHandler>();
  private readonly pressListeners = new Set<NotificationPressHandler>();
  private readonly pendingPressQueue: Array<Record<string, unknown>> = [];

  /**
   * 订阅用户点击通知栏「断开后台保活」快捷按钮的事件。
   */
  public onUserRequestStop(handler: StopKeepAliveHandler): () => void {
    this.stopListeners.add(handler);
    return () => {
      this.stopListeners.delete(handler);
    };
  }

  /**
   * 订阅任意 Notifee 通知点击事件（包含 App 处于后台保活/Headless 状态下的点击）；
   * 若在订阅前已缓存待消费的后台点击载荷，立即按序回放。
   */
  public onNotificationPress(handler: NotificationPressHandler): () => void {
    this.pressListeners.add(handler);
    if (this.pendingPressQueue.length > 0) {
      const queued = this.pendingPressQueue.splice(0);
      for (const data of queued) {
        try {
          handler(data);
        } catch {
          // 隔离订阅者异常
        }
      }
    }
    return () => {
      this.pressListeners.delete(handler);
    };
  }

  public isRunning(): boolean {
    return this.active;
  }

  public getLastError(): string | null {
    return this.lastError;
  }

  /**
   * 供单元测试与事件分发复用的统一 Notifee 事件入口。
   */
  public handleNotifeeEvent(
    event: NotifeeEventLike,
    eventTypes?: { actionPress?: number; press?: number },
  ): void {
    const actionPressType = eventTypes?.actionPress ?? 2;
    const pressType = eventTypes?.press ?? 1;

    if (
      event.type === actionPressType &&
      event.detail?.pressAction?.id === ACTION_STOP_KEEPALIVE
    ) {
      this.notifyUserRequestedStop();
      return;
    }

    if (event.type === pressType) {
      const data = event.detail?.notification?.data;
      if (data && typeof data === 'object' && typeof data.cardId === 'string' && data.cardId.trim()) {
        this.emitNotificationPress(data);
      }
    }
  }

  /**
   * 幂等初始化 Notifee 前台服务 Runner 与事件监听（在应用入口 index.ts 顶层调用）。
   */
  public initialize(): void {
    if (this.initialized) {
      return;
    }
    this.initialized = true;

    const pkg = getNotifee();
    const notifee = pkg?.default;
    if (!notifee || !isAndroidPlatform()) {
      return;
    }

    const eventTypes = {
      actionPress: pkg?.EventType?.ACTION_PRESS ?? 2,
      press: pkg?.EventType?.PRESS ?? 1,
    };

    try {
      notifee.registerForegroundService(
        () =>
          new Promise<void>((resolve) => {
            this.foregroundPromiseResolve = resolve;
          }),
      );
    } catch {
      // 忽略重复注册异常
    }

    try {
      this.unsubForegroundEvent = notifee.onForegroundEvent((event) => {
        this.handleNotifeeEvent(event, eventTypes);
      });
    } catch {
      // 忽略原生订阅异常
    }

    try {
      notifee.onBackgroundEvent(async (event) => {
        this.handleNotifeeEvent(event, eventTypes);
      });
    } catch {
      // 忽略原生订阅异常
    }
  }

  /**
   * 启动合规 Android dataSync 前台服务并展示极简静默常驻通知。
   */
  public async start(options?: { modeLabel?: string }): Promise<boolean> {
    this.initialize();
    this.lastError = null;
    const pkg = getNotifee();
    const notifee = pkg?.default;
    if (!notifee || !isAndroidPlatform()) {
      this.active = true;
      return false;
    }

    try {
      await notifee.createChannel({
        id: KEEPALIVE_CHANNEL_ID,
        name: '后台连接保活',
        description: '维持 Traveler 加密长连接以即时接收角色主动消息',
        importance: pkg?.AndroidImportance?.LOW ?? 2,
        vibration: false,
        lights: false,
      });

      const body =
        options?.modeLabel === 'direct'
          ? 'Traveler 正在后台保持直连通道，随时接收角色主动消息'
          : 'Traveler 正在后台保持加密连接，随时接收角色主动消息';

      const dataSyncType =
        pkg?.AndroidForegroundServiceType?.FOREGROUND_SERVICE_TYPE_DATA_SYNC ?? 1;

      await notifee.displayNotification({
        id: KEEPALIVE_NOTIFICATION_ID,
        title: 'Traveler 后台运行中',
        body,
        android: {
          channelId: KEEPALIVE_CHANNEL_ID,
          asForegroundService: true,
          ongoing: true,
          autoCancel: false,
          onlyAlertOnce: true,
          foregroundServiceTypes: [dataSyncType],
          pressAction: {
            id: 'default',
          },
          actions: [
            {
              title: '断开后台保活',
              pressAction: {
                id: ACTION_STOP_KEEPALIVE,
              },
            },
          ],
        },
      });
      this.active = true;
      return true;
    } catch (err) {
      this.active = false;
      this.lastError =
        err instanceof Error && err.message
          ? err.message
          : '启动 Android 前台保活服务失败';
      console.warn('[ForegroundKeepAlive] 启动前台服务失败:', this.lastError);
      return false;
    }
  }

  /**
   * 优雅停止 Android 前台服务并移除常驻状态栏通知。
   */
  public async stop(): Promise<void> {
    this.active = false;
    if (this.foregroundPromiseResolve) {
      const resolve = this.foregroundPromiseResolve;
      this.foregroundPromiseResolve = null;
      resolve();
    }

    const notifee = getNotifee()?.default;
    if (!notifee || !isAndroidPlatform()) {
      return;
    }

    try {
      await notifee.stopForegroundService();
    } catch {
      // 忽略停止异常
    }
    try {
      await notifee.cancelNotification(KEEPALIVE_NOTIFICATION_ID);
    } catch {
      // 忽略取消通知异常
    }
  }

  public dispose(): void {
    if (this.unsubForegroundEvent) {
      this.unsubForegroundEvent();
      this.unsubForegroundEvent = null;
    }
    this.stopListeners.clear();
    this.pressListeners.clear();
    this.pendingPressQueue.length = 0;
  }

  private emitNotificationPress(data: Record<string, unknown>): void {
    if (this.pressListeners.size === 0) {
      this.pendingPressQueue.push(data);
      if (this.pendingPressQueue.length > 10) {
        this.pendingPressQueue.shift();
      }
      return;
    }
    for (const listener of this.pressListeners) {
      try {
        listener(data);
      } catch {
        // 隔离订阅者异常
      }
    }
  }

  private notifyUserRequestedStop(): void {
    void this.stop();
    for (const listener of this.stopListeners) {
      try {
        listener();
      } catch {
        // 隔离订阅者异常
      }
    }
  }
}

export const foregroundKeepAlive = new ForegroundKeepAliveController();
