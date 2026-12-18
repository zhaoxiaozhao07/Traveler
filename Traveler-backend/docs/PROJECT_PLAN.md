# Traveler RP 多工作区多 Agent 后端项目管理与实施计划

> 依据规格书：[多工作区多agent-rp-智能体后端工程规格书.md](../../docs/多工作区多agent-rp-智能体后端工程规格书.md)
> 开发范围：后端服务里程碑 **M1 – M3**（前端、真实 `paseo-relay` 连接与外部转写工具暂不开发，严格保留解耦边界与接口契约）。

---

## 1. 参考开源项目统一存放与研读成果

所有必读参考开源仓库已统一克隆至根目录 `references/`（已列入 `.gitignore`，不污染主仓库版本历史），并完成一手源码精读：

| 参考仓库 | 本地路径 | 调研笔记 | 落地指导模块 |
| :--- | :--- | :--- | :--- |
| `earendil-works/pi` (`pi-ai`) | `references/pi` | `docs/research/pi-ai-notes.md` | `app/llm/` 四协议驱动、`compat` 矩阵、线性流与 `handoff.py` |
| `NousResearch/hermes-agent` | `references/hermes-agent` | `docs/research/runtime-memory-notes.md` | 守护并发锁、文件记忆组织、`script_runner.py` 黑名单与进程组超杀 |
| `cortexkit/magic-context` | `references/magic-context` | `docs/research/runtime-memory-notes.md` | `context_assembler.py`、`memory_extractor.py`、`compactor.py`、`dreamer.py` |
| `agentskills/agentskills` (`skills-ref`) | `references/agentskills` | `docs/research/ecosystem-protocol-notes.md` | `app/sandbox/skill_loader.py` L1/L2/L3 与 NFKC 校验规范 |
| `modelcontextprotocol/python-sdk` | `references/mcp-python-sdk` | `docs/research/ecosystem-protocol-notes.md` | `app/sandbox/mcp_hub.py`（对齐已装 `mcp==2.3.0` + Per-Server Owner Task） |
| `getpaseo/paseo` & `paseo-relay` | `references/paseo`, `references/paseo-relay` | `docs/research/ecosystem-protocol-notes.md` | `app/transport/relay_adapter.py`、`ws_manager.py` 与 `sync_events` |

---

## 2. 里程碑任务拆解与完成状态

### 里程碑 M0 — 工程基础与参考源码调研
- [x] Git 仓库初始化与 `.gitignore` 安全隔离（`89d60f9`）
- [x] 7 个参考开源仓库统一拉取至 `references/` 并完成 3 份源码级设计规格笔记（`710d900`）
- [x] Python 3.12 + `uv` 工程脚手架、`pyproject.toml` 与全局配置 `app/config.py`（`76a280f`）

### 里程碑 M1 — 核心骨架与双 Agent 闭环（MVP）
- [x] `app/db/`：SQLite WAL + FTS5 (`trigram`) 10 张表初始化、UUIDv7、仓储 CRUD 与 Rewind 事务（`f9e2197`）
- [x] `app/engine/git_tracker.py` & `app/engine/trigger.py`：隐式 Git 三点快照回档与强确定性触发器（`51289bd`）
- [x] `app/transport/relay_adapter.py` & `ws_manager.py`：统一通道抽象、瞬态/同步双路广播（`e6b4b0e`）
- [x] `app/llm/`：仿 `pi-ai` 四协议驱动（`openai-completions` / `openai-responses` / `anthropic-messages` / `google-genai`）、无 $O(n^2)$ 增量流、`handoff.py` 跨供应商清洗、`registry.py` 槽位热解析（`f0758aa`）
- [x] `app/sandbox/vfs.py`：代码层 Path Jail（6 角色权限矩阵、Symlink/Junction 逃逸拦截、原子写盘与 FTS5 增量联动）（`b6d5f30`）
- [x] `app/engine/context_assembler.py`：Frozen System Prompt、FTS5 中文自然句 3-gram 滑窗召回（$\le 1500$ tokens）、尾部 XML 注入与 `world_recall` 逐字节快照保活（`4df1f22`）
- [x] `app/engine/back_agent.py` & `main_agent.py` & `orchestrator.py`：4 档分级微干预（`PASS`/`VIBE`/`NUDGE`/`STATE_SHIFT`）、单卡 `asyncio.Lock`、流式 Abort、双模式重生成（`main_only` / `full_turn`）与 Rewind（`5216fbe`）
- [x] `app/transport/rest_api.py` & `app/main.py`：全量 REST API（`/api/v1`）、WebSocket（`/ws`）、角色卡目录初始化与 `POST /cards/rescan`（`0298e7f`）

