import { create } from 'zustand';

const TOKEN_STORAGE_KEY = 'traveler.auth.token';

export type AuthMode = 'unknown' | 'open' | 'token';

type TokenChangeListener = (nextToken: string, prevToken: string) => void;
const tokenChangeListeners = new Set<TokenChangeListener>();

/**
 * 注册访问令牌变更监听回调（例如供 useAuthImage 清空并 revoke 旧 Blob URL 缓存）。
 */
export function onAuthTokenChange(listener: TokenChangeListener): () => void {
  tokenChangeListeners.add(listener);
  return () => {
    tokenChangeListeners.delete(listener);
  };
}

function notifyTokenChanged(nextToken: string, prevToken: string): void {
  if (nextToken === prevToken) {
    return;
  }
  for (const listener of tokenChangeListeners) {
    try {
      listener(nextToken, prevToken);
    } catch {
      // 隔离监听器异常，避免影响鉴权状态更新
    }
  }
}

function readStoredToken(): string {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeStoredToken(token: string): void {
  try {
    if (token) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // 忽略无痕模式或存储受限异常
  }
}

/**
 * 在清除本地令牌后执行一次轻量免鉴权探测：
 * - 若服务端返回 401，说明处于鉴权保护模式，立即切换至 AuthGate；
 * - 若服务端返回 2xx，说明处于本地免鉴权模式，避免误踢回 AuthGate。
 */
async function probeServerRequiresAuth(): Promise<void> {
  if (typeof fetch !== 'function') {
    return;
  }
  try {
    const res = await fetch('/api/v1/cards', { method: 'GET' });
    // 若探测期间用户已重新输入了新令牌，则放弃本次过期的探测结论
    if (useAuthStore.getState().token) {
      return;
    }
    if (res.status === 401) {
      useAuthStore.getState().markUnauthorized();
    } else if (res.ok) {
      useAuthStore.getState().markAuthorized('');
    }
  } catch {
    // 网络暂时不可达时不误判为 401，保留在应用内等待重连
  }
}

export interface AuthState {
  token: string;
  authRequired: boolean;
  authChecked: boolean;
  /** 服务端鉴权模式：unknown=尚未探测，open=本地免鉴权，token=已开启令牌校验 */
  authMode: AuthMode;
  setToken: (token: string) => void;
  clearToken: (options?: { requireAuth?: boolean }) => void;
  markUnauthorized: () => void;
  markAuthorized: (usedToken?: string) => void;
}

/**
 * 全局访问令牌与鉴权状态管理。
 * 本地免鉴权模式下，无 Token 请求成功即自动标记 authMode='open' 且 authRequired=false；
 * 更换或清除 Token 时触发回调清空并释放受鉴权图片缓存，同时区分免鉴权模式避免误踢回 AuthGate。
 */
export const useAuthStore = create<AuthState>((set, get) => ({
  token: readStoredToken(),
  authRequired: false,
  authChecked: false,
  authMode: 'unknown',

  setToken: (rawToken: string) => {
    const prevToken = get().token;
    const cleaned = rawToken.trim();
    writeStoredToken(cleaned);
    notifyTokenChanged(cleaned, prevToken);
    set((state) => ({
      token: cleaned,
      authRequired: false,
      authChecked: true,
      authMode: cleaned
        ? state.authMode === 'open'
          ? 'open'
          : 'token'
        : 'open',
    }));
  },

  clearToken: (options) => {
    const { token: prevToken, authMode } = get();
    writeStoredToken('');
    notifyTokenChanged('', prevToken);

    // 显式指定或已知免鉴权模式时直接生效，绝不误踢回 AuthGate
    if (options?.requireAuth === false || authMode === 'open') {
      set({
        token: '',
        authRequired: false,
        authChecked: true,
        authMode: authMode === 'open' ? 'open' : 'unknown',
      });
      return;
    }

    if (options?.requireAuth === true) {
      set({
        token: '',
        authRequired: true,
        authChecked: true,
        authMode: 'token',
      });
      return;
    }

    // 未知服务端是否开启鉴权时先清空令牌并轻探测一次，401 才切入 AuthGate
    set({
      token: '',
      authRequired: false,
      authChecked: false,
      authMode: 'unknown',
    });
    void probeServerRequiresAuth();
  },

  markUnauthorized: () => {
    set({
      authRequired: true,
      authChecked: true,
      authMode: 'token',
    });
  },

  markAuthorized: (usedToken?: string) => {
    set((state) => {
      const effectiveToken = usedToken !== undefined ? usedToken : state.token;
      const nextMode: AuthMode =
        !effectiveToken
          ? 'open'
          : state.authMode === 'unknown'
            ? 'token'
            : state.authMode;

      if (
        state.authChecked &&
        !state.authRequired &&
        state.authMode === nextMode
      ) {
        return state;
      }
      return {
        authRequired: false,
        authChecked: true,
        authMode: nextMode,
      };
    });
  },
}));
