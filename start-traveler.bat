@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion

set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
set "BACKEND_DIR=%ROOT_DIR%\Traveler-backend"
set "WEB_DIR=%ROOT_DIR%\Traveler-web"

echo ========================================================
echo   Traveler 一键启动脚本 (后端 + Web 端 / 局域网开放)
echo ========================================================
echo.

if not exist "%BACKEND_DIR%" (
    echo [错误] 未找到后端目录: %BACKEND_DIR%
    pause
    exit /b 1
)

if not exist "%WEB_DIR%" (
    echo [错误] 未找到前端目录: %WEB_DIR%
    pause
    exit /b 1
)

where uv >nul 2>&1
if errorlevel 1 (
    echo [错误] 未检测到 uv，请先安装 uv 并将其加入 PATH。
    pause
    exit /b 1
)

where npm >nul 2>&1
if errorlevel 1 (
    echo [错误] 未检测到 npm，请先安装 Node.js 并将其加入 PATH。
    pause
    exit /b 1
)

if not exist "%WEB_DIR%\node_modules" (
    echo [提示] 检测到 Traveler-web 尚未安装依赖，正在执行 npm install ...
    pushd "%WEB_DIR%"
    call npm install
    if errorlevel 1 (
        popd
        echo [错误] npm install 执行失败。
        pause
        exit /b 1
    )
    popd
)

netstat -ano | findstr /R /C:":8000 .*LISTENING" >nul 2>&1
if errorlevel 1 (
    echo [启动] 正在新窗口启动后端服务 0.0.0.0:8000 ...
    start "Traveler Backend 8000" /D "%BACKEND_DIR%" cmd /k "chcp 65001 >nul && uv run uvicorn app.main:app --host 0.0.0.0 --port 8000"
) else (
    echo [跳过] 端口 8000 已被占用，后端服务可能已在运行。
)

netstat -ano | findstr /R /C:":5173 .*LISTENING" >nul 2>&1
if errorlevel 1 (
    echo [启动] 正在新窗口启动 Web 前端服务 0.0.0.0:5173 ...
    start "Traveler Web 5173" /D "%WEB_DIR%" cmd /k "chcp 65001 >nul && npm run dev -- --host 0.0.0.0 --port 5173"
) else (
    echo [跳过] 端口 5173 已被占用，Web 前端服务可能已在运行。
)

set "LAN_IP="
for /f "usebackq delims=" %%I in (`powershell -NoProfile -Command "$ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notmatch 'vEthernet|WSL|Loopback|Tailscale|ZeroTier' -and $_.PrefixLength -lt 32 }; if ($ips) { ($ips | Select-Object -First 1 -ExpandProperty IPAddress) }"`) do set "LAN_IP=%%I"

echo.
echo ========================================================
echo   访问地址
echo ========================================================
echo   本机 Web 前端 : http://localhost:5173
echo   本机后端 API  : http://127.0.0.1:8000
if defined LAN_IP (
    echo   局域网 Web 端 : http://%LAN_IP%:5173
    echo   局域网后端 API: http://%LAN_IP%:8000
) else (
    echo   局域网地址    : 未自动识别，请运行 ipconfig 查看 WLAN IPv4
)
echo ========================================================
echo.
echo 提示: 关闭对应的新窗口即可停止前后端服务。
pause
