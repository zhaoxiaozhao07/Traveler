# Traveler

单用户、多工作区、前后端分离式双 Agent（幕后导演 `BackAgent` + 前台演员 `MainAgent`）常驻型 Role Play 智能体系统。

## 仓库结构

```text
Traveler/
├── docs/                       # 架构规格书与全栈各端开发手册
├── Traveler-backend/           # Python 3.12 + FastAPI + SQLite WAL/FTS5 + uv + MCP 后端守护进程
├── Traveler-web/               # React 19 + TypeScript 5 + Vite 6 + Tailwind CSS v4 Web 前端
├── Traveler-relay/             # Go 1.23+ 单二进制零信任 WebSocket 中转服务 (兼容 paseo-relay v2)
└── Traveler-android/           # Expo SDK 53 + React Native 0.79 + TypeScript 安卓移动端（双模式直连 / Noise_NK 加密中转）
```

## 核心文档

- 后端工程规格书：[docs/多工作区多agent-rp-智能体后端工程规格书.md](docs/多工作区多agent-rp-智能体后端工程规格书.md)
- Web 前端开发手册：[docs/traveler-web-前端开发手册.md](docs/traveler-web-前端开发手册.md)
- 状态引擎与角色卡构建师开发计划书：[docs/traveler-状态引擎与角色卡构建师全栈开发计划书.md](docs/traveler-状态引擎与角色卡构建师全栈开发计划书.md)
- Relay 中转服务与传输层开发手册：[docs/traveler-relay-中转服务与传输层开发手册.md](docs/traveler-relay-中转服务与传输层开发手册.md)
- Android 移动端开发手册：[docs/traveler-android-移动端开发手册.md](docs/traveler-android-移动端开发手册.md)
- Monorepo 迁移执行手册：[docs/traveler-monorepo-迁移执行手册.md](docs/traveler-monorepo-迁移执行手册.md)

## 快速启动

### 1. 启动后端守护进程

```powershell
Set-Location Traveler-backend
uv sync --python 3.12
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000
```

### 2. 开发模式启动 Web 前端

```powershell
Set-Location Traveler-web
npm install
npm run dev
```

### 3. 生产构建与单端口同源托管

```powershell
Set-Location Traveler-web
npm run build
```

构建完成后静态资源位于 `Traveler-web/dist/`，直接启动 `Traveler-backend` 即可单端口同源访问。

### 4. 部署 Relay 远程中转服务（可选，供公网无 IP 移动端加密接入）

```bash
cd Traveler-relay
docker compose up -d --build
```

### 5. 启动与构建 Android 移动端

```powershell
Set-Location Traveler-android
npm install
# 开发模式（Metro）
npm run start
# 本地打包 Debug APK（自动规避 Windows 长路径）
npm run build:apk:debug
# 本地打包正式 Release APK（可选通过 TRAVELER_RELEASE_* 环境变量注入签名密钥库）
npm run build:apk:release
```

## 测试与质量检查

```powershell
# 后端代码检查与全量离线测试
Set-Location Traveler-backend
uv run ruff check app tests
uv run pytest

# 前端类型检查与生产构建
Set-Location ..\Traveler-web
npx tsc --noEmit
npm run build

# Relay 中转端静态检查与竞态测试
Set-Location ..\Traveler-relay
go vet ./...
go test -race -count=1 ./...

# Android 移动端类型检查与单元测试
Set-Location ..\Traveler-android
npm run typecheck
npm run test
```
