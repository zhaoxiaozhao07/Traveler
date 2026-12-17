# Traveler RP 多工作区多 Agent 后端项目管理与实施计划

> 依据规格书：[多工作区多agent-rp-智能体后端工程规格书.md](../多工作区多agent-rp-智能体后端工程规格书.md)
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

## 2. 里程碑任务拆解与进度看板

### 里程碑 M0 — 工程基础与参考源码调研
- [x] Git 仓库初始化与 `.gitignore` 安全隔离（`89d60f9`）
- [x] 7 个参考开源仓库统一拉取至 `references/` 并完成 3 份源码级设计规格笔记
- [x] Python 3.12 + `uv` 工程脚手架、`pyproject.toml` 与全局配置 `app/config.py`（`76a280f`）

### 里程碑 M1 — 核心骨架与双 Agent 闭环（MVP）
- [x] `app/db/`：SQLite WAL + FTS5 (`trigram`) 10 张表初始化、UUIDv7、仓储 CRUD 与 Rewind 事务（`f9e2197`）
- [x] `app/engine/git_tracker.py` & `app/engine/trigger.py`：隐式 Git 三点快照回档与强确定性触发器（`51289bd`）
- [x] `app/transport/relay_adapter.py` & `ws_manager.py`：统一通道抽象、瞬态/同步双路广播（`e6b4b0e`）
- [ ] `app/llm/`：仿 `pi-ai` 四协议驱动（`openai-completions` / `openai-responses` / `anthropic-messages` / `google-genai`）、无 $O(n^2)$ 增量流、`handoff.py` 跨供应商清洗、`registry.py` 槽位热解析
- [ ] `app/sandbox/vfs.py`：代码层 Path Jail（角色权限矩阵、Symlink 逃逸拦截、原子写盘与 FTS5 增量联动）
- [ ] `app/engine/context_assembler.py`：Frozen System Prompt、FTS5 被动世界书召回（$\le 1500$ tokens）、尾部 XML 注入与 `world_recall` 逐字节快照保活
- [ ] `app/engine/back_agent.py` & `main_agent.py` & `orchestrator.py`：4 档分级微干预（`PASS`/`VIBE`/`NUDGE`/`STATE_SHIFT`）、单卡 `asyncio.Lock`、流式 Abort、双模式重生成（`main_only` / `full_turn`）与 Rewind
- [ ] `app/transport/rest_api.py` & `app/main.py`：全量 REST API（`/api/v1`）、WebSocket（`/ws`）、角色卡目录初始化与 `POST /cards/rescan`

### 里程碑 M2 — 检索、Skill 与 MCP 生态
- [ ] `app/sandbox/skill_loader.py`：`SKILL.md` L1/L2/L3 发现、自动共享软链接同步与严格校验
- [ ] `app/sandbox/script_runner.py`：PEP 723 `uv run --no-project --script`、去混淆命令黑名单、清空式环境白名单、45s 进程组超杀与 16KB 40/60 截断
- [ ] `app/sandbox/mcp_hub.py`：基于 `mcp==2.3.0` 的 Per-Server Owner Task 常驻连接池（`stdio` + `Streamable HTTP`）、热重载与工具命名空间
- [ ] `app/workers/media_worker.py`：MainAgent 自主生图软冷却（5 轮 / 15 分钟）+ 文本先行 + `media_pending` / `media_ready` 异步落盘回填

### 里程碑 M3 — 影子 Worker 与空闲守护调度
- [ ] `app/workers/memory_extractor.py`：对话后双视角隔离增量记忆提取与回退漂移防护
- [ ] `app/workers/compactor.py`：90% / `compact_max_tokens` 止损压缩（折叠 60% 活跃轮次、清洗旧内部标签、重建 Frozen Prefix）
- [ ] `app/workers/dreamer.py`：每日凌晨 2:00（Cron 可配 + 手动触发）、15 分钟活跃礼让、双工作区保守整理与防腰斩安全护栏
- [ ] `app/workers/scheduler.py`：SQLite 持久化调度循环、崩溃恢复、Heartbeat 三道门禁（空闲/勿扰/未读熔断）与 BackAgent 统一决策链路
- [ ] 全量端到端测试 + 真实 Provider/Model 联调验证（向用户获取真实凭证，绝不入库 Git）

---

## 3. 测试与 Git 管理规范

1. **分步提交**：每完成一个高内聚模块或里程碑子集，必须通过 `uv run ruff check` 与 `uv run pytest` 全量绿灯后再提交中文规范 Commit。
2. **离线确定性测试 + 真实模型联调**：
   - 默认测试套件全量离线可重复执行（`respx` 模拟 HTTP/SSE、真实 SQLite/Git/VFS/uv/本地 MCP stdio 进程）。
   - 真实 Provider/Model 集成测试放在独立标记（`@pytest.mark.live_llm`）中，凭证仅经本地 `.env` 或环境变量读取。
3. **代码规范**：英文标识符 + 简体中文注释/文档字符串，零 emoji。
