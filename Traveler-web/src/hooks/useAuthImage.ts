import { useCallback, useEffect, useState } from 'react';
import { apiFetchBlob } from '@/api/client';
import { getMediaUrl } from '@/api/endpoints';
import { useAuthStore } from '@/stores/useAuthStore';

interface BlobCacheEntry {
  blobUrl: string;
  refCount: number;
  lastUsedAt: number;
  revokeTimer: number | null;
}

// 最大缓存图片数量与释放宽限时间（避免 React StrictMode 与灯箱切换引发重复拉取或过早释放）
const MAX_CACHED_IMAGES = 120;
const REVOKE_GRACE_MS = 30_000;

const blobCache = new Map<string, BlobCacheEntry>();
const inflightRequests = new Map<string, Promise<string>>();

function isDirectUrl(src: string): boolean {
  return (
    src.startsWith('blob:') ||
    src.startsWith('data:') ||
    src.startsWith('http://') ||
    src.startsWith('https://')
  );
}

function buildCacheKey(url: string, token: string): string {
  return `${token ? `t:${token.length}:${token.slice(-6)}` : 'anon'}::${url}`;
}

function evictOverflowEntries(): void {
  if (blobCache.size <= MAX_CACHED_IMAGES) {
    return;
  }
  const unusedEntries = Array.from(blobCache.entries())
    .filter(([, entry]) => entry.refCount <= 0)
    .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);

  for (const [key, entry] of unusedEntries) {
    if (blobCache.size <= MAX_CACHED_IMAGES) {
      break;
    }
    if (entry.revokeTimer !== null) {
      window.clearTimeout(entry.revokeTimer);
    }
    URL.revokeObjectURL(entry.blobUrl);
    blobCache.delete(key);
  }
}

function retainEntry(key: string): BlobCacheEntry | null {
  const entry = blobCache.get(key);
  if (!entry) {
    return null;
  }
  if (entry.revokeTimer !== null) {
    window.clearTimeout(entry.revokeTimer);
    entry.revokeTimer = null;
  }
  entry.refCount += 1;
  entry.lastUsedAt = Date.now();
  return entry;
}

function releaseEntry(key: string): void {
  const entry = blobCache.get(key);
  if (!entry) {
    return;
  }
  entry.refCount = Math.max(0, entry.refCount - 1);
  entry.lastUsedAt = Date.now();

  if (entry.refCount === 0 && entry.revokeTimer === null) {
    entry.revokeTimer = window.setTimeout(() => {
      const latest = blobCache.get(key);
      if (latest && latest.refCount <= 0) {
        URL.revokeObjectURL(latest.blobUrl);
        blobCache.delete(key);
      }
    }, REVOKE_GRACE_MS);
  }
  evictOverflowEntries();
}

async function loadBlobUrl(url: string, key: string): Promise<string> {
  const cached = blobCache.get(key);
  if (cached) {
    cached.lastUsedAt = Date.now();
    return cached.blobUrl;
  }

  let promise = inflightRequests.get(key);
  if (!promise) {
    promise = apiFetchBlob(url)
      .then((blob) => {
        const blobUrl = URL.createObjectURL(blob);
        blobCache.set(key, {
          blobUrl,
          refCount: 0,
          lastUsedAt: Date.now(),
          revokeTimer: null,
        });
        evictOverflowEntries();
        return blobUrl;
      })
      .finally(() => {
        inflightRequests.delete(key);
      });
    inflightRequests.set(key, promise);
  }
  return promise;
}

/**
 * 触发下载受鉴权保护的媒体图片文件。
 */
