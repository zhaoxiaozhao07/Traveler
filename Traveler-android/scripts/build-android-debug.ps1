# Traveler Android Debug APK 一键构建脚本（Windows）
# 说明：
# 1. 自动配置 Android Studio JBR (Java 21)、Android SDK 与 Gradle JDK 17 Toolchain；
# 2. 通过 Windows subst 将项目根目录临时映射为短盘符，彻底规避 RN New Architecture CMake/Ninja 260 字符路径上限；
# 3. 支持可选 -Prebuild 参数在编译前重新执行 expo prebuild --platform android --clean。

param(
  [switch]$Prebuild,
  [string]$Architectures = ""
)

$ErrorActionPreference = "Stop"

$projectDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$javaHome = "D:\Program Files\Android\Android Studio\jbr"
$androidSdk = "C:\Users\zz710\AppData\Local\Android\Sdk"
$jdk17Dir = (Get-ChildItem "$env:USERPROFILE\.gradle\jdks" -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "jdk-17*" } | Select-Object -First 1).FullName

if (-not (Test-Path "$javaHome\bin\java.exe")) {
  throw "未找到 Android Studio JBR (Java 21)：$javaHome"
}
if (-not (Test-Path $androidSdk)) {
  throw "未找到 Android SDK：$androidSdk"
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

  $gradleArgs = @("assembleDebug", "--console=plain", "--no-daemon")
  if ($jdk17Dir) {
    $gradleArgs += "-Porg.gradle.java.installations.paths=$jdk17Dir"
    $gradleArgs += "-Dorg.gradle.java.installations.paths=$jdk17Dir"
    $gradleArgs += "-Dorg.gradle.java.installations.auto-download=false"
  }
  if ($Architectures) {
    $gradleArgs += "-PreactNativeArchitectures=$Architectures"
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

$apkPath = Join-Path $projectDir "android\app\build\outputs\apk\debug\app-debug.apk"
if (-not (Test-Path $apkPath)) {
  throw "构建未产出预期 APK：$apkPath"
}

$apkSizeMb = [math]::Round((Get-Item $apkPath).Length / 1MB, 2)
Write-Host "[Traveler] Debug APK 构建成功：$apkPath ($apkSizeMb MB)"
