import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { Appearance, type ColorSchemeName } from 'react-native';
import { kvStorage } from '@/lib/storage';
import {
  getTheme,
  lightTheme,
  type ResolvedTheme,
  type Theme,
  type ThemeMode,
} from './tokens';

const THEME_MODE_STORAGE_KEY = 'traveler:theme_mode';

function isValidThemeMode(value: string | undefined): value is ThemeMode {
  return value === 'light' || value === 'dark' || value === 'system';
}

/** 启动首帧同步读取持久化主题偏好，默认明亮模式（Light First） */
function readPersistedThemeMode(): ThemeMode {
  const saved = kvStorage.getString(THEME_MODE_STORAGE_KEY);
  return isValidThemeMode(saved) ? saved : 'light';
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
 * - 首帧通过 kvStorage 同步读取偏好，切换无闪烁；
 * - 支持 'light' | 'dark' | 'system' 三态切换与实时监听系统外观变化。
 */
export function ThemeProvider({ children, initialMode }: ThemeProviderProps) {
  const [mode, setModeState] = useState<ThemeMode>(
    () => initialMode ?? readPersistedThemeMode(),
  );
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

  const setMode = useCallback((nextMode: ThemeMode) => {
    setModeState(nextMode);
    kvStorage.setString(THEME_MODE_STORAGE_KEY, nextMode);
  }, []);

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