export async function downloadAuthImage(
  source: { mediaId?: string; src?: string },
  filename?: string,
): Promise<void> {
  const targetUrl = source.mediaId
    ? getMediaUrl(source.mediaId)
    : source.src ?? '';
  if (!targetUrl) {
    return;
  }

  let href = targetUrl;
  let shouldRevoke = false;

  if (!targetUrl.startsWith('blob:') && !targetUrl.startsWith('data:')) {
    const blob = await apiFetchBlob(targetUrl);
    href = URL.createObjectURL(blob);
    shouldRevoke = true;
  }

  const link = document.createElement('a');
  link.href = href;
  link.download = filename || (source.mediaId ? `${source.mediaId}.png` : 'traveler-image.png');
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  if (shouldRevoke) {
    window.setTimeout(() => URL.revokeObjectURL(href), 2000);
  }
}

export interface UseAuthImageOptions {
  /** 优先使用 mediaId（自动拼接 /api/v1/media/{mediaId}） */
  mediaId?: string | null;
  /** 或直接传入 URL 路径（支持同源 /api/v1/media/... 以及 blob:/data: 透传） */
  src?: string | null;
  /** 是否禁用加载（如 media 状态仍为 pending 时） */
  disabled?: boolean;
}

export interface UseAuthImageReturn {
  src: string | null;
  isLoading: boolean;
  error: string | null;
  reload: () => void;
}

/**
 * 带 Bearer Token 鉴权的图片加载 Hook。
 * 自动通过 fetch 拉取图片转 Blob URL，内置内存缓存与引用计数延迟回收机制。
 */
export function useAuthImage(options: UseAuthImageOptions): UseAuthImageReturn {
  const { mediaId, src: rawSrc, disabled = false } = options;
  const token = useAuthStore((s) => s.token);
  const [reloadTick, setReloadTick] = useState(0);

  const resolvedTarget = disabled
    ? null
    : mediaId
      ? getMediaUrl(mediaId)
      : rawSrc || null;

  const isDirect = Boolean(resolvedTarget && isDirectUrl(resolvedTarget));

  const [blobSrc, setBlobSrc] = useState<string | null>(() => {
    if (!resolvedTarget) {
      return null;
    }
    if (isDirect) {
      return resolvedTarget;
    }
    const key = buildCacheKey(resolvedTarget, token);
    return blobCache.get(key)?.blobUrl ?? null;
  });
  const [isLoading, setIsLoading] = useState<boolean>(
    Boolean(resolvedTarget && !isDirect && !blobSrc),
  );
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    if (resolvedTarget && !isDirect) {
      const key = buildCacheKey(resolvedTarget, token);
      const existing = blobCache.get(key);
      if (existing && existing.refCount <= 1) {
        if (existing.revokeTimer !== null) {
          window.clearTimeout(existing.revokeTimer);
        }
        URL.revokeObjectURL(existing.blobUrl);
        blobCache.delete(key);
      }
    }
    setReloadTick((n) => n + 1);
  }, [isDirect, resolvedTarget, token]);

  useEffect(() => {
    if (!resolvedTarget) {
      setBlobSrc(null);
      setIsLoading(false);
      setError(null);
      return;
    }

    if (isDirect) {
      setBlobSrc(resolvedTarget);
      setIsLoading(false);
      setError(null);
      return;
    }

    const cacheKey = buildCacheKey(resolvedTarget, token);
    let cancelled = false;
    let retained = false;

    const existing = retainEntry(cacheKey);
    if (existing) {
      retained = true;
      setBlobSrc(existing.blobUrl);
      setIsLoading(false);
      setError(null);
      return () => {
        if (retained) {
          releaseEntry(cacheKey);
        }
      };
    }

    setIsLoading(true);
    setError(null);

    loadBlobUrl(resolvedTarget, cacheKey)
      .then((url) => {
        if (cancelled) {
          return;
        }
        retainEntry(cacheKey);
        retained = true;
        setBlobSrc(url);
        setIsLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) {
          return;
        }
        setBlobSrc(null);
        setIsLoading(false);
        setError(err instanceof Error ? err.message : '图片加载失败');
      });

    return () => {
      cancelled = true;
      if (retained) {
        releaseEntry(cacheKey);
      }
    };
  }, [isDirect, reloadTick, resolvedTarget, token]);

  return {
    src: blobSrc,
    isLoading,
    error,
    reload,
  };
}
