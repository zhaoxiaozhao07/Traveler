/**
 * 受鉴权媒体与构建师候选头像的本地应用私有缓存管理器。
 * - 按规范化缓存命名空间（支持同后端 Direct <-> Relay 通过 sync_epoch 判同无缝复用，不同后端严格隔离）；
 * - 并发去重采用引用计数 + 独立内部 AbortController，单个组件卸载绝不误伤仍在屏幕上的共享下载（消除取消传染）；
 * - 支持 forceRefresh 独立任务隔离、磁盘配额 LRU 自动清理与缓存体积统计；
 * - 全链路仅通过 transportManager.downloadToFile 落盘，自动透明适配 Direct 与 Relay 模式。
 */

import { sha256 } from '@noble/hashes/sha2';
import { getMediaUrl } from '@/api/endpoints';
import { kvStorage } from '@/lib/storage';
import { transportManager } from '@/transport/TransportManager';
import { bytesToHex, utf8ToBytes } from '@/transport/crypto/primitives';
import {
  deletePathIfExists,
  ensureDirectory,
  getCacheDirectoryUri,
  getExistingFileSize,
} from '@/transport/fileAdapter';

const MEDIA_CACHE_SUBDIR = 'traveler-media';
const CACHE_INDEX_STORAGE_KEY = 'traveler:media_cache:lru_index';
const MAX_CACHE_BYTES = 150 * 1024 * 1024; // 150 MiB 上限
const MAX_CACHE_FILES = 400;
const MAX_MEMORY_URI_HITS = 500;

interface CacheIndexEntry {
  uri: string;
  namespace: string;
  sizeBytes: number;
  lastAccessAt: number;
}

interface InFlightDownload {
  promise: Promise<string>;
  controller: AbortController;
  subscribers: number;
  version: number;
}

/** 短 SHA-256 哈希（16 位十六进制）用于目录与文件名隔离 */
function shortHash(input: string): string {
  const digest = sha256(utf8ToBytes(input));
  return bytesToHex(digest.subarray(0, 8));
}

function resolveNamespace(serverIdentityKey?: string): string {
  return transportManager.getMediaCacheNamespace(serverIdentityKey);
}

function getServerCacheDir(namespace: string): string {
  const base = getCacheDirectoryUri();
  const keyHash = shortHash(namespace || 'default');
  return `${base}${MEDIA_CACHE_SUBDIR}/${keyHash}/`;
}

function normalizeRelativePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) {
    return '';
  }
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function buildCacheFileUri(namespace: string, relativePath: string): string {
  const dir = getServerCacheDir(namespace);
  const pathHash = shortHash(relativePath);
  return `${dir}${pathHash}.bin`;
}

function createAbortError(): Error {
  const err = new Error('媒体下载已取消');
  err.name = 'AbortError';
  return err;
}

export interface MediaCacheFetchOptions {
  /** 跳过本地磁盘缓存强制重新下载 */
  forceRefresh?: boolean;
  /** 显式指定 server_identity_key（默认取 transportManager 当前活跃主机） */
  serverIdentityKey?: string;
  signal?: AbortSignal;
}

export interface MediaCacheStats {
  fileCount: number;
  totalBytes: number;
}

class TravelerMediaCache {
  private readonly inFlight = new Map<string, InFlightDownload>();
  /** 已确认落盘的同步内存命中表（flightKey -> localUri），用于避免 FlatList 复用重挂载时的首帧占位闪烁 */
  private readonly memoryUriCache = new Map<string, string>();
  private taskVersionSeq = 0;

