# Traveler Android APK 一键构建脚本（Windows）
# 说明：
# 1. 自动从环境变量与常见安装路径探测 JDK (Java 17/21) 与 Android SDK，避免硬编码本机绝对路径；
# 2. 通过 Windows subst 将项目根目录临时映射为短盘符，彻底规避 RN New Architecture CMake/Ninja 260 字符路径上限；
# 3. 默认打包 Debug APK；传入 -Release 可一键打包 Release APK（配合 TRAVELER_RELEASE_* 环境变量启用正式签名）。

param(
  [switch]$Prebuild,
  [switch]$Release,
  [string]$Architectures = ""
)

$ErrorActionPreference = "Stop"

$projectDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

# 1. 自动探测 JAVA_HOME（优先环境变量，其次常见 Android Studio JBR 安装路径）
$javaCandidates = @(
  $env:JAVA_HOME,
  "C:\Program Files\Android\Android Studio\jbr",
  "D:\Program Files\Android\Android Studio\jbr",
  "$env:LOCALAPPDATA\Programs\Android Studio\jbr"
) | Where-Object { $_ -and (Test-Path "$_\bin\java.exe") }
$javaHome = $javaCandidates | Select-Object -First 1

# 2. 自动探测 Android SDK（优先 ANDROID_HOME / ANDROID_SDK_ROOT，其次 LOCALAPPDATA 默认目录）
$sdkCandidates = @(
  $env:ANDROID_HOME,
  $env:ANDROID_SDK_ROOT,
  "$env:LOCALAPPDATA\Android\Sdk"
) | Where-Object { $_ -and (Test-Path $_) }
$androidSdk = $sdkCandidates | Select-Object -First 1

$jdk17Dir = (Get-ChildItem "$env:USERPROFILE\.gradle\jdks" -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "jdk-17*" } | Select-Object -First 1).FullName

if (-not $javaHome) {
  throw "未找到可用 JDK（请设置 JAVA_HOME 或安装 Android Studio）"
}
if (-not $androidSdk) {
  throw "未找到 Android SDK（请设置 ANDROID_HOME 或安装至 %LOCALAPPDATA%\Android\Sdk）"
}

$env:JAVA_HOME = $javaHome
$env:PATH = "$javaHome\bin;$env:PATH"
$env:ANDROID_HOME = $androidSdk
$env:ANDROID_SDK_ROOT = $androidSdk
$env:CI = "1"

if ($Prebuild) {
  Write-Host "[Traveler] 正在执行 expo prebuild --platform android --clean ..."
  Push-Location $projectDir
  try {
    npx expo prebuild --platform android --clean
    if ($LASTEXITCODE -ne 0) {
      exit $LASTEXITCODE
    }
  } finally {
    Pop-Location
  }
}

# 挑选一个未占用的虚拟盘符以缩短 CMake/Ninja 路径
$driveLetter = $null
foreach ($candidate in @("T", "U", "V", "W", "X", "Y", "Z")) {
  if (-not (Test-Path "${candidate}:\")) {
    $driveLetter = "${candidate}:"
    break
  }
}
if (-not $driveLetter) {
  throw "未找到可用于临时挂载的空闲盘符（T-Z 均被占用）"
}

Write-Host "[Traveler] 临时挂载短盘符 $driveLetter -> $projectDir"
subst $driveLetter $projectDir
if ($LASTEXITCODE -ne 0) {
  throw "subst 挂载短盘符 $driveLetter 失败"
}

$buildTask = if ($Release) { "assembleRelease" } else { "assembleDebug" }

try {
  # 清理长路径下可能残留的 .cxx 缓存，避免 CMake 指向旧路径
  $cxxTargets = @(
    "$driveLetter\android\app\.cxx",
    "$driveLetter\node_modules\react-native-reanimated\android\.cxx",
    "$driveLetter\node_modules\react-native-mmkv\android\.cxx",
    "$driveLetter\node_modules\react-native-gesture-handler\android\.cxx",
    "$driveLetter\node_modules\react-native-screens\android\.cxx",
    "$driveLetter\node_modules\react-native-safe-area-context\android\.cxx",
    "$driveLetter\node_modules\react-native-keyboard-controller\android\.cxx",
    "$driveLetter\node_modules\react-native-svg\android\.cxx"
  )
  foreach ($dir in $cxxTargets) {
    if (Test-Path $dir) {
      Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  $gradleArgs = @($buildTask, "--console=plain", "--no-daemon")
  if ($jdk17Dir) {
    $gradleArgs += "-Porg.gradle.java.installations.paths=$jdk17Dir"
    $gradleArgs += "-Dorg.gradle.java.installations.paths=$jdk17Dir"
    $gradleArgs += "-Dorg.gradle.java.installations.auto-download=false"
  }
  if ($Architectures) {
    $gradleArgs += "-PreactNativeArchitectures=$Architectures"
  } elseif ($Release) {
    # Release 默认仅打主流真机 arm64-v8a 减小安装包体积
    $gradleArgs += "-PreactNativeArchitectures=arm64-v8a"
  }

  Push-Location "$driveLetter\android"
  try {
    Write-Host "[Traveler] 执行 Gradle 构建：.\gradlew.bat $($gradleArgs -join ' ')"
    & ".\gradlew.bat" @gradleArgs
    if ($LASTEXITCODE -ne 0) {
      exit $LASTEXITCODE
    }
  } finally {
    Pop-Location
  }
} finally {
  Write-Host "[Traveler] 卸载临时短盘符 $driveLetter"
  subst $driveLetter /D | Out-Null
}

$apkSubPath = if ($Release) {
  "android\app\build\outputs\apk\release\app-release.apk"
} else {
  "android\app\build\outputs\apk\debug\app-debug.apk"
}
$apkPath = Join-Path $projectDir $apkSubPath
if (-not (Test-Path $apkPath)) {
  throw "构建未产出预期 APK：$apkPath"
}

$apkSizeMb = [math]::Round((Get-Item $apkPath).Length / 1MB, 2)
Write-Host "[Traveler] APK 构建成功：$apkPath ($apkSizeMb MB)"
