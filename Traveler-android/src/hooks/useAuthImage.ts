/**
 * 受鉴权图片本地磁盘缓存加载 Hook（useAuthImage）。
 * 消费 mediaCache 按 server_identity_key 隔离拉取并缓存图片，支持 mediaId / 相对路径 / 直传本地 URI。
 */

import { useCallback, useEffect, useState } from 'react';
import { getMediaUrl } from '@/api/endpoints';
import { mediaCache } from '@/api/mediaCache';
import { useHostStore } from '@/stores/useHostStore';
import { getServerIdentityKey } from '@/transport/types';

export interface UseAuthImageParams {
  /** 已解析的本地 URI 或无需鉴权的直连 URI（如 file://、data:） */
  uri?: string | null;
  /** 受鉴权后端相对路径（如 /api/v1/media/{id} 或 /api/v1/architect/avatar?v=...） */
  path?: string | null;
  /** 媒体 ID 快捷标识 */
  mediaId?: string | null;
}

export interface UseAuthImageResult {
  localUri: string | null;
  loading: boolean;
  error: Error | null;
  /** 是否在挂载首帧即从同步内存命中表解析到缓存（用于跳过重挂载淡入闪烁） */
  fromMemoryCache: boolean;
  /** 当 forceRefresh 覆写同路径磁盘文件时递增，用于通知 expo-image 打破旧图缓存 */
  cacheKey: string | undefined;
  reload: (options?: { forceRefresh?: boolean }) => void;
}

function isDirectLocalUri(uri: string): boolean {
  const trimmed = uri.trim();
  return (
    trimmed.startsWith('file://') ||
    trimmed.startsWith('content://') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('asset://')
  );
}

function resolveInitialImageUri(
  params: UseAuthImageParams,
  serverIdentityKey: string,
): { uri: string | null; fromMemoryCache: boolean } {
  const trimmedUri = params.uri?.trim() || '';
  if (trimmedUri && isDirectLocalUri(trimmedUri)) {
    return { uri: trimmedUri, fromMemoryCache: true };
  }
  const trimmedMediaId = params.mediaId?.trim() || '';
  const trimmedPath = params.path?.trim() || '';
  let targetPath = '';
  if (trimmedMediaId) {
    targetPath = getMediaUrl(trimmedMediaId);
  } else if (trimmedPath) {
    targetPath = trimmedPath;
  } else if (trimmedUri.startsWith('/')) {
    targetPath = trimmedUri;
  } else if (trimmedUri) {
    return { uri: trimmedUri, fromMemoryCache: true };
  }
  if (!targetPath) {
    return { uri: null, fromMemoryCache: false };
  }
  const hit = mediaCache.peekMemoryCachedPathUri(targetPath, serverIdentityKey);
  return { uri: hit, fromMemoryCache: Boolean(hit) };
}

export function useAuthImage({
  uri,
  path,
  mediaId,
}: UseAuthImageParams): UseAuthImageResult {
  const activeProfile = useHostStore((s) =>
    s.activeProfileId
      ? s.profiles.find((p) => p.id === s.activeProfileId) ?? null
      : null,
  );
  const serverIdentityKey = getServerIdentityKey(activeProfile);

  const initialResolved = resolveInitialImageUri(
    { uri, path, mediaId },
    serverIdentityKey,
  );

  const [localUri, setLocalUri] = useState<string | null>(initialResolved.uri);
  const [fromMemoryCache, setFromMemoryCache] = useState<boolean>(
    initialResolved.fromMemoryCache,
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<Error | null>(null);
  const [reloadTick, setReloadTick] = useState<{ tick: number; force: boolean }>({
    tick: 0,
    force: false,
  });

  const reload = useCallback((options?: { forceRefresh?: boolean }) => {
    setReloadTick((prev) => ({
      tick: prev.tick + 1,
      force: Boolean(options?.forceRefresh),
    }));
  }, []);

  useEffect(() => {
    const trimmedUri = uri?.trim() || '';
    const trimmedMediaId = mediaId?.trim() || '';
    const trimmedPath = path?.trim() || '';

    // 1. 本地文件或 data URI 直接渲染，不走网络缓存
    if (trimmedUri && isDirectLocalUri(trimmedUri)) {
      setLocalUri(trimmedUri);
      setFromMemoryCache(true);
      setLoading(false);
      setError(null);
      return;
    }

    // 2. 推导需要经传输层鉴权下载的相对路径
    let targetPath = '';
    if (trimmedMediaId) {
      targetPath = getMediaUrl(trimmedMediaId);
    } else if (trimmedPath) {
      targetPath = trimmedPath;
    } else if (trimmedUri.startsWith('/')) {
      targetPath = trimmedUri;
    } else if (trimmedUri) {
      // 其他外部完整 URL 兜底透传
      setLocalUri(trimmedUri);
      setFromMemoryCache(true);
      setLoading(false);
      setError(null);
      return;
    }

    if (!targetPath) {
      setLocalUri(null);
      setFromMemoryCache(false);
      setLoading(false);
      setError(null);
      return;
    }

    // 3. 若未要求强制刷新且同步内存命中表已确认落盘，直接复用避免重挂载占位与网络抖动
    if (!reloadTick.force) {
      const memHit = mediaCache.peekMemoryCachedPathUri(
        targetPath,
        serverIdentityKey,
      );
      if (memHit) {
        setLocalUri(memHit);
        setFromMemoryCache(true);
        setLoading(false);
        setError(null);
        return;
      }
    }

    let cancelled = false;
    const controller = new AbortController();
    setFromMemoryCache(false);
    setLoading(true);
    setError(null);

    void mediaCache
      .getCachedPathUri(targetPath, {
        serverIdentityKey,
        forceRefresh: reloadTick.force,
        signal: controller.signal,
      })
      .then((resolvedUri) => {
        if (!cancelled) {
          setLocalUri(resolvedUri);
          setLoading(false);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLocalUri(null);
          setLoading(false);
          setError(err instanceof Error ? err : new Error(String(err)));
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [uri, path, mediaId, serverIdentityKey, reloadTick]);

  const cacheKey = localUri
    ? `${localUri}#v${reloadTick.tick}`
    : undefined;

  return { localUri, loading, error, fromMemoryCache, cacheKey, reload };
}