### 里程碑 M2 — 检索、Skill 与 MCP 生态
- [x] `app/sandbox/skill_loader.py`：`SKILL.md` L1/L2/L3 发现、自动共享软链接/Junction 同步与严格 `skills-ref` 校验（`b6d5f30`）
- [x] `app/sandbox/script_runner.py`：PEP 723 `uv run --no-project --script`、抗混淆危险命令黑名单、清空式环境白名单、45s 进程组超杀与 16KB 40/60 截断（`b6d5f30`）
- [x] `app/sandbox/mcp_hub.py`：基于 `mcp==2.3.0` 的 Per-Server Owner Task 常驻连接池（`stdio` + `Streamable HTTP`）、热重载与工具命名空间（`e78da1e`）
- [x] `app/workers/media_worker.py`：MainAgent 自主生图软冷却（5 轮 / 15 分钟）+ 文本先行 + `media_pending` / `media_ready` 异步落盘回填（`e78da1e`）

### 里程碑 M3 — 影子 Worker 与空闲守护调度
- [x] `app/workers/memory_extractor.py`：对话后双视角隔离增量记忆提取与回退漂移防护（`9a126cb`）
- [x] `app/workers/compactor.py`：90% / `compact_max_tokens` 止损压缩（折叠最早 60% 活跃轮次、清洗旧内部标签、重建 Frozen Prefix）（`9a126cb`）
- [x] `app/workers/dreamer.py`：每日凌晨 2:00（Cron 可配 + 手动触发）、15 分钟活跃礼让、双工作区保守整理与防腰斩安全护栏（`9a126cb`）
- [x] `app/workers/scheduler.py`：SQLite 持久化调度循环、崩溃恢复、Heartbeat 三道门禁（空闲/勿扰/未读熔断）与 BackAgent 统一决策链路（`9a126cb`）
- [x] 真实 Provider / Model 端到端联调测试（`tests/test_live_llm.py`，实测 `openai-completions` / `openai-responses` / `anthropic-messages` 三协议 × `DeepSeek-V4.1-Flash` / `MiniMax-M4` / `DeepSeek-Flash` 流式、思考、工具闭环、视觉、跨供应商 Handoff、双 Agent 编排与 M3 后台全链路全部通过）

---

## 3. Git 分步提交台账

| 序号 | Commit | 说明 |
| :--- | :--- | :--- |
| 1 | `89d60f9` | `chore: 初始化 Git 仓库与工程规格书` |
| 2 | `76a280f` | `chore: 搭建后端工程脚手架、依赖锁与全局配置模块` |
| 3 | `f9e2197` | `feat(db): 实现 SQLite WAL 数据库层、10 张核心表与 FTS5 检索仓储` |
| 4 | `51289bd` | `feat(engine): 实现隐式 Git 快照回档器与 BackAgent 强确定性触发器` |
| 5 | `e6b4b0e` | `feat(transport): 实现 WSManager 双通道事件广播与 RelayAdapter 预留抽象` |
| 6 | `710d900` | `docs: 沉淀 7 个参考项目源码调研笔记与后端里程碑管理计划` |
| 7 | `e78da1e` | `feat(mcp,media): 实现 MCPHub 常驻连接池与 MediaWorker 异步生图冷却回填` |
| 8 | `f0758aa` | `feat(llm): 完整移植 pi-ai 多供应商四协议适配层、Handoff 清洗与槽位注册表` |
| 9 | `b6d5f30` | `feat(sandbox): 实现 VFS 路径监狱、Skill L1/L2/L3 加载器与 uv 安全脚本执行器` |
| 10 | `4df1f22` | `feat(engine): 实现上下文装配器并增强中文自然句 FTS5 trigram 滑窗召回` |
| 11 | `5216fbe` | `feat(engine): 实现 BackAgent 四档微干预、MainAgent 流式执行与 TurnOrchestrator 闭环` |
| 12 | `9a126cb` | `feat(workers): 实现记忆提取、上下文压缩、离线做梦与持久化空闲调度器` |
| 13 | `0298e7f` | `feat(api,main): 实现全量 REST API、WebSocket 路由、应用入口与端到端测试` |
