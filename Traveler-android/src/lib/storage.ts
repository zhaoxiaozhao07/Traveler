/**
 * 统一同步 KV 存储封装层。
 * 运行时优先使用 react-native-mmkv 实现微秒级同步持久读写；
 * 在 Vitest/Node 测试环境或原生模块不可用时，自动降级为内存 Map（RN 侧附带 AsyncStorage 异步落盘）。
 */

export type StorageBackendKind = 'mmkv' | 'async-storage-cached' | 'memory';

export interface KvStorage {
  readonly backend: StorageBackendKind;
  getString(key: string): string | undefined;
  setString(key: string, value: string): void;
  getNumber(key: string): number | undefined;
  setNumber(key: string, value: number): void;
  getBoolean(key: string): boolean | undefined;
  setBoolean(key: string, value: boolean): void;
  getJson<T>(key: string): T | undefined;
  setJson(key: string, value: unknown): void;
  delete(key: string): void;
  contains(key: string): boolean;
  getAllKeys(): string[];
  clearAll(): void;
}

/** 适配 Zustand persist 中间件 createJSONStorage 的存储接口 */
export interface ZustandStateStorage {
  getItem: (name: string) => string | null;
  setItem: (name: string, value: string) => void;
  removeItem: (name: string) => void;
}

interface MmkvLike {
  getString(key: string): string | undefined;
  set(key: string, value: string | number | boolean): void;
  getNumber(key: string): number | undefined;
  getBoolean(key: string): boolean | undefined;
  delete(key: string): void;
  contains(key: string): boolean;
  getAllKeys(): string[];
  clearAll(): void;
}

interface AsyncStorageLike {
  getAllKeys(): Promise<readonly string[]>;
  multiGet(keys: readonly string[]): Promise<readonly [string, string | null][]>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  multiRemove(keys: readonly string[]): Promise<void>;
}

const ASYNC_FALLBACK_PREFIX = '__traveler_kv__:';

/** 判断当前是否处于 React Native 运行时 */
function isReactNativeRuntime(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.product === 'string' &&
    navigator.product === 'ReactNative'
  );
}

/** 尝试初始化原生 MMKV 实例；若在测试环境或原生不可用则返回 null */
function tryCreateMmkv(id: string): MmkvLike | null {
  if (!isReactNativeRuntime()) {
    return null;
  }
  try {
    // 延迟按需加载，避免在 Node/Vitest 环境中触发原生模块解析异常
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('react-native-mmkv') as {
      MMKV?: new (config?: { id?: string }) => MmkvLike;
    };
    if (mod && typeof mod.MMKV === 'function') {
      return new mod.MMKV({ id });
    }
  } catch (err) {
    console.warn('[storage] 原生 MMKV 初始化失败，降级至 AsyncStorage 缓存模式:', err);
    return null;
  }
  return null;
}

/** 尝试加载 AsyncStorage 供降级持久层使用 */
function tryLoadAsyncStorage(): AsyncStorageLike | null {
  if (!isReactNativeRuntime()) {
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@react-native-async-storage/async-storage') as {
      default?: AsyncStorageLike;
    };
    return mod?.default ?? null;
  } catch {
    return null;
  }
}

class MemoryFallbackStorage implements KvStorage {
  readonly backend: StorageBackendKind;
  private readonly store = new Map<string, string>();
  private readonly asyncStorage: AsyncStorageLike | null;

  constructor(asyncStorage: AsyncStorageLike | null) {
    this.asyncStorage = asyncStorage;
    this.backend = asyncStorage ? 'async-storage-cached' : 'memory';
  }

  async hydrate(): Promise<void> {
    if (!this.asyncStorage) {
      return;
    }
    try {
      const allKeys = await this.asyncStorage.getAllKeys();
      const targetKeys = allKeys.filter((k) => k.startsWith(ASYNC_FALLBACK_PREFIX));
      if (targetKeys.length === 0) {
        return;
      }
      const pairs = await this.asyncStorage.multiGet(targetKeys);
      for (const [rawKey, value] of pairs) {
        if (value !== null) {
          const cleanKey = rawKey.slice(ASYNC_FALLBACK_PREFIX.length);
          if (!this.store.has(cleanKey)) {
            this.store.set(cleanKey, value);
          }
        }
      }
    } catch {
      // 忽略预热读取异常，保留内存兜底
    }
  }

  getString(key: string): string | undefined {
    return this.store.get(key);
  }

  setString(key: string, value: string): void {
    this.store.set(key, value);
    if (this.asyncStorage) {
      void this.asyncStorage
        .setItem(`${ASYNC_FALLBACK_PREFIX}${key}`, value)
        .catch(() => {});
    }
  }

