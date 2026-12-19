/**
 * 受鉴权媒体与构建师候选头像的本地应用私有缓存管理器。
 * - 按 server_identity_key 哈希隔离缓存目录，多后端切换绝不串图；
 * - 内置并发请求去重（in-flight map），避免同一头像/图片在列表中同时发起多次下载；
 * - 全链路仅通过 transportManager.downloadToFile 落盘，自动透明适配 Direct 与 Relay 模式。
 */

import { sha256 } from '@noble/hashes/sha2';
import { getMediaUrl } from '@/api/endpoints';
import { transportManager } from '@/transport/TransportManager';
import { bytesToHex, utf8ToBytes } from '@/transport/crypto/primitives';
import {
  deletePathIfExists,
  ensureDirectory,
  getCacheDirectoryUri,
  getExistingFileSize,
} from '@/transport/fileAdapter';

const MEDIA_CACHE_SUBDIR = 'traveler-media';

/** 短 SHA-256 哈希（16 位十六进制）用于目录与文件名隔离 */
function shortHash(input: string): string {
  const digest = sha256(utf8ToBytes(input));
  return bytesToHex(digest.subarray(0, 8));
}

function getServerCacheDir(serverIdentityKey: string): string {
  const base = getCacheDirectoryUri();
  const keyHash = shortHash(serverIdentityKey || 'default');
  return `${base}${MEDIA_CACHE_SUBDIR}/${keyHash}/`;
}

function normalizeRelativePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) {
    return '';
  }
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function buildCacheFileUri(serverIdentityKey: string, relativePath: string): string {
  const dir = getServerCacheDir(serverIdentityKey);
  const pathHash = shortHash(relativePath);
  return `${dir}${pathHash}.bin`;
}

export interface MediaCacheFetchOptions {
  /** 跳过本地磁盘缓存强制重新下载 */
  forceRefresh?: boolean;
  /** 显式指定 server_identity_key（默认取 transportManager 当前活跃主机） */
  serverIdentityKey?: string;
  signal?: AbortSignal;
}

class TravelerMediaCache {
  private readonly inFlight = new Map<string, Promise<string>>();

  /**
   * 同步返回某相对路径对应的本地缓存目标 URI（不检查是否已存在）。
   */
  public resolveLocalUriForPath(
    relativePath: string,
    serverIdentityKey: string = transportManager.getServerIdentityKey(),
  ): string {
    const cleanPath = normalizeRelativePath(relativePath);
    return buildCacheFileUri(serverIdentityKey, cleanPath);
  }

  /**
   * 若本地缓存已命中且非空，直接返回 localUri；否则返回 null（供通知图标等轻量读取）。
   */
  public async peekCachedPathUri(
    relativePath: string,
    serverIdentityKey: string = transportManager.getServerIdentityKey(),
  ): Promise<string | null> {
    const cleanPath = normalizeRelativePath(relativePath);
    if (!cleanPath) {
      return null;
    }
    const targetUri = buildCacheFileUri(serverIdentityKey, cleanPath);
    const size = await getExistingFileSize(targetUri);
    return size !== null && size > 0 ? targetUri : null;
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

    const serverKey =
      options.serverIdentityKey ?? transportManager.getServerIdentityKey();
    const targetUri = buildCacheFileUri(serverKey, cleanPath);
    const flightKey = `${serverKey}::${cleanPath}`;

    if (!options.forceRefresh) {
      const existingSize = await getExistingFileSize(targetUri);
      if (existingSize !== null && existingSize > 0) {
        return targetUri;
      }
    }

    const running = this.inFlight.get(flightKey);
    if (running) {
      return running;
    }

    const task = (async () => {
      await ensureDirectory(getServerCacheDir(serverKey));
      await transportManager.downloadToFile(cleanPath, targetUri, {
        signal: options.signal,
      });
      return targetUri;
    })();

    this.inFlight.set(flightKey, task);
    try {
      return await task;
    } finally {
      if (this.inFlight.get(flightKey) === task) {
        this.inFlight.delete(flightKey);
      }
    }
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
    serverIdentityKey: string = transportManager.getServerIdentityKey(),
  ): Promise<void> {
    const cleanPath = normalizeRelativePath(relativePath);
    if (!cleanPath) {
      return;
    }
    const targetUri = buildCacheFileUri(serverIdentityKey, cleanPath);
    await deletePathIfExists(targetUri);
  }

  /**
   * 清理指定后端实例的媒体缓存目录；不传 serverIdentityKey 时清空全部后端的媒体缓存。
   */
  public async clearCache(serverIdentityKey?: string): Promise<void> {
    if (serverIdentityKey) {
      await deletePathIfExists(getServerCacheDir(serverIdentityKey));
      return;
    }
    await deletePathIfExists(`${getCacheDirectoryUri()}${MEDIA_CACHE_SUBDIR}/`);
  }
}

export const mediaCache = new TravelerMediaCache();
