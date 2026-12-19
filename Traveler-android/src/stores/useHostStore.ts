/**
 * 多主机连接档案与安全凭证 Store（useHostStore）。
 * - 非敏感档案列表与当前 activeProfileId 通过 kvStorage（MMKV）同步持久化；
 * - 敏感凭据 authToken 与 relayAuthSecret 通过 expo-secure-store 存入 Android Keystore，
 *   在 Node/Vitest 或原生模块不可用环境下自动降级为内存 Map。
 */

import { create } from 'zustand';
import { mediaCache } from '@/api/mediaCache';
import type { WsConnectionStatus } from '@/api/types';
import { isKvStorageSynchronouslyReady, kvStorage } from '@/lib/storage';
import { generateUuid } from '@/lib/utils';
import { transportManager } from '@/transport/TransportManager';
import { isReactNativeRuntime } from '@/transport/fileAdapter';
import {
  getServerIdentityKey,
  type HostProfile,
  type HostProfileSecrets,
} from '@/transport/types';

const PROFILES_STORAGE_KEY = 'traveler:host:profiles';
const ACTIVE_PROFILE_STORAGE_KEY = 'traveler:host:active_profile_id';

interface SecureStoreLike {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

let cachedSecureStore: SecureStoreLike | null | undefined;
const memorySecretsFallback = new Map<string, string>();

function getSecureStore(): SecureStoreLike | null {
  if (cachedSecureStore !== undefined) {
    return cachedSecureStore;
  }
  if (!isReactNativeRuntime()) {
    cachedSecureStore = null;
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-secure-store') as SecureStoreLike;
    if (
      mod &&
      typeof mod.getItemAsync === 'function' &&
      typeof mod.setItemAsync === 'function' &&
      typeof mod.deleteItemAsync === 'function'
    ) {
      cachedSecureStore = mod;
      return cachedSecureStore;
    }
  } catch {
    // 忽略加载异常，回退内存态
  }
  cachedSecureStore = null;
  return null;
}

/** 构造符合 Android SecureStore 字符集规范（仅 [A-Za-z0-9._-]）的安全键名 */
function buildSecretKey(profileId: string, field: 'auth' | 'rsec'): string {
  const safeId = profileId.replace(/[^A-Za-z0-9._-]/g, '_');
  return `traveler.host.${safeId}.${field}`;
}

async function readSecretItem(key: string): Promise<string | undefined> {
  const store = getSecureStore();
  if (store) {
    try {
      const value = await store.getItemAsync(key);
      return value !== null && value !== '' ? value : undefined;
    } catch {
      return memorySecretsFallback.get(key);
    }
  }
  return memorySecretsFallback.get(key);
}

async function writeSecretItem(key: string, value: string | undefined): Promise<void> {
  const trimmed = (value ?? '').trim();
  const store = getSecureStore();
  if (!trimmed) {
    memorySecretsFallback.delete(key);
    if (store) {
      try {
        await store.deleteItemAsync(key);
      } catch {
        // 忽略删除异常
      }
    }
    return;
  }

  memorySecretsFallback.set(key, trimmed);
  if (store) {
    try {
      await store.setItemAsync(key, trimmed);
    } catch (err) {
      // 写入硬件 Keystore 失败时保留内存副本，避免当前会话中断，并输出告警便于诊断
      console.warn('[useHostStore] 写入 SecureStore 凭据失败，已回退内存态:', key, err);
    }
  }
}

export async function readHostSecrets(profileId: string): Promise<HostProfileSecrets> {
  const [authToken, relayAuthSecret] = await Promise.all([
    readSecretItem(buildSecretKey(profileId, 'auth')),
    readSecretItem(buildSecretKey(profileId, 'rsec')),
  ]);
  return { authToken, relayAuthSecret };
}

export async function writeHostSecrets(
  profileId: string,
  secrets: HostProfileSecrets,
): Promise<void> {
  const tasks: Array<Promise<void>> = [];
  if ('authToken' in secrets) {
    tasks.push(writeSecretItem(buildSecretKey(profileId, 'auth'), secrets.authToken));
  }
  if ('relayAuthSecret' in secrets) {
    tasks.push(
      writeSecretItem(
        buildSecretKey(profileId, 'rsec'),
        secrets.relayAuthSecret,
      ),
    );
  }
  await Promise.all(tasks);
}

export async function deleteHostSecrets(profileId: string): Promise<void> {
  await Promise.all([
    writeSecretItem(buildSecretKey(profileId, 'auth'), undefined),
    writeSecretItem(buildSecretKey(profileId, 'rsec'), undefined),
  ]);
}

function loadInitialProfiles(): HostProfile[] {
  const raw = kvStorage.getJson<HostProfile[]>(PROFILES_STORAGE_KEY);
  return Array.isArray(raw) ? raw : [];
}

function loadInitialActiveProfileId(profiles: HostProfile[]): string | null {
  const saved = kvStorage.getString(ACTIVE_PROFILE_STORAGE_KEY);
  if (saved && profiles.some((p) => p.id === saved)) {
    return saved;
  }
  return profiles[0]?.id ?? null;
}

function persistProfiles(profiles: HostProfile[], activeProfileId: string | null): void {
  kvStorage.setJson(PROFILES_STORAGE_KEY, profiles);
  if (activeProfileId) {
    kvStorage.setString(ACTIVE_PROFILE_STORAGE_KEY, activeProfileId);
  } else {
    kvStorage.delete(ACTIVE_PROFILE_STORAGE_KEY);
  }
}

export type CreateHostProfileInput = Omit<
  HostProfile,
  'id' | 'hasAuthToken' | 'hasRelayAuthSecret' | 'lastConnectedAt'
> & {
  id?: string;
};

export interface HostStoreState {
  profiles: HostProfile[];
  activeProfileId: string | null;
  connectionStatus: WsConnectionStatus;
  lastError: string | null;
  authError: string | null;
  isHydrated: boolean;

