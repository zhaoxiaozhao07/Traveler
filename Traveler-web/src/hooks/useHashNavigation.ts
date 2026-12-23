import { useEffect, useRef } from 'react';
import { useUIStore, type ActiveView } from '@/stores/useUIStore';

const VIEW_TO_HASH_SEGMENT: Record<Exclude<ActiveView, 'chat'>, string> = {
  architect: 'architect',
  cardGallery: 'card-gallery',
  media: 'media',
  scheduler: 'scheduler',
  capabilities: 'capabilities',
};

const HASH_SEGMENT_TO_VIEW: Record<string, Exclude<ActiveView, 'chat'>> = {
  architect: 'architect',
  'card-gallery': 'cardGallery',
  cardGallery: 'cardGallery',
  media: 'media',
  scheduler: 'scheduler',
  capabilities: 'capabilities',
};

export interface ParsedHashRoute {
  view: ActiveView;
  cardId: string | null;
}

/**
 * 解析当前 URL Hash 为视图与角色卡 ID。
 * 支持格式：
 * - `#/chat/<cardId>` 或 `#/chat`
 * - `#/architect` | `#/card-gallery` | `#/media` | `#/scheduler` | `#/capabilities`
 */
export function parseHashRoute(hash: string): ParsedHashRoute | null {
  const cleaned = hash.replace(/^#\/?/, '').trim();
  if (!cleaned) {
    return null;
  }
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length === 0) {
    return null;
  }
  const [first, second] = segments;
  if (first === 'chat') {
    const decodedCardId = second ? decodeURIComponent(second) : null;
    return {
      view: 'chat',
      cardId: decodedCardId || null,
    };
  }
  const mappedView = HASH_SEGMENT_TO_VIEW[first];
  if (mappedView) {
    return {
      view: mappedView,
      cardId: null,
    };
  }
  return null;
}

/**
 * 根据当前视图与活跃角色卡生成标准化 Hash 字符串。
 */
export function buildHashRoute(
  view: ActiveView,
  cardId: string | null,
): string {
  if (view === 'chat') {
    return cardId ? `#/chat/${encodeURIComponent(cardId)}` : '#/chat';
  }
  return `#/${VIEW_TO_HASH_SEGMENT[view]}`;
}

/**
 * 轻量 URL Hash 路由双向同步：
 * - 首次挂载时从 URL Hash 恢复所在视图与角色卡，刷新不再丢失位置；
 * - 状态变更时同步写入 URL Hash，使浏览器前进/后退可自然在视图与角色卡间回溯；
 * - 不修改 pathname，完全兼容后端同源静态托管与反向代理。
 */
export function useHashNavigation(): void {
  const activeView = useUIStore((s) => s.activeView);
  const activeCardId = useUIStore((s) => s.activeCardId);
  const initializedRef = useRef(false);
  const applyingFromHashRef = useRef(false);

  // 1. 首次挂载时读取初始 Hash 恢复视图与卡片，并订阅 hashchange 响应浏览器前进/后退
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const applyCurrentHash = () => {
      const parsed = parseHashRoute(window.location.hash);
      if (!parsed) {
        return;
      }
      const store = useUIStore.getState();
      applyingFromHashRef.current = true;
      try {
        if (parsed.view === 'chat') {
          if (parsed.cardId && parsed.cardId !== store.activeCardId) {
            store.selectCard(parsed.cardId);
          } else if (store.activeView !== 'chat') {
            store.setActiveView('chat');
          }
        } else if (store.activeView !== parsed.view) {
          store.setActiveView(parsed.view);
        }
      } finally {
        window.requestAnimationFrame(() => {
          applyingFromHashRef.current = false;
        });
      }
    };

    applyCurrentHash();
    initializedRef.current = true;

    window.addEventListener('hashchange', applyCurrentHash);
    return () => {
      window.removeEventListener('hashchange', applyCurrentHash);
    };
  }, []);

  // 2. Store 导航态变化时同步更新 URL Hash
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      !initializedRef.current ||
      applyingFromHashRef.current
    ) {
      return;
    }
    const nextHash = buildHashRoute(activeView, activeCardId);
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
  }, [activeView, activeCardId]);
}
