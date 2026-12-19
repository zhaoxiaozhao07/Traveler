/**
 * 角色主动消息（Heartbeat / Proactive）系统通知控制器。
 * - 检查并引导 Android 13+ POST_NOTIFICATIONS 通知权限；
 * - 后台收到 origin === 'proactive' 的 turn_completed 时，提取角色名、缓存头像与 80 字内纯文本摘要弹出高优通知；
 * - 用户点击通知时解析深链 traveler://(drawer)?cardId=<id> 并回调路由跳转与已读清零。
 */

import { foregroundKeepAlive } from '@/background/ForegroundKeepAlive';
import { isReactNativeRuntime } from '@/transport/fileAdapter';

export const PROACTIVE_CHANNEL_ID = 'traveler-proactive-messages';

export type NotificationPermissionState =
  | 'granted'
  | 'denied'
  | 'undetermined'
  | 'unavailable';

export interface ProactiveNotificationPayload {
  cardId: string;
  cardName: string;
  bodyText: string;
  avatarLocalUri?: string | null;
  turnId?: string | null;
}

interface ExpoNotificationsLike {
  getPermissionsAsync(): Promise<{ status: string; canAskAgain?: boolean }>;
  requestPermissionsAsync(): Promise<{ status: string }>;
  setNotificationChannelAsync?(
    channelId: string,
    channel: Record<string, unknown>,
  ): Promise<unknown>;
  scheduleNotificationAsync(request: Record<string, unknown>): Promise<string>;
  addNotificationResponseReceivedListener(
    listener: (response: {
      notification?: { request?: { content?: { data?: Record<string, unknown> } } };
    }) => void,
  ): { remove(): void };
  getLastNotificationResponseAsync?(): Promise<{
    notification?: { request?: { content?: { data?: Record<string, unknown> } } };
  } | null>;
  AndroidImportance?: { HIGH: number; MAX: number; DEFAULT: number };
}

interface NotifeeLike {
  default?: {
    createChannel(channel: Record<string, unknown>): Promise<string>;
    displayNotification(notification: Record<string, unknown>): Promise<string>;
    onForegroundEvent(
      cb: (event: {
        type: number;
        detail?: {
          notification?: { data?: Record<string, unknown> };
          pressAction?: { id?: string };
        };
      }) => void,
    ): () => void;
    getInitialNotification?(): Promise<{
      notification?: { data?: Record<string, unknown> };
    } | null>;
  };
  AndroidImportance?: { HIGH: number; DEFAULT: number };
  EventType?: { PRESS: number };
}

let cachedExpoNotif: ExpoNotificationsLike | null | undefined;
let cachedNotifee: NotifeeLike | null | undefined;

function getExpoNotifications(): ExpoNotificationsLike | null {
  if (cachedExpoNotif !== undefined) {
    return cachedExpoNotif;
  }
  if (!isReactNativeRuntime()) {
    cachedExpoNotif = null;
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedExpoNotif = require('expo-notifications') as ExpoNotificationsLike;
  } catch {
    cachedExpoNotif = null;
  }
  return cachedExpoNotif;
}

function getNotifee(): NotifeeLike | null {
  if (cachedNotifee !== undefined) {
    return cachedNotifee;
  }
  if (!isReactNativeRuntime()) {
    cachedNotifee = null;
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@notifee/react-native') as NotifeeLike;
    cachedNotifee = mod?.default ? mod : null;
  } catch {
    cachedNotifee = null;
  }
  return cachedNotifee;
}

/**
 * 构造点击主动消息通知时的标准深链地址。
 */
export function buildProactiveDeepLink(cardId: string): string {
  return `traveler://(drawer)?cardId=${encodeURIComponent(cardId)}`;
}

/**
 * 将角色回复正文清洗为适合系统通知展示的纯文本摘要：
 * 剥离围栏代码块、行内代码、XML 内部标签、Markdown 符号并裁剪至指定最大长度（默认 80 字）。
 */
