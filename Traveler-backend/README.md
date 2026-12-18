# Traveler RP 后端守护进程（rp-daemon）

基于 Python 3.12+ / FastAPI / SQLite WAL+FTS5 / `uv` / MCP 构建的单用户、多工作区、双 Agent（导演 `BackAgent` + 演员 `MainAgent`）常驻型 RP 智能体后端服务。

完整设计规格见 [多工作区多agent-rp-智能体后端工程规格书.md](../docs/多工作区多agent-rp-智能体后端工程规格书.md)，项目管理台账与参考源码调研见 [docs/PROJECT_PLAN.md](docs/PROJECT_PLAN.md)。

## 目录概览

```text
.
├── app/
│   ├── main.py                     # FastAPI 应用入口与全组件 lifespan 管理
│   ├── config.py                   # 全局环境变量配置与本地 Fernet 密钥管理
│   ├── db/                         # SQLite WAL + FTS5 (trigram) 建表与数据访问层
│   ├── llm/                        # 仿 pi-ai 四协议适配层、无 O(n^2) 增量流与跨供应商 Handoff
│   ├── engine/                     # 双 Agent 编排引擎、Frozen Prefix、Trigger 与隐式 Git 追踪
│   ├── sandbox/                    # VFS 路径监狱、Agent Skills L1/L2/L3、uv 脚本沙箱与 MCPHub
│   ├── workers/                    # MemoryExtractor、Compactor、Dreamer、MediaWorker 与 IdleScheduler
│   └── transport/                  # REST API (/api/v1)、WebSocket (/ws) 与预留 RelayAdapter 抽象
├── tests/                          # 全量离线单元测试、集成测试与可选真实模型联调测试
├── docs/                           # 项目管理计划与 7 个参考开源仓库的源码调研笔记
└── references/                     # 统一存放的全部参考开源仓库（已由 .gitignore 忽略）
```

## 快速开始

### 1. 安装依赖

```powershell
uv sync --python 3.12
```

### 2. 配置环境变量

复制 `.env.example` 为 `.env`（`.env` 已被 `.gitignore` 严格忽略，严禁提交真实 API Key）：

```powershell
Copy-Item .env.example .env
```

### 3. 启动守护进程

```powershell
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000
```

健康探活：`GET http://127.0.0.1:8000/health`  
交互式 OpenAPI 文档：`http://127.0.0.1:8000/docs`

## 运行测试

### 全量离线测试与代码检查

```powershell
uv run ruff check app tests
uv run pytest -v
```

### 真实 Provider / Model 端到端联调测试

设置临时环境变量后运行 `tests/test_live_llm.py`：

```powershell
$env:RP_TEST_API_TYPE="openai-completions"   # 可选: openai-completions | openai-responses | anthropic-messages | google-genai
$env:RP_TEST_BASE_URL="https://api.openai.com/v1"
$env:RP_TEST_API_KEY="sk-..."
$env:RP_TEST_MODEL_NAME="gpt-4o-mini"
uv run pytest tests/test_live_llm.py -v -s
```
