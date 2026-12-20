# Traveler Android APK 一键构建脚本（Windows）
# 说明：
# 1. 自动从环境变量与常见安装路径探测 JDK (Java 17/21) 与 Android SDK，避免硬编码本机绝对路径；
# 2. 通过 Windows subst 将项目根目录临时映射为短盘符，彻底规避 RN New Architecture CMake/Ninja 260 字符路径上限；
# 3. 默认打包 Debug APK；传入 -Release 可一键打包 Release APK（优先读取环境变量 TRAVELER_RELEASE_*，其次自动加载 signing/signing.properties）。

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

# 自动锁定本机已安装的 NDK 版本与 JDK17，防止 prebuild 后触发重复下载
if (-not $env:TRAVELER_ANDROID_NDK_VERSION) {
  $ndkRoot = Join-Path $androidSdk "ndk"
  if (Test-Path $ndkRoot) {
    $installedNdks = Get-ChildItem $ndkRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
    $preferredNdk = ($installedNdks | Where-Object { $_.Name -like "27.*" } | Select-Object -First 1)
    if (-not $preferredNdk) {
      $preferredNdk = $installedNdks | Select-Object -First 1
    }
    if ($preferredNdk) {
      $env:TRAVELER_ANDROID_NDK_VERSION = $preferredNdk.Name
      Write-Host "[Traveler] 已自动锁定本机 NDK：$($preferredNdk.Name)"
    }
  }
}
if ($jdk17Dir -and -not $env:TRAVELER_DISABLE_GRADLE_JDK_DOWNLOAD) {
  $env:TRAVELER_DISABLE_GRADLE_JDK_DOWNLOAD = "1"
}
if ($Architectures) {
  $env:TRAVELER_ANDROID_ARCHITECTURES = $Architectures
} elseif ($Release -and -not $env:TRAVELER_ANDROID_ARCHITECTURES) {
  $env:TRAVELER_ANDROID_ARCHITECTURES = "arm64-v8a"
}

if ($Release) {
  $signingPropsPath = Join-Path $projectDir "signing\signing.properties"
  if ($env:TRAVELER_RELEASE_STORE_FILE) {
    Write-Host "[Traveler] Release 签名来源：环境变量 TRAVELER_RELEASE_*"
  } elseif (Test-Path $signingPropsPath) {
    Write-Host "[Traveler] Release 签名来源：本地配置 signing\signing.properties"
  } else {
    Write-Warning "[Traveler] 未检测到正式签名配置，将回退至 debug.keystore 签名"
  }
}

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
  # 仅在全量 prebuild 或检测到旧长路径/异盘符 .cxx 缓存时清理，同一短盘符下的增量构建直接复用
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
      $shouldClean = $Prebuild.IsPresent
      if (-not $shouldClean) {
        $metaFile = Get-ChildItem -LiteralPath $dir -Recurse -Filter "metadata_generation_command.txt" -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $metaFile) {
          $shouldClean = $true
        } else {
          $metaText = Get-Content -LiteralPath $metaFile.FullName -Raw -ErrorAction SilentlyContinue
          if (-not $metaText -or ($metaText -notmatch [regex]::Escape($driveLetter))) {
            $shouldClean = $true
          }
        }
      }
      if ($shouldClean) {
        Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
      }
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

if ($Release) {
  $appJsonPath = Join-Path $projectDir "app.json"
  $appVersion = "1.0.0"
  if (Test-Path $appJsonPath) {
    try {
      $appJson = Get-Content -LiteralPath $appJsonPath -Raw | ConvertFrom-Json
      if ($appJson.expo.version) {
        $appVersion = $appJson.expo.version
      }
    } catch {
      # 忽略版本读取异常，沿用默认版本号
    }
  }
  $archTag = if ($Architectures) { ($Architectures -replace ",", "-") } else { "arm64-v8a" }
  $namedApkPath = Join-Path (Split-Path $apkPath -Parent) "Traveler-v$appVersion-$archTag-release.apk"
  Copy-Item -LiteralPath $apkPath -Destination $namedApkPath -Force
  Write-Host "[Traveler] 已输出带标识安装包：$namedApkPath"

  # 自动调用 apksigner 核验 Release 证书主体，防止误签为 Android Debug 证书
  $apksigner = Get-ChildItem (Join-Path $androidSdk "build-tools") -Recurse -Filter "apksigner.bat" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
  if ($apksigner) {
    $certOut = & cmd /c "`"$($apksigner.FullName)`" verify --print-certs `"$namedApkPath`"" 2>&1
    if ($LASTEXITCODE -ne 0) {
      throw "Release APK 签名校验失败：$($certOut -join "`n")"
    }
    $dnLine = $certOut | Where-Object { $_ -match "Signer #1 certificate DN:" } | Select-Object -First 1
    $shaLine = $certOut | Where-Object { $_ -match "Signer #1 certificate SHA-256 digest:" } | Select-Object -First 1
    if ($dnLine) { Write-Host "[Traveler] $dnLine" }
    if ($shaLine) { Write-Host "[Traveler] $shaLine" }
  }
}
