import React, { useEffect } from 'react';
import { Platform, StatusBar as RNStatusBar } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as SystemUI from 'expo-system-ui';
import { useTheme } from './ThemeProvider';

/**
 * Android Edge-to-Edge 沉浸式状态栏与导航栏管理器。
 * 根据当前主题明暗态同步状态栏图标反色与原生窗口根背景色，杜绝页面转场露出异色底边。
 */
export function SystemBarsManager() {
  const { isDark, colors } = useTheme();

  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(colors.background).catch(() => {});

    if (Platform.OS === 'android') {
      RNStatusBar.setTranslucent(true);
      RNStatusBar.setBackgroundColor('transparent', false);
      RNStatusBar.setBarStyle(isDark ? 'light-content' : 'dark-content', true);
    }
  }, [colors.background, isDark]);

  return (
    <StatusBar
      style={isDark ? 'light' : 'dark'}
      backgroundColor="transparent"
      translucent
    />
  );
}