  /** 获取当前激活的 HostProfile */
  getActiveProfile: () => HostProfile | null;
  /** 获取当前激活档案的 server_identity_key */
  getActiveServerIdentityKey: () => string;

  /** 从同步 KV 重新加载档案列表并标记已水合 */
  hydrate: () => void;

  /** 新增主机档案并将敏感凭据安全写入 SecureStore */
  addProfile: (
    input: CreateHostProfileInput,
    secrets?: HostProfileSecrets,
    options?: { activate?: boolean },
  ) => Promise<HostProfile>;

  /** 更新已有主机档案及可选敏感凭据 */
  updateProfile: (
    profileId: string,
    patch: Partial<Omit<HostProfile, 'id'>>,
    secrets?: HostProfileSecrets,
  ) => Promise<HostProfile | null>;

  /** 删除主机档案并擦除对应 SecureStore 凭据 */
  removeProfile: (profileId: string) => Promise<void>;

  /** 切换当前选中的主机档案（若 autoConnect 为 true，则同时驱动 transportManager 切换并建连） */
  setActiveProfile: (
    profileId: string | null,
    options?: { autoConnect?: boolean },
  ) => Promise<void>;

  /** 激活当前 activeProfileId 对应的 transportManager 连接 */
  connectActiveProfile: () => Promise<void>;

  /** 异步读取指定档案的敏感凭据 */
  getProfileSecrets: (profileId: string) => Promise<HostProfileSecrets>;

  /** 异步更新指定档案的敏感凭据并同步刷新 hasAuthToken / hasRelayAuthSecret 标记 */
  setProfileSecrets: (
    profileId: string,
    secrets: HostProfileSecrets,
  ) => Promise<void>;

