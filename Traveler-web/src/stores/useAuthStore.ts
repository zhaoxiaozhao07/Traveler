import { create } from 'zustand';

const TOKEN_STORAGE_KEY = 'traveler.auth.token';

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

export interface AuthState {
  token: string;
  authRequired: boolean;
  authChecked: boolean;
  setToken: (token: string) => void;
  clearToken: () => void;
  markUnauthorized: () => void;
  markAuthorized: () => void;
}

/**
 * 全局访问令牌与鉴权状态管理。
 * 本地免鉴权模式下，首次 API 成功即自动标记 authChecked=true 且 authRequired=false；
 * 若遇到 401 或 WS 1008，则立即切换为 authRequired=true 并弹出 AuthGate。
 */
export const useAuthStore = create<AuthState>((set) => ({
  token: readStoredToken(),
  authRequired: false,
  authChecked: false,

  setToken: (rawToken: string) => {
    const cleaned = rawToken.trim();
    writeStoredToken(cleaned);
    set({
      token: cleaned,
      authRequired: false,
      authChecked: true,
    });
  },

  clearToken: () => {
    writeStoredToken('');
    set({
      token: '',
      authRequired: true,
      authChecked: true,
    });
  },

  markUnauthorized: () => {
    set({
      authRequired: true,
      authChecked: true,
    });
  },

  markAuthorized: () => {
    set((state) =>
      state.authChecked && !state.authRequired
        ? state
        : {
            authRequired: false,
            authChecked: true,
          },
    );
  },
}));
