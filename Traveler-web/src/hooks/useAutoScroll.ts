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
 * 距底 < threshold(默认 80px) 时自动跟随最新流式内容；用户主动上翻历史时绝不抢夺滚动条。
 */
export function useAutoScroll(
  options: UseAutoScrollOptions = {},
): UseAutoScrollReturn {
  const { threshold = 80, deps = [], enabled = true } = options;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const [isNearBottom, setIsNearBottom] = useState(true);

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
    isNearBottomRef.current = true;
    setIsNearBottom(true);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) {
      return;
    }

    const onScroll = () => {
      const near = checkNearBottom();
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

  useEffect(() => {
    if (!enabled || !isNearBottomRef.current) {
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      const el = containerRef.current;
      if (el && isNearBottomRef.current) {
        el.scrollTop = el.scrollHeight;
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
