const {
  withGradleProperties,
  withProjectBuildGradle,
  withSettingsGradle,
} = require('expo/config-plugins');

/**
 * Traveler Android 原生工程定制插件：
 * 1. 确保 reactNativeArchitectures 同时包含 x86_64（MuMu 模拟器）与 arm64-v8a（真机）；
 * 2. 调整 Gradle JVM 内存上限，防止 Windows 本地编译原生 C++ 与 Dex 时 OOM；
 * 3. 注入 @notifee/react-native 本地 Maven 仓库与国内镜像优先回退，保证构建稳定高速。
 */
function withTravelerAndroid(config) {
  config = withGradleProperties(config, (modConfig) => {
    const props = modConfig.modResults;

    const upsertProperty = (key, value) => {
      const existing = props.find(
        (item) => item.type === 'property' && item.key === key,
      );
      if (existing) {
        existing.value = value;
      } else {
        props.push({ type: 'property', key, value });
      }
    };

    // 同时编译 x86_64（适配 MuMu Android 15 模拟器）与 arm64-v8a（适配主流真机）
    upsertProperty('reactNativeArchitectures', 'x86_64,arm64-v8a');
    // 为 Windows 本地编译提供充足的堆与元空间
    upsertProperty('org.gradle.jvmargs', '-Xmx4096m -XX:MaxMetaspaceSize=1024m');
    // 启用新架构（Fabric / TurboModules）
    upsertProperty('newArchEnabled', 'true');
    // 锁定本机已预装的 NDK 27.0.12077973，避免 AGP 额外下载 1.2GB NDK 补丁版本
    upsertProperty('android.ndkVersion', '27.0.12077973');
    // 避免 Gradle 静默触发远程 JDK 自动下载
    upsertProperty('org.gradle.java.installations.auto-download', 'false');

    return modConfig;
  });

  config = withProjectBuildGradle(config, (modConfig) => {
    if (modConfig.modResults.language !== 'groovy') {
      return modConfig;
    }

    const mirrorRepos = [
      "maven { url 'https://maven.aliyun.com/repository/google' }",
      "maven { url 'https://maven.aliyun.com/repository/public' }",
    ].join('\n    ');

    const notifeeMavenSnippet =
      'maven { url "$rootDir/../node_modules/@notifee/react-native/android/libs" }';

    if (!modConfig.modResults.contents.includes('ndkVersion = "27.0.12077973"')) {
      modConfig.modResults.contents = modConfig.modResults.contents.replace(
        'apply plugin: "expo-root-project"',
        'ext {\n  ndkVersion = "27.0.12077973"\n}\n\napply plugin: "expo-root-project"',
      );
    }

    if (!modConfig.modResults.contents.includes('maven.aliyun.com/repository/google')) {
      modConfig.modResults.contents = modConfig.modResults.contents.replace(
        /buildscript\s*\{\s*repositories\s*\{/,
        (match) => `${match}\n    ${mirrorRepos}`,
      );
      modConfig.modResults.contents = modConfig.modResults.contents.replace(
        /allprojects\s*\{\s*repositories\s*\{/,
        (match) => `${match}\n    ${notifeeMavenSnippet}\n    ${mirrorRepos}`,
      );
    } else if (
      !modConfig.modResults.contents.includes('@notifee/react-native/android/libs')
    ) {
      modConfig.modResults.contents = modConfig.modResults.contents.replace(
        /allprojects\s*\{\s*repositories\s*\{/,
        (match) => `${match}\n    ${notifeeMavenSnippet}`,
      );
    }

    return modConfig;
  });

  config = withSettingsGradle(config, (modConfig) => {
    if (modConfig.modResults.language !== 'groovy') {
      return modConfig;
    }

    if (!modConfig.modResults.contents.includes('maven.aliyun.com/repository/gradle-plugin')) {
      const pluginRepos = [
        '  repositories {',
        "    maven { url 'https://maven.aliyun.com/repository/gradle-plugin' }",
        "    maven { url 'https://maven.aliyun.com/repository/google' }",
        "    maven { url 'https://maven.aliyun.com/repository/public' }",
        '    gradlePluginPortal()',
        '    google()',
        '    mavenCentral()',
        '  }',
      ].join('\n');

      modConfig.modResults.contents = modConfig.modResults.contents.replace(
        /pluginManagement\s*\{/,
        (match) => `${match}\n${pluginRepos}`,
      );
    }

    return modConfig;
  });

  return config;
}

module.exports = withTravelerAndroid;
