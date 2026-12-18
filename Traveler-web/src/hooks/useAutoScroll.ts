import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';

export interface UseAutoScrollOptions {
  /** 判定为“处于底部附近”的像素阈值，默认 80px */
  threshold?: number;
  /** 当这些依赖变化且当前处于底部附近时自动贴底跟随 */
  deps?: readonly unknown[];
  /** 是否启用自动跟随（默认 true） */
  enabled?: boolean;
}

export interface UseAutoScrollReturn {
  containerRef: RefObject<HTMLDivElement | null>;
  isNearBottom: boolean;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
}

/**
 * 智能贴底滚动 Hook。
 * - 距底 < threshold(默认 80px) 时自动跟随最新流式内容；
 * - 内置 ResizeObserver 感知异步图片加载与折叠面板展开引发的内容撑高，防止被误推出贴底态；
 * - 用户主动上翻历史时绝不抢夺滚动条。
 */
export function useAutoScroll(
  options: UseAutoScrollOptions = {},
): UseAutoScrollReturn {
  const { threshold = 80, deps = [], enabled = true } = options;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const enabledRef = useRef(enabled);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const [isNearBottom, setIsNearBottom] = useState(true);

  enabledRef.current = enabled;

  const checkNearBottom = useCallback(() => {
    const el = containerRef.current;
    if (!el) {
      return true;
    }
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    return distance < threshold;
  }, [threshold]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const el = containerRef.current;
    if (!el) {
      return;
    }
    el.scrollTo({
      top: el.scrollHeight,
      behavior,
    });
    lastScrollTopRef.current = el.scrollHeight;
    lastScrollHeightRef.current = el.scrollHeight;
    isNearBottomRef.current = true;
    setIsNearBottom(true);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) {
      return;
    }

    lastScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;

    const onScroll = () => {
      const currentTop = el.scrollTop;
      const currentHeight = el.scrollHeight;
      const near = checkNearBottom();

      // 若并非用户主动向上滚动，而是下方异步图片撑高导致 scrollHeight 瞬增，继续维持贴底跟随
      const grewWithoutScrollUp =
        enabledRef.current &&
        isNearBottomRef.current &&
        currentHeight > lastScrollHeightRef.current &&
        currentTop >= lastScrollTopRef.current - 2;

      if (grewWithoutScrollUp && !near) {
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = el.scrollTop;
        lastScrollHeightRef.current = el.scrollHeight;
        return;
      }

      lastScrollTopRef.current = currentTop;
      lastScrollHeightRef.current = currentHeight;

      if (near !== isNearBottomRef.current) {
        isNearBottomRef.current = near;
        setIsNearBottom(near);
      }
    };

    onScroll();
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
    };
  }, [checkNearBottom]);

  // 监听滚动容器及其内部内容区尺寸变化（应对异步图片加载撑高与移动端视口变化）
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      return;
    }

    let rafId: number | null = null;
    const schedulePinToBottom = () => {
      if (!enabledRef.current || !isNearBottomRef.current) {
        return;
      }
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        const target = containerRef.current;
        if (target && enabledRef.current && isNearBottomRef.current) {
          target.scrollTop = target.scrollHeight;
          lastScrollTopRef.current = target.scrollTop;
          lastScrollHeightRef.current = target.scrollHeight;
        }
      });
    };

    const observer = new ResizeObserver(() => {
      const target = containerRef.current;
      if (!target) {
        return;
      }
      if (enabledRef.current && isNearBottomRef.current) {
        schedulePinToBottom();
      } else {
        lastScrollHeightRef.current = target.scrollHeight;
      }
    });

    observer.observe(el);
    const contentNode = el.firstElementChild;
    if (contentNode) {
      observer.observe(contentNode);
    }

    return () => {
      observer.disconnect();
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, []);

  useEffect(() => {
    if (!enabled || !isNearBottomRef.current) {
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      const el = containerRef.current;
      if (el && isNearBottomRef.current) {
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = el.scrollTop;
        lastScrollHeightRef.current = el.scrollHeight;
      }
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ...deps]);

  return {
    containerRef,
    isNearBottom,
    scrollToBottom,
  };
}