  markProfileConnected: (profileId: string) => void;
  setConnectionStatus: (status: WsConnectionStatus) => void;
  setLastError: (error: string | null) => void;
  setAuthError: (error: string | null) => void;
  clearErrors: () => void;
}

const initialProfiles = loadInitialProfiles();
const initialActiveId = loadInitialActiveProfileId(initialProfiles);

export const useHostStore = create<HostStoreState>((set, get) => ({
  profiles: initialProfiles,
  activeProfileId: initialActiveId,
  connectionStatus: 'disconnected',
  lastError: null,
  authError: null,
  isHydrated: isKvStorageSynchronouslyReady(),

  getActiveProfile: () => {
    const { profiles, activeProfileId } = get();
    if (!activeProfileId) {
      return null;
    }
    return profiles.find((p) => p.id === activeProfileId) ?? null;
  },

  getActiveServerIdentityKey: () => {
    return getServerIdentityKey(get().getActiveProfile());
  },

  hydrate: () => {
    const profiles = loadInitialProfiles();
    const activeProfileId = loadInitialActiveProfileId(profiles);
    set({
      profiles,
      activeProfileId,
      isHydrated: true,
    });
  },

  addProfile: async (input, secrets = {}, options = {}) => {
    const id = input.id?.trim() || generateUuid();
    const authToken = (secrets.authToken ?? '').trim();
    const relayAuthSecret = (secrets.relayAuthSecret ?? '').trim();

    await writeHostSecrets(id, {
      authToken,
      relayAuthSecret,
    });

    const created: HostProfile = {
      id,
      name: input.name.trim() || (input.mode === 'relay' ? '中转主机' : '直连主机'),
      mode: input.mode,
      directBaseUrl: input.directBaseUrl,
      relayEndpoint: input.relayEndpoint,
      relayServerId: input.relayServerId,
      daemonPublicKeyB64: input.daemonPublicKeyB64,
      minimumSecurity: input.minimumSecurity ?? 'protected',
      hasRelayAuthSecret: Boolean(relayAuthSecret),
      hasAuthToken: Boolean(authToken),
    };

    const prev = get();
    const nextProfiles = [...prev.profiles.filter((p) => p.id !== id), created];
    const shouldActivate =
      options.activate ?? (prev.activeProfileId === null || nextProfiles.length === 1);
    const nextActiveId = shouldActivate ? created.id : prev.activeProfileId;

    persistProfiles(nextProfiles, nextActiveId);
    set({
      profiles: nextProfiles,
      activeProfileId: nextActiveId,
      lastError: null,
      authError: null,
    });

    if (options.activate) {
      await transportManager.activateProfile(created, {
        authToken: authToken || undefined,
        relayAuthSecret: relayAuthSecret || undefined,
      });
    }

    return created;
  },

  updateProfile: async (profileId, patch, secrets) => {
    const prev = get();
    const existing = prev.profiles.find((p) => p.id === profileId);
    if (!existing) {
      return null;
    }

    let nextHasAuthToken = existing.hasAuthToken;
    let nextHasRelaySecret = Boolean(existing.hasRelayAuthSecret);

    if (secrets) {
      await writeHostSecrets(profileId, secrets);
      if ('authToken' in secrets) {
        nextHasAuthToken = Boolean((secrets.authToken ?? '').trim());
      }
      if ('relayAuthSecret' in secrets) {
        nextHasRelaySecret = Boolean((secrets.relayAuthSecret ?? '').trim());
      }
    }

    const updated: HostProfile = {
      ...existing,
      ...patch,
      id: existing.id,
      hasAuthToken: nextHasAuthToken,
      hasRelayAuthSecret: nextHasRelaySecret,
    };

    const nextProfiles = prev.profiles.map((p) =>
      p.id === profileId ? updated : p,
    );
    persistProfiles(nextProfiles, prev.activeProfileId);
    set({ profiles: nextProfiles });

    // 若修改的是当前活跃档案且传输层已激活该档案，则同步热重载底层连接
    if (
      prev.activeProfileId === profileId &&
      transportManager.getActiveProfile()?.id === profileId
    ) {
      const mergedSecrets = await readHostSecrets(profileId);
      await transportManager.activateProfile(updated, mergedSecrets);
    }

    return updated;
  },

  removeProfile: async (profileId) => {
    const prev = get();
    const removedProfile = prev.profiles.find((p) => p.id === profileId) ?? null;
    await deleteHostSecrets(profileId);
    const nextProfiles = prev.profiles.filter((p) => p.id !== profileId);
    const wasActive = prev.activeProfileId === profileId;
    const nextActiveId = wasActive
      ? (nextProfiles[0]?.id ?? null)
      : prev.activeProfileId;

    persistProfiles(nextProfiles, nextActiveId);
    set({
      profiles: nextProfiles,
      activeProfileId: nextActiveId,
      lastError: wasActive ? null : prev.lastError,
      authError: wasActive ? null : prev.authError,
    });

    // 若没有其他档案共享同一 serverIdentityKey，自动清理该主机磁盘媒体缓存避免孤儿文件堆积
    if (removedProfile) {
      const removedKey = getServerIdentityKey(removedProfile);
      const stillReferenced = nextProfiles.some(
        (p) => getServerIdentityKey(p) === removedKey,
      );
      if (!stillReferenced && removedKey && removedKey !== 'unconfigured') {
        void mediaCache.clearCache(removedKey).catch(() => {});
      }
    }

    if (wasActive) {
      if (nextActiveId) {
        const nextProfile = nextProfiles.find((p) => p.id === nextActiveId);
        if (nextProfile) {
          const nextSecrets = await readHostSecrets(nextProfile.id);
          await transportManager.activateProfile(nextProfile, nextSecrets, {
            autoConnect: false,
          });
        }
      } else {
        transportManager.deactivate();
      }
    }
  },

  setActiveProfile: async (profileId, options = {}) => {
    const prev = get();
    if (profileId === null) {
      persistProfiles(prev.profiles, null);
      set({
        activeProfileId: null,
        lastError: null,
        authError: null,
      });
      transportManager.deactivate();
      return;
    }

    const target = prev.profiles.find((p) => p.id === profileId);
    if (!target) {
      return;
    }

    persistProfiles(prev.profiles, target.id);
    set({
      activeProfileId: target.id,
      lastError: null,
      authError: null,
    });

    const secrets = await readHostSecrets(target.id);
    await transportManager.activateProfile(target, secrets, {
      autoConnect: options.autoConnect ?? true,
    });
  },

  connectActiveProfile: async () => {
    const active = get().getActiveProfile();
    if (!active) {
      return;
    }
    const secrets = await readHostSecrets(active.id);
    try {
      set({ lastError: null, authError: null });
      await transportManager.activateProfile(active, secrets, {
        autoConnect: true,
      });
      get().markProfileConnected(active.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '连接后端失败';
      set({ lastError: msg });
      throw err;
    }
  },

  getProfileSecrets: (profileId) => readHostSecrets(profileId),

  setProfileSecrets: async (profileId, secrets) => {
    await get().updateProfile(profileId, {}, secrets);
  },

  markProfileConnected: (profileId) => {
    const prev = get();
    const now = Date.now();
    let changed = false;
    const nextProfiles = prev.profiles.map((p) => {
      if (p.id === profileId) {
        changed = true;
        return { ...p, lastConnectedAt: now };
      }
      return p;
    });
    if (!changed) {
      return;
    }
    persistProfiles(nextProfiles, prev.activeProfileId);
    set({ profiles: nextProfiles, lastError: null, authError: null });
  },

  setConnectionStatus: (connectionStatus) => {
    if (get().connectionStatus === connectionStatus) {
      return;
    }
    set({ connectionStatus });
  },

  setLastError: (lastError) => {
    set({ lastError });
  },

  setAuthError: (authError) => {
    set({ authError, lastError: authError ?? get().lastError });
  },

  clearErrors: () => {
    set({ lastError: null, authError: null });
  },
}));
