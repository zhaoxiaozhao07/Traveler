// 必须在所有加密与业务模块之前加载，确保 Hermes 全局 crypto.getRandomValues 可用（供 @noble/* 使用）
import 'react-native-get-random-values';
import 'react-native-gesture-handler';
import { foregroundKeepAlive } from './src/background/ForegroundKeepAlive';

// 在入口顶层注册 Notifee 前台服务 Runner 与唯一的 onBackgroundEvent 处理器，确保后台/Headless 事件不丢失
foregroundKeepAlive.initialize();

import 'expo-router/entry';