  private rememberMemoryUri(flightKey: string, uri: string): void {
    if (!flightKey || !uri) {
      return;
    }
    // 维护简单 LRU 顺序：先删再插以置为最新
    if (this.memoryUriCache.has(flightKey)) {
      this.memoryUriCache.delete(flightKey);
    }
    this.memoryUriCache.set(flightKey, uri);
    if (this.memoryUriCache.size > MAX_MEMORY_URI_HITS) {
      const oldestKey = this.memoryUriCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.memoryUriCache.delete(oldestKey);
      }
    }
  }

  private forgetMemoryUriByTarget(targetUri: string): void {
    for (const [k, v] of this.memoryUriCache.entries()) {
      if (v === targetUri) {
        this.memoryUriCache.delete(k);
      }
    }
  }

  private readIndex(): Record<string, CacheIndexEntry> {
    return kvStorage.getJson<Record<string, CacheIndexEntry>>(CACHE_INDEX_STORAGE_KEY) ?? {};
  }

  private writeIndex(index: Record<string, CacheIndexEntry>): void {
    kvStorage.setJson(CACHE_INDEX_STORAGE_KEY, index);
  }

  private touchIndexEntry(uri: string, namespace: string, sizeBytes: number): void {
    const index = this.readIndex();
    index[uri] = {
      uri,
      namespace,
      sizeBytes: Math.max(0, sizeBytes),
      lastAccessAt: Date.now(),
    };
    this.writeIndex(index);
  }

  private removeIndexEntry(uri: string): void {
    const index = this.readIndex();
    if (uri in index) {
      delete index[uri];
      this.writeIndex(index);
    }
  }

  /**
   * 同步返回某相对路径对应的本地缓存目标 URI（不检查是否已存在）。
   */
  public resolveLocalUriForPath(
    relativePath: string,
    serverIdentityKey?: string,
  ): string {
    const cleanPath = normalizeRelativePath(relativePath);
    return buildCacheFileUri(resolveNamespace(serverIdentityKey), cleanPath);
  }

  /**
   * 同步查询已确认落盘的内存命中 URI（零 I/O，用于首帧直出消除重挂载闪烁）。
   */
  public peekMemoryCachedPathUri(
    relativePath: string,
    serverIdentityKey?: string,
  ): string | null {
    const cleanPath = normalizeRelativePath(relativePath);
    if (!cleanPath) {
      return null;
    }
    const namespace = resolveNamespace(serverIdentityKey);
    const flightKey = `${namespace}::${cleanPath}`;
    return this.memoryUriCache.get(flightKey) ?? null;
  }

  public peekMemoryCachedMediaUri(
    mediaId: string,
    serverIdentityKey?: string,
  ): string | null {
    if (!mediaId || !mediaId.trim()) {
      return null;
    }
    return this.peekMemoryCachedPathUri(
      getMediaUrl(mediaId.trim()),
      serverIdentityKey,
    );
  }

  /**
   * 若本地缓存已命中且非空，直接返回 localUri；否则返回 null（供通知图标等轻量读取）。
   */
  public async peekCachedPathUri(
    relativePath: string,
    serverIdentityKey?: string,
  ): Promise<string | null> {
    const cleanPath = normalizeRelativePath(relativePath);
    if (!cleanPath) {
      return null;
    }
    const namespace = resolveNamespace(serverIdentityKey);
    const targetUri = buildCacheFileUri(namespace, cleanPath);
    const flightKey = `${namespace}::${cleanPath}`;
    const size = await getExistingFileSize(targetUri);
    if (size !== null && size > 0) {
      this.touchIndexEntry(targetUri, namespace, size);
      this.rememberMemoryUri(flightKey, targetUri);
      return targetUri;
    }
    this.memoryUriCache.delete(flightKey);
    return null;
  }

  public async peekCachedMediaUri(
    mediaId: string,
    serverIdentityKey?: string,
  ): Promise<string | null> {
    if (!mediaId) {
      return null;
    }
    return this.peekCachedPathUri(getMediaUrl(mediaId), serverIdentityKey);
  }

  /**
   * 获取指定受鉴权后端相对路径（如 /api/v1/media/{id} 或 /api/v1/architect/avatar?v=1）的本地缓存文件 URI。
   * 命中磁盘直接返回；未命中时经 transportManager.downloadToFile 落盘并自动合并并发请求。
   */
  public async getCachedPathUri(
    relativePath: string,
    options: MediaCacheFetchOptions = {},
  ): Promise<string> {
    const cleanPath = normalizeRelativePath(relativePath);
    if (!cleanPath) {
      throw new Error('媒体资源相对路径不能为空');
    }
    if (options.signal?.aborted) {
      throw createAbortError();
    }

    const namespace = resolveNamespace(options.serverIdentityKey);
    const targetUri = buildCacheFileUri(namespace, cleanPath);
    const flightKey = `${namespace}::${cleanPath}`;

    // 先同步检查并复用在途任务（消除首个请求尚未完成磁盘检查的微任务窗口期并发竞态）
    let entry = options.forceRefresh ? undefined : this.inFlight.get(flightKey);
    if (!entry) {
      const controller = new AbortController();
      const version = ++this.taskVersionSeq;
      const forceRefresh = Boolean(options.forceRefresh);
      const promise = (async () => {
        if (!forceRefresh) {
          const existingSize = await getExistingFileSize(targetUri);
          if (existingSize !== null && existingSize > 0) {
            this.touchIndexEntry(targetUri, namespace, existingSize);
            this.rememberMemoryUri(flightKey, targetUri);
            return targetUri;
          }
          this.memoryUriCache.delete(flightKey);
        }
        await ensureDirectory(getServerCacheDir(namespace));
        const res = await transportManager.downloadToFile(cleanPath, targetUri, {
          signal: controller.signal,
        });
        this.touchIndexEntry(targetUri, namespace, res.sizeBytes);
        this.rememberMemoryUri(flightKey, targetUri);
        void this.pruneCacheIfNeeded();
        return targetUri;
      })();

      // 防止所有订阅者提前 abort 后，底层 promise 异步 reject 触发 UnhandledRejection
      void promise.catch(() => {});

      entry = {
        promise,
        controller,
        subscribers: 0,
        version,
      };
      this.inFlight.set(flightKey, entry);

      const trackedEntry = entry;
      void promise.finally(() => {
        const current = this.inFlight.get(flightKey);
        if (current && current.version === trackedEntry.version) {
          this.inFlight.delete(flightKey);
        }
      });
    }

    return this.attachSubscriber(entry, options.signal);
  }

  private attachSubscriber(
    entry: InFlightDownload,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    entry.subscribers += 1;

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const detach = () => {
        if (settled) {
          return false;
        }
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.subscribers = Math.max(0, entry.subscribers - 1);
        return true;
      };

      const onAbort = () => {
        if (!detach()) {
          return;
        }
        // 仅当全部并发订阅者均已取消时，才真正中止底层下载，避免取消传染
        if (entry.subscribers === 0) {
          entry.controller.abort();
        }
        reject(createAbortError());
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      entry.promise.then(
        (uri) => {
          if (detach()) {
            resolve(uri);
          }
        },
        (err) => {
          if (detach()) {
            reject(err);
          }
        },
      );
    });
  }

  /**
   * 通过 mediaId 获取本地磁盘缓存 URI。
   */
  public getCachedMediaUri(
    mediaId: string,
    options: MediaCacheFetchOptions = {},
  ): Promise<string> {
    if (!mediaId || !mediaId.trim()) {
      return Promise.reject(new Error('mediaId 不能为空'));
    }
    return this.getCachedPathUri(getMediaUrl(mediaId.trim()), options);
  }

  /**
   * 后台静默预热缓存（如头像或主动消息配图）。
   */
  public async prefetchMedia(mediaId: string): Promise<string | null> {
    try {
      return await this.getCachedMediaUri(mediaId);
    } catch {
      return null;
    }
  }

  /**
   * 逐出单个相对路径的磁盘缓存（例如构建师头像更新后）。
   */
  public async evictPath(
    relativePath: string,
    serverIdentityKey?: string,
  ): Promise<void> {
    const cleanPath = normalizeRelativePath(relativePath);
    if (!cleanPath) {
      return;
    }
    const namespace = resolveNamespace(serverIdentityKey);
    const targetUri = buildCacheFileUri(namespace, cleanPath);
    this.memoryUriCache.delete(`${namespace}::${cleanPath}`);
    this.removeIndexEntry(targetUri);
    await deletePathIfExists(targetUri);
  }

  /**
   * 按最近最少使用策略（LRU）自动淘汰超限缓存文件，防止长期使用导致磁盘无限增长。
   */
  public async pruneCacheIfNeeded(
    maxBytes = MAX_CACHE_BYTES,
    maxFiles = MAX_CACHE_FILES,
  ): Promise<number> {
    const index = this.readIndex();
    const entries = Object.values(index);
    let totalBytes = entries.reduce((sum, item) => sum + item.sizeBytes, 0);
    if (entries.length <= maxFiles && totalBytes <= maxBytes) {
      return 0;
    }

    entries.sort((a, b) => a.lastAccessAt - b.lastAccessAt);
    let removed = 0;
    let remainingCount = entries.length;
    for (const item of entries) {
      if (remainingCount <= maxFiles && totalBytes <= maxBytes) {
        break;
      }
      delete index[item.uri];
      this.forgetMemoryUriByTarget(item.uri);
      totalBytes = Math.max(0, totalBytes - item.sizeBytes);
      remainingCount -= 1;
      removed += 1;
      await deletePathIfExists(item.uri);
    }

    if (removed > 0) {
      this.writeIndex(index);
    }
    return removed;
  }

  /**
   * 查询本地媒体缓存文件数与估算总占用字节数。
   */
  public getCacheStats(serverIdentityKey?: string): MediaCacheStats {
    const index = this.readIndex();
    const namespaceFilter = serverIdentityKey ? resolveNamespace(serverIdentityKey) : null;
    let fileCount = 0;
    let totalBytes = 0;
    for (const item of Object.values(index)) {
      if (namespaceFilter && item.namespace !== namespaceFilter) {
        continue;
      }
      fileCount += 1;
      totalBytes += item.sizeBytes;
    }
    return { fileCount, totalBytes };
  }

  /**
   * 清理指定后端实例的媒体缓存目录；不传 serverIdentityKey 时清空全部后端的媒体缓存。
   */
  public async clearCache(serverIdentityKey?: string): Promise<void> {
    const index = this.readIndex();
    if (serverIdentityKey) {
      const namespace = resolveNamespace(serverIdentityKey);
      const keyPrefix = `${namespace}::`;
      for (const key of Array.from(this.memoryUriCache.keys())) {
        if (key.startsWith(keyPrefix)) {
          this.memoryUriCache.delete(key);
        }
      }
      for (const [uri, entry] of Object.entries(index)) {
        if (entry.namespace === namespace) {
          delete index[uri];
        }
      }
      this.writeIndex(index);
      await deletePathIfExists(getServerCacheDir(namespace));
      return;
    }
    this.memoryUriCache.clear();
    this.writeIndex({});
    await deletePathIfExists(`${getCacheDirectoryUri()}${MEDIA_CACHE_SUBDIR}/`);
  }
}

export const mediaCache = new TravelerMediaCache();