  getNumber(key: string): number | undefined {
    const raw = this.store.get(key);
    if (raw === undefined) {
      return undefined;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  setNumber(key: string, value: number): void {
    this.setString(key, String(value));
  }

  getBoolean(key: string): boolean | undefined {
    const raw = this.store.get(key);
    if (raw === 'true' || raw === '1') {
      return true;
    }
    if (raw === 'false' || raw === '0') {
      return false;
    }
    return undefined;
  }

  setBoolean(key: string, value: boolean): void {
    this.setString(key, value ? 'true' : 'false');
  }

  getJson<T>(key: string): T | undefined {
    const raw = this.getString(key);
    if (!raw) {
      return undefined;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  setJson(key: string, value: unknown): void {
    this.setString(key, JSON.stringify(value));
  }

  delete(key: string): void {
    this.store.delete(key);
    if (this.asyncStorage) {
      void this.asyncStorage
        .removeItem(`${ASYNC_FALLBACK_PREFIX}${key}`)
        .catch(() => {});
    }
  }

  contains(key: string): boolean {
    return this.store.has(key);
  }

  getAllKeys(): string[] {
    return Array.from(this.store.keys());
  }

  clearAll(): void {
    const existingKeys = Array.from(this.store.keys());
    this.store.clear();
    if (this.asyncStorage && existingKeys.length > 0) {
      void this.asyncStorage
        .multiRemove(existingKeys.map((k) => `${ASYNC_FALLBACK_PREFIX}${k}`))
        .catch(() => {});
    }
  }
}

class MmkvBackedStorage implements KvStorage {
  readonly backend: StorageBackendKind = 'mmkv';
  private readonly mmkv: MmkvLike;

  constructor(mmkv: MmkvLike) {
    this.mmkv = mmkv;
  }

  getString(key: string): string | undefined {
    return this.mmkv.getString(key);
  }

  setString(key: string, value: string): void {
    this.mmkv.set(key, value);
  }

  getNumber(key: string): number | undefined {
    return this.mmkv.getNumber(key);
  }

  setNumber(key: string, value: number): void {
    this.mmkv.set(key, value);
  }

  getBoolean(key: string): boolean | undefined {
    return this.mmkv.getBoolean(key);
  }

  setBoolean(key: string, value: boolean): void {
    this.mmkv.set(key, value);
  }

  getJson<T>(key: string): T | undefined {
    const raw = this.mmkv.getString(key);
    if (!raw) {
      return undefined;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  setJson(key: string, value: unknown): void {
    this.mmkv.set(key, JSON.stringify(value));
  }

  delete(key: string): void {
    this.mmkv.delete(key);
  }

  contains(key: string): boolean {
    return this.mmkv.contains(key);
  }

  getAllKeys(): string[] {
    return this.mmkv.getAllKeys();
  }

  clearAll(): void {
    this.mmkv.clearAll();
  }
}

const nativeMmkv = tryCreateMmkv('traveler-kv-default');
const fallbackStorage = nativeMmkv
  ? null
  : new MemoryFallbackStorage(tryLoadAsyncStorage());
let kvHydrated = nativeMmkv !== null || fallbackStorage?.backend !== 'async-storage-cached';

/** 全局统一同步 KV 存储实例 */
export const kvStorage: KvStorage = nativeMmkv
  ? new MmkvBackedStorage(nativeMmkv)
  : (fallbackStorage as MemoryFallbackStorage);

/**
 * 判断 KV 存储当前是否已完成同步就绪（原生 MMKV 与纯内存测试环境恒为 true；
 * 降级至 AsyncStorage 缓存模式时需等待 hydrateKvStorage() 完成）。
 */
export function isKvStorageSynchronouslyReady(): boolean {
  return kvHydrated;
}

/**
 * 在降级至 AsyncStorage 缓存模式时执行启动期数据预热；
 * 原生 MMKV 或纯内存测试环境下直接立即返回。
 */
export async function hydrateKvStorage(): Promise<void> {
  if (fallbackStorage) {
    await fallbackStorage.hydrate();
  }
  kvHydrated = true;
}

/**
 * 创建带命名空间前缀的隔离存储视图（用于按 server_identity_key 隔离多后端同步游标与缓存）。
 */
export function createScopedStorage(namespace: string): KvStorage {
  const safePrefix = `${namespace.trim() || 'default'}:`;
  const qualify = (key: string) => `${safePrefix}${key}`;

  return {
    get backend() {
      return kvStorage.backend;
    },
    getString(key: string) {
      return kvStorage.getString(qualify(key));
    },
    setString(key: string, value: string) {
      kvStorage.setString(qualify(key), value);
    },
    getNumber(key: string) {
      return kvStorage.getNumber(qualify(key));
    },
    setNumber(key: string, value: number) {
      kvStorage.setNumber(qualify(key), value);
    },
    getBoolean(key: string) {
      return kvStorage.getBoolean(qualify(key));
    },
    setBoolean(key: string, value: boolean) {
      kvStorage.setBoolean(qualify(key), value);
    },
    getJson<T>(key: string) {
      return kvStorage.getJson<T>(qualify(key));
    },
    setJson(key: string, value: unknown) {
      kvStorage.setJson(qualify(key), value);
    },
    delete(key: string) {
      kvStorage.delete(qualify(key));
    },
    contains(key: string) {
      return kvStorage.contains(qualify(key));
    },
    getAllKeys() {
      return kvStorage
        .getAllKeys()
        .filter((k) => k.startsWith(safePrefix))
        .map((k) => k.slice(safePrefix.length));
    },
    clearAll() {
      for (const k of this.getAllKeys()) {
        kvStorage.delete(qualify(k));
      }
    },
  };
}

/** 供 Zustand persist 中间件直接使用的同步 StateStorage 适配器 */
export const zustandKvStorage: ZustandStateStorage = {
  getItem: (name: string) => kvStorage.getString(name) ?? null,
  setItem: (name: string, value: string) => {
    kvStorage.setString(name, value);
  },
  removeItem: (name: string) => {
    kvStorage.delete(name);
  },
};
