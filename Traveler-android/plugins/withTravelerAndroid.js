const {
  withAndroidManifest,
  withAppBuildGradle,
  withGradleProperties,
  withProjectBuildGradle,
  withSettingsGradle,
} = require('expo/config-plugins');

const DEFAULT_NDK_VERSION = process.env.TRAVELER_ANDROID_NDK_VERSION || '';
const DEFAULT_ARCHITECTURES =
  process.env.TRAVELER_ANDROID_ARCHITECTURES || 'x86_64,arm64-v8a';
const USE_CN_MIRROR = process.env.TRAVELER_USE_CN_MAVEN_MIRROR !== '0';

/**
 * Traveler Android 原生工程定制插件：
 * 1. 向 AndroidManifest.xml 注入 Notifee ForegroundService 的 dataSync 类型声明（适配 Android 14/15 API 34/35）；
 * 2. 支持通过环境变量灵活控制 ABI 架构、NDK 版本与 Maven 镜像源；
 * 3. 调整 Gradle JVM 内存上限，防止本地编译原生 C++ 与 Dex 时 OOM；
 * 4. 注入 @notifee/react-native 本地 Maven 仓库，确保原生构建稳定通过。
 */
function withTravelerAndroid(config) {
  config = withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults.manifest;
    if (!manifest.$) {
      manifest.$ = {};
    }
    manifest.$['xmlns:tools'] = 'http://schemas.android.com/tools';

    const application = manifest.application?.[0];
    if (application) {
      if (!Array.isArray(application.service)) {
        application.service = [];
      }
      const targetName = 'app.notifee.core.ForegroundService';
      const serviceNode = {
        $: {
          'android:name': targetName,
          'android:exported': 'false',
          'android:foregroundServiceType': 'dataSync',
          'tools:replace': 'android:foregroundServiceType',
        },
      };
      const existingIdx = application.service.findIndex(
        (item) => item?.$?.['android:name'] === targetName,
      );
      if (existingIdx >= 0) {
        application.service[existingIdx] = serviceNode;
      } else {
        application.service.push(serviceNode);
      }
    }

    return modConfig;
  });

  config = withAppBuildGradle(config, (modConfig) => {
    if (modConfig.modResults.language !== 'groovy') {
      return modConfig;
    }
    const contents = modConfig.modResults.contents;
    if (!contents.includes('TRAVELER_RELEASE_STORE_FILE')) {
      const releaseSigningSnippet = `
        release {
            def releaseStoreFile = findProperty('TRAVELER_RELEASE_STORE_FILE') ?: System.getenv('TRAVELER_RELEASE_STORE_FILE')
            def releaseStorePassword = findProperty('TRAVELER_RELEASE_STORE_PASSWORD') ?: System.getenv('TRAVELER_RELEASE_STORE_PASSWORD')
            def releaseKeyAlias = findProperty('TRAVELER_RELEASE_KEY_ALIAS') ?: System.getenv('TRAVELER_RELEASE_KEY_ALIAS')
            def releaseKeyPassword = findProperty('TRAVELER_RELEASE_KEY_PASSWORD') ?: System.getenv('TRAVELER_RELEASE_KEY_PASSWORD')
            def resolvedStoreFile = releaseStoreFile ? file(releaseStoreFile) : null

            def signingPropsFile = new File(rootDir.parentFile, 'signing/signing.properties')
            if ((!resolvedStoreFile || !releaseStorePassword || !releaseKeyAlias || !releaseKeyPassword) && signingPropsFile.exists()) {
                def signingProps = new java.util.Properties()
                signingPropsFile.withInputStream { stream -> signingProps.load(stream) }
                def propStoreFile = signingProps.getProperty('storeFile')?.trim()
                if (!resolvedStoreFile && propStoreFile) {
                    def candidate = new File(propStoreFile)
                    resolvedStoreFile = candidate.isAbsolute() ? candidate : new File(signingPropsFile.parentFile, propStoreFile)
                }
                releaseStorePassword = releaseStorePassword ?: signingProps.getProperty('storePassword')?.trim()
                releaseKeyAlias = releaseKeyAlias ?: signingProps.getProperty('keyAlias')?.trim()
                releaseKeyPassword = releaseKeyPassword ?: signingProps.getProperty('keyPassword')?.trim()
            }

            if (resolvedStoreFile && resolvedStoreFile.exists() && releaseStorePassword && releaseKeyAlias && releaseKeyPassword) {
                storeFile resolvedStoreFile
                storePassword releaseStorePassword
                keyAlias releaseKeyAlias
                keyPassword releaseKeyPassword
            } else {
                storeFile file('debug.keystore')
                storePassword 'android'
                keyAlias 'androiddebugkey'
                keyPassword 'android'
            }
        }`;
      modConfig.modResults.contents = contents
        .replace(
          /(signingConfigs\s*\{\s*debug\s*\{[\s\S]*?\}\s*)\}/,
          `$1${releaseSigningSnippet}\n    }`,
        )
        .replace(
          /(buildTypes\s*\{\s*debug\s*\{[\s\S]*?\}\s*release\s*\{[^{}]*?signingConfig\s+)signingConfigs\.debug/,
          '$1signingConfigs.release',
        );
    }
    return modConfig;
  });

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

    // 默认同时编译 x86_64（模拟器）与 arm64-v8a（真机），发布可通过环境变量仅编译 arm64-v8a
    upsertProperty('reactNativeArchitectures', DEFAULT_ARCHITECTURES);
    // 为本地编译提供充足的堆与元空间
    upsertProperty('org.gradle.jvmargs', '-Xmx4096m -XX:MaxMetaspaceSize=1024m');
    // 启用新架构（Fabric / TurboModules）
    upsertProperty('newArchEnabled', 'true');
    // 启用传统 jniLibs 打包（extractNativeLibs=true）：一方面压缩 .so 显著减小直装 APK 体积，另一方面确保纯 arm64-v8a 安装包在 x86_64 模拟器的 ARM 转译环境下能正确解压并加载 libreactnative.so
    upsertProperty('expo.useLegacyPackaging', 'true');
    // 若通过环境变量指定本机已装 NDK 版本，则锁定以跳过重复下载
    if (DEFAULT_NDK_VERSION) {
      upsertProperty('android.ndkVersion', DEFAULT_NDK_VERSION);
    }
    if (process.env.TRAVELER_DISABLE_GRADLE_JDK_DOWNLOAD === '1') {
      upsertProperty('org.gradle.java.installations.auto-download', 'false');
    }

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

    if (
      DEFAULT_NDK_VERSION &&
      !modConfig.modResults.contents.includes(`ndkVersion = "${DEFAULT_NDK_VERSION}"`)
    ) {
      modConfig.modResults.contents = modConfig.modResults.contents.replace(
        'apply plugin: "expo-root-project"',
        `ext {\n  ndkVersion = "${DEFAULT_NDK_VERSION}"\n}\n\napply plugin: "expo-root-project"`,
      );
    }

    if (
      USE_CN_MIRROR &&
      !modConfig.modResults.contents.includes('maven.aliyun.com/repository/google')
    ) {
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

    if (
      USE_CN_MIRROR &&
      !modConfig.modResults.contents.includes('maven.aliyun.com/repository/gradle-plugin')
    ) {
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
