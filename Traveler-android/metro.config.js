const { getDefaultConfig } = require('expo/metro-config');

/** @type {import('expo/metro-config').MetroConfig} */
const config = getDefaultConfig(__dirname);

// 兼容 @noble/* 等纯 ESM 包的 exports 字段解析
config.resolver.unstable_enablePackageExports = true;

// 忽略原生构建临时目录，避免 Gradle 编译期间触发文件监视器 ENOENT
const existingBlockList = config.resolver.blockList;
const androidBuildIgnore = /[/\\]android[/\\](app[/\\](\.cxx|build)|build)[/\\].*/;
if (Array.isArray(existingBlockList)) {
  config.resolver.blockList = [...existingBlockList, androidBuildIgnore];
} else if (existingBlockList) {
  config.resolver.blockList = [existingBlockList, androidBuildIgnore];
} else {
  config.resolver.blockList = [androidBuildIgnore];
}

module.exports = config;
