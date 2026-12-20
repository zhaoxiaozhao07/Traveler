# Traveler Android 正式签名目录说明

本目录用于存放 Traveler Android 端正式打包所需的签名资料与本地配置文件。

## 目录结构约定

- `traveler-release.keystore`（本地私有，已被 `.gitignore` 忽略）：Android 正式 Release 签名密钥库（PKCS12）。
- `keystore-generation-info.png`（本地私有，已被 `.gitignore` 忽略）：密钥生成参数截图备份，仅保存在本机。
- `signing.properties`（本地私有，已被 `.gitignore` 忽略）：本地 Gradle 自动加载的签名属性文件。
- `signing.properties.example`（已入库）：签名属性配置模板，不含任何真实口令。

## 使用方法

### 方式一：本地签名文件（推荐）

1. 将签名密钥文件放置于本目录并命名为 `traveler-release.keystore`。
2. 复制 `signing.properties.example` 为 `signing.properties`，填入真实 `storeFile`、`storePassword`、`keyAlias` 与 `keyPassword`。
3. 在 `Traveler-android/` 目录下执行打包命令：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File ./scripts/build-android-debug.ps1 -Prebuild -Release -Architectures arm64-v8a
```

### 方式二：环境变量注入（适用于 CI/CD）

构建时优先读取以下环境变量或 Gradle 属性（均非空时覆盖本地 `signing.properties`）：

- `TRAVELER_RELEASE_STORE_FILE`
- `TRAVELER_RELEASE_STORE_PASSWORD`
- `TRAVELER_RELEASE_KEY_ALIAS`
- `TRAVELER_RELEASE_KEY_PASSWORD`

## 安全注意事项

- 严禁将 `*.keystore`、`*.jks`、`signing.properties` 或包含密码的截图提交至任何 Git 仓库。
- 提交代码前建议使用 `git status` 与 `git check-ignore -v signing/traveler-release.keystore signing/signing.properties` 二次核验。
