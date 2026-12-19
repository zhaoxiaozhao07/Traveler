// 必须在所有加密与业务模块之前加载，确保 Hermes 全局 crypto.getRandomValues 可用（供 @noble/* 使用）
import 'react-native-get-random-values';
import 'react-native-gesture-handler';
import 'expo-router/entry';
