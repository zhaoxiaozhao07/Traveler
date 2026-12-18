# Traveler

单用户、多工作区、前后端分离式双 Agent（幕后导演 `BackAgent` + 前台演员 `MainAgent`）常驻型 Role Play 智能体系统。

## 仓库结构

```text
Traveler/
├── docs/                       # 后端工程规格书、Web 前端开发手册与 Monorepo 迁移手册
├── Traveler-backend/           # Python 3.12 + FastAPI + SQLite WAL/FTS5 + uv + MCP 后端守护进程
└── Traveler-web/               # React 19 + TypeScript 5 + Vite 6 + Tailwind CSS v4 Web 前端
```

## 核心文档

- 后端工程规格书：[docs/多工作区多agent-rp-智能体后端工程规格书.md](docs/多工作区多agent-rp-智能体后端工程规格书.md)
- Web 前端开发手册：[docs/traveler-web-前端开发手册.md](docs/traveler-web-前端开发手册.md)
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
```