export function extractPlainTextSummary(rawText: string, maxLength = 80): string {
  if (!rawText || typeof rawText !== 'string') {
    return '发来了一条新消息';
  }

  let cleaned = rawText
    // 移除围栏代码块（支持 ``` 与 ~~~）
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    // 先彻底剥离导演干预、思考过程、状态补丁等成对内部 XML 块（连同其内部正文一起移除，严防剧透泄露）
    .replace(
      /<(director_note|think|thinking|thought|system|hidden|internal|scratchpad|state_patch|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi,
      ' ',
    )
    // 兜底移除未闭合的内部标签尾部片段
    .replace(
      /<(director_note|think|thinking|thought|system|hidden|internal|scratchpad|state_patch|reasoning)\b[^>]*>[\s\S]*$/gi,
      ' ',
    )
    // 移除剩余普通 HTML/XML 尖括号标签
    .replace(/<[^>]+>/g, ' ')
    // 保留 Markdown 链接文字
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // 移除常见 Markdown 格式符
    .replace(/[`*_~#>]+/g, '')
    // 折叠连续空白与换行
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return '发来了一条新消息';
  }
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxLength - 1))}…`;
}

/**
 * 查询当前系统通知权限状态（Android 13+ POST_NOTIFICATIONS）。
 */
export async function getNotificationPermissionStatus(): Promise<NotificationPermissionState> {
  const expoNotif = getExpoNotifications();
  if (!expoNotif) {
    return 'unavailable';
  }
  try {
    const res = await expoNotif.getPermissionsAsync();
    if (res.status === 'granted') {
      return 'granted';
    }
    if (res.status === 'denied') {
      return 'denied';
    }
    return 'undetermined';
  } catch {
    return 'unavailable';
  }
}

/**
 * 检查并在未授权时向用户请求系统通知权限。
 */
export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  const expoNotif = getExpoNotifications();
  if (!expoNotif) {
    return 'unavailable';
  }
  try {
    const current = await expoNotif.getPermissionsAsync();
    if (current.status === 'granted') {
      return 'granted';
    }
    const asked = await expoNotif.requestPermissionsAsync();
    if (asked.status === 'granted') {
      return 'granted';
    }
    return asked.status === 'denied' ? 'denied' : 'undetermined';
  } catch {
    return 'unavailable';
  }
}

/**
 * 在后台收到角色主动消息时弹出高优先级系统通知（优先 Notifee 支持本地角色头像大图标，降级至 expo-notifications）。
 */
export async function showProactiveMessageNotification(
  payload: ProactiveNotificationPayload,
): Promise<boolean> {
  const title = (payload.cardName || '').trim() || 'Traveler';
  const body = extractPlainTextSummary(payload.bodyText, 80);
  const deepLink = buildProactiveDeepLink(payload.cardId);

  const notifeePkg = getNotifee();
  const notifee = notifeePkg?.default;
  if (notifee) {
    try {
      await notifee.createChannel({
        id: PROACTIVE_CHANNEL_ID,
        name: '角色主动消息',
        description: '角色在心跳周期中主动发来的问候与新消息',
        importance: notifeePkg?.AndroidImportance?.HIGH ?? 4,
        vibration: true,
      });

      const androidOptions: Record<string, unknown> = {
        channelId: PROACTIVE_CHANNEL_ID,
        autoCancel: true,
        pressAction: {
          id: 'default',
        },
      };
      if (payload.avatarLocalUri) {
        androidOptions.largeIcon = payload.avatarLocalUri;
        androidOptions.circularLargeIcon = true;
      }

      await notifee.displayNotification({
        id: `proactive-${payload.cardId}-${payload.turnId ?? Date.now()}`,
        title,
        body,
        data: {
          cardId: payload.cardId,
          deepLink,
          turnId: payload.turnId ?? '',
        },
        android: androidOptions,
      });
      return true;
    } catch {
      // 降级尝试 expo-notifications
    }
  }

  const expoNotif = getExpoNotifications();
  if (expoNotif) {
    try {
      if (expoNotif.setNotificationChannelAsync) {
        await expoNotif.setNotificationChannelAsync(PROACTIVE_CHANNEL_ID, {
          name: '角色主动消息',
          importance: expoNotif.AndroidImportance?.HIGH ?? 4,
        });
      }
      await expoNotif.scheduleNotificationAsync({
        content: {
          title,
          body,
          data: {
            cardId: payload.cardId,
            deepLink,
            turnId: payload.turnId ?? '',
          },
        },
        trigger: null,
      });
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * 订阅通知点击事件（含冷启动点击），提取目标 cardId 与深链并回调路由/已读处理器。
 */
export function subscribeProactiveNotificationClicks(
  onOpenCard: (cardId: string, deepLink: string) => void,
): () => void {
  const unsubscribers: Array<() => void> = [];

  let lastHandledKey = '';
  let lastHandledAt = 0;

  const handleData = (data: Record<string, unknown> | undefined) => {
    if (!data) {
      return;
    }
    const cardId = typeof data.cardId === 'string' ? data.cardId.trim() : '';
    if (!cardId) {
      return;
    }
    const turnId = typeof data.turnId === 'string' ? data.turnId.trim() : '';
    const dedupeKey = `${cardId}::${turnId}`;
    const now = Date.now();
    // 避免 Notifee 后台/前台事件与 getInitialNotification 对同一次点击重复触发
    if (dedupeKey === lastHandledKey && now - lastHandledAt < 1500) {
      return;
    }
    lastHandledKey = dedupeKey;
    lastHandledAt = now;

    const deepLink =
      typeof data.deepLink === 'string' && data.deepLink.trim()
        ? data.deepLink.trim()
        : buildProactiveDeepLink(cardId);
    onOpenCard(cardId, deepLink);
  };

  // 统一接入 ForegroundKeepAlive 的全局 Notifee 前后台事件中枢（覆盖后台保活与 Headless 通知点击）
  foregroundKeepAlive.initialize();
  const unsubHubPress = foregroundKeepAlive.onNotificationPress((data) => {
    handleData(data);
  });
  unsubscribers.push(unsubHubPress);

  const notifeePkg = getNotifee();
  const notifee = notifeePkg?.default;
  if (notifee) {
    try {
      if (notifee.getInitialNotification) {
        void notifee
          .getInitialNotification()
          .then((initial) => {
            if (initial?.notification?.data) {
              handleData(initial.notification.data);
            }
          })
          .catch(() => {});
      }
    } catch {
      // 忽略原生订阅异常
    }
  }

  const expoNotif = getExpoNotifications();
  if (expoNotif) {
    try {
      const sub = expoNotif.addNotificationResponseReceivedListener((response) => {
        handleData(response.notification?.request?.content?.data);
      });
      unsubscribers.push(() => sub.remove());

      if (expoNotif.getLastNotificationResponseAsync) {
        void expoNotif
          .getLastNotificationResponseAsync()
          .then((last) => {
            if (last?.notification?.request?.content?.data) {
              handleData(last.notification.request.content.data);
            }
          })
          .catch(() => {});
      }
    } catch {
      // 忽略原生订阅异常
    }
  }

  return () => {
    for (const fn of unsubscribers) {
      try {
        fn();
      } catch {
        // 忽略清理异常
      }
    }
  };
}
