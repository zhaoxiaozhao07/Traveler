module.exports = function (api) {
  api.cache(true);
  return {
    presets: [
      [
        'babel-preset-expo',
        {
          // 转换现代 ESM 依赖（如 Zustand v5）中的 import.meta 语法，兼容 Hermes
          unstable_transformImportMeta: true,
        },
      ],
    ],
    plugins: [
      // Reanimated 插件必须位于插件列表末尾
      'react-native-reanimated/plugin',
    ],
  };
};
