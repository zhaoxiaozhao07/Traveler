import React, { useEffect } from 'react';
import { Platform, StatusBar as RNStatusBar } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as SystemUI from 'expo-system-ui';
import { useTheme } from './ThemeProvider';

type EdgeToEdgeSystemBarsComponent = React.ComponentType<{
  style?: {
    statusBar?: 'light' | 'dark' | 'auto' | 'inverted';
    navigationBar?: 'light' | 'dark' | 'auto' | 'inverted';
  };
}>;

let cachedEdgeToEdgeSystemBars: EdgeToEdgeSystemBarsComponent | null | undefined;

function getEdgeToEdgeSystemBars(): EdgeToEdgeSystemBarsComponent | null {
  if (cachedEdgeToEdgeSystemBars !== undefined) {
    return cachedEdgeToEdgeSystemBars;
  }
  try {
    // Expo SDK 53 启用 edgeToEdgeEnabled 时内置 react-native-edge-to-edge，可同时控制状态栏与底部导航栏图标反色
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('react-native-edge-to-edge') as {
      SystemBars?: EdgeToEdgeSystemBarsComponent;
    };
    cachedEdgeToEdgeSystemBars = mod?.SystemBars ?? null;
  } catch {
    cachedEdgeToEdgeSystemBars = null;
  }
  return cachedEdgeToEdgeSystemBars;
}

/**
 * Android Edge-to-Edge 沉浸式状态栏与底部导航栏管理器。
 * 根据当前主题明暗态同步顶部状态栏与底部三键/手势导航栏图标反色，以及原生窗口根背景色，杜绝转场异色底边。
 */
export function SystemBarsManager() {
  const { isDark, colors } = useTheme();
  const barStyle = isDark ? 'light' : 'dark';
  const EdgeToEdgeSystemBars = getEdgeToEdgeSystemBars();

  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(colors.background).catch(() => {});

    if (Platform.OS === 'android') {
      RNStatusBar.setTranslucent(true);
      RNStatusBar.setBackgroundColor('transparent', false);
      RNStatusBar.setBarStyle(isDark ? 'light-content' : 'dark-content', true);
    }
  }, [colors.background, isDark]);

  return (
    <>
      {EdgeToEdgeSystemBars ? (
        <EdgeToEdgeSystemBars
          style={{
            statusBar: barStyle,
            navigationBar: barStyle,
          }}
        />
      ) : null}
      <StatusBar style={barStyle} backgroundColor="transparent" translucent />
    </>
  );
}
