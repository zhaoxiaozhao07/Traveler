import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  Appearance,
  useWindowDimensions,
  type ColorSchemeName,
} from 'react-native';
import { useUIStore } from '@/stores/useUIStore';
import {
  getTheme,
  lightTheme,
  type ResolvedTheme,
  type Theme,
  type ThemeMode,
} from './tokens';

export type BreakpointName = 'compact' | 'medium' | 'expanded';

export interface BreakpointInfo {
  width: number;
  height: number;
  breakpoint: BreakpointName;
  isTablet: boolean;
  isLandscape: boolean;
}

function resolveColorScheme(
  mode: ThemeMode,
  systemScheme: ColorSchemeName,
): ResolvedTheme {
  if (mode === 'system') {
    return systemScheme === 'dark' ? 'dark' : 'light';
  }
  return mode;
}

export interface ThemeContextValue {
  theme: Theme;
  mode: ThemeMode;
  resolvedMode: ResolvedTheme;
  isDark: boolean;
  setMode: (nextMode: ThemeMode) => void;
  toggleMode: () => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: lightTheme,
  mode: 'light',
  resolvedMode: 'light',
  isDark: false,
  setMode: () => {},
  toggleMode: () => {},
});

export interface ThemeProviderProps {
  children: React.ReactNode;
  /** 可选初始主题模式（主要用于测试或覆盖默认持久化读取） */
  initialMode?: ThemeMode;
}

/**
 * 全局主题上下文提供器：
 * - 以 useUIStore.theme 作为唯一单一数据源，杜绝双源状态不同步与反复双写；
 * - 支持 'light' | 'dark' | 'system' 三态切换与实时监听系统外观变化。
 */
export function ThemeProvider({ children, initialMode }: ThemeProviderProps) {
  const storeTheme = useUIStore((s) => s.theme);
  const setStoreTheme = useUIStore((s) => s.setTheme);
  const [overrideMode, setOverrideMode] = useState<ThemeMode | undefined>(
    initialMode,
  );
  const mode = overrideMode ?? storeTheme;

  const [systemScheme, setSystemScheme] = useState<ColorSchemeName>(() =>
    Appearance.getColorScheme(),
  );

  useEffect(() => {
    const subscription = Appearance.addChangeListener(({ colorScheme }) => {
      setSystemScheme(colorScheme);
    });
    return () => {
      subscription.remove();
    };
  }, []);

  const setMode = useCallback(
    (nextMode: ThemeMode) => {
      if (overrideMode !== undefined) {
        setOverrideMode(nextMode);
      }
      setStoreTheme(nextMode);
    },
    [overrideMode, setStoreTheme],
  );

  const resolvedMode = resolveColorScheme(mode, systemScheme);

  const toggleMode = useCallback(() => {
    const next: ThemeMode = resolvedMode === 'dark' ? 'light' : 'dark';
    setMode(next);
  }, [resolvedMode, setMode]);

  const value = useMemo<ThemeContextValue>(() => {
    const theme = getTheme(resolvedMode);
    return {
      theme,
      mode,
      resolvedMode,
      isDark: resolvedMode === 'dark',
      setMode,
      toggleMode,
    };
  }, [mode, resolvedMode, setMode, toggleMode]);

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

/** 获取当前生效的完整主题对象（含 colors、typography、radii、spacing、touchTarget） */
export function useTheme(): Theme {
  return useContext(ThemeContext).theme;
}

/** 获取并控制当前主题模式偏好（light / dark / system） */
export function useThemeMode() {
  const { mode, resolvedMode, isDark, setMode, toggleMode } =
    useContext(ThemeContext);
  return { mode, resolvedMode, isDark, setMode, toggleMode };
}

/**
 * 响应式自适应断点 Hook（对标 Material 3 / Unistyles 断点阶梯）：
 * - compact: < 600dp（常规竖屏手机）
 * - medium: 600dp ~ 839dp（大屏折叠屏 / 小尺寸平板）
 * - expanded: >= 840dp（横屏平板 / 桌面分屏）
 */
export function useBreakpoint(): BreakpointInfo {
  const { width, height } = useWindowDimensions();
  const breakpoint: BreakpointName =
    width >= 840 ? 'expanded' : width >= 600 ? 'medium' : 'compact';
  return {
    width,
    height,
    breakpoint,
    isTablet: width >= 600,
    isLandscape: width > height,
  };
}
