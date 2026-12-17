# 前后端分离式多工作区多 Agent Role Play（RP）智能体工程规格书

> **给 AI 编程助手的执行指令（必读）：**
>
> 1. 本文档为项目**核心架构与开发规范**。当前阶段**仅开发后端服务（里程碑 M1–M3）**；文档第 10 节涉及的前端（Web/Android）、中转代理（`paseo-relay`）与外部角色卡转写工具**暂不开发**，但在后端设计时必须严格保留其对应的接口、协议与解耦边界。
> 2. **强制参考仓库拉取要求：** 在编写具体模块代码前，**必须先通过 `git clone` 实际拉取第 2 节列出的参考开源仓库到本地临时目录，直接阅读其真实源码与协议实现**，严禁仅凭记忆猜测或凭空捏造接口细节。
> 3. 本文档暂不包含各 Agent 的完整自然语言 System Prompt 正文，但已严格定义好交互协议、XML 标签规范与四档干预的 JSON Schema 边界。

---

## 1. 系统定位与核心架构原则

本系统是一款运行在单台服务器上的**单用户、常驻型事件驱动 RP（角色扮演）守护进程（Daemon）**，旨在替代传统酒馆（SillyTavern）笨重的 JSON 角色卡与前端正则生态。

**核心设计原则：**

1. **双 Agent 权限解耦（导演 + 演员）：** 每个角色卡内置 `BackAgent`（幕后全局导演，掌握完整世界书与剧情走向）和 `MainAgent`（有限视角演员，仅掌握已解封设定，专注与用户自然互动）。
2. **文件即状态 + 隐式 Git 时空回档：** 角色人设、世界书、记忆均以可读 Markdown 文件存储在工作区；每个角色卡目录维护一个隐式 Git 仓库，与 SQLite 对话轮次原子绑定，确保回退（Rewind）与重生成（Regenerate）时对话与记忆绝对一致。
3. **代码级安全隔离：** 权限隔离不依赖提示词约束，必须在工具层通过代码级路径监狱（VFS Path Jail）与子进程环境清洗强制执行。
4. **Prefix Cache 极致保活：** 严禁在对话中途热改 System Prompt 前缀导致缓存击穿；所有动态世界书召回与导演引导均以结构化 XML 注入到本轮最新 `user` 消息尾部。
5. **前台低延迟与后台空闲调度分离：** 重活（记忆提取、上下文压缩、每日做梦、生图渲染、主动消息）全部卸载给异步影子 Worker（Shadow Workers）或空闲调度器，不阻塞前台聊天体验。

---

## 2. 必读参考仓库清单（开发前必须实际拉取研读）

开发对应模块前，请务必执行 `git clone` 拉取以下仓库并参考其真实代码实现：

| 模块 | 参考仓库链接 | 重点研读与借鉴内容 |
| :--- | :--- | :--- |
| **LLM 多供应商适配层** | `https://github.com/earendil-works/pi` | **核心必读**。重点研读其中 `pi-ai` 包的源码：供应商与底层 API 协议解耦设计、OpenAI `compat` 兼容开关矩阵、统一流式事件定义、跨供应商切换（Cross-Provider Handoff）时的 Thinking/ToolCallID 清洗逻辑。 |
| **守护进程与安全护栏** | `https://github.com/NousResearch/hermes-agent` | 参考其 Python 单体常驻 Agent 架构（`run_agent.py` / `gateway/` / `tools/`）、`SOUL.md` / `USER.md` / `MEMORY.md` 文件记忆组织方式，以及 Shell 命令黑名单安全拦截实现。 |
| **上下文压缩与做梦** | `https://github.com/cortexkit/magic-context` | 参考其 Historian（边压缩历史边提炼持久记忆）与 Dreamer（夜间校验、去重、清理陈旧记忆）的职责切分，以及缓存稳定的上下文注入（cache-stable injection）策略。 |
| **Skill 渐进式规范** | `https://agentskills.io`（及 `skills-ref`） | 严格对齐 Agent Skills 开放标准：L1 元数据（YAML Frontmatter）、L2 `SKILL.md` 正文按需读取、L3 `scripts/` 脚本隔离执行。 |
| **MCP 客户端集成** | `https://github.com/modelcontextprotocol/python-sdk` | 直接作为依赖引入，参考其 `stdio` 与 `Streamable HTTP` 双协议客户端连接池实现。 |
| **前端与中转（仅参考协议，暂不开发）** | `https://github.com/getpaseo/paseo`<br>`https://github.com/getpaseo/paseo-relay` | 仅用于理解未来多端同步与端到端加密中转（NaCl Box: Curve25519 + XSalsa20-Poly1305）的通道模型，确保后端传输层与业务层彻底解耦。 |

---

## 3. 技术栈与目录结构规范

### 3.1 后端技术栈

* **语言与框架：** Python 3.12+ / FastAPI / Uvicorn / `asyncio` / Pydantic v2
* **数据库与全文检索：** SQLite（`aiosqlite`，强制 WAL 模式）+ 原生 **FTS5（`trigram` 分词器，零 C 扩展依赖支持中文模糊检索）**
* **版本回档：** 系统 `git` CLI（通过 `asyncio.create_subprocess_exec` 封装）
* **脚本隔离执行：** `uv`（`uv run --no-project --script`，遵循 PEP 723 内联依赖规范）
* **配置与调度：** `PyYAML` + `croniter` + 自研 SQLite 持久化 `asyncio` 调度循环

### 3.2 后端源码结构（推荐）

```text
rp-daemon/
├── pyproject.toml
├── app/
│   ├── main.py                     # FastAPI 入口、生命周期管理 (DB / MCPHub / Scheduler)
│   ├── config.py                   # 全局运行配置
│   ├── db/
│   │   ├── database.py             # aiosqlite 连接管理、WAL/FTS5 初始化与迁移
│   │   ├── repositories.py         # 数据访问层、FTS5 增量索引、sync_events 写入
│   │   └── models.py               # Pydantic 领域模型
│   ├── llm/                        # <-- 完整移植 pi-ai 架构的 Python 独立模块
│   │   ├── types.py                # Context, Message, ContentBlock, StreamEvent, Usage
│   │   ├── registry.py             # Provider / Model 注册表与热更新槽位解析
│   │   ├── handoff.py              # 跨供应商历史消息无损清洗器
│   │   └── providers/
│   │       ├── openai_completions.py   # 含完整 compat_json 兼容开关
│   │       ├── openai_responses.py
│   │       ├── anthropic_messages.py   # 含显式 cache_control 断点
│   │       └── google_genai.py
│   ├── engine/
│   │   ├── orchestrator.py         # Turn 状态机、单卡 asyncio.Lock、Abort 中断
│   │   ├── trigger.py              # BackAgent 强确定性触发器
│   │   ├── back_agent.py           # 导演执行器与 4 档分级输出解析
│   │   ├── main_agent.py           # 演员流式执行器与异步工具回填
│   │   ├── context_assembler.py    # Frozen Prefix 管理、FTS5 召回、XML 尾部拼装
│   │   └── git_tracker.py          # 隐式 Git 仓库封装 (commit / reset --hard)
│   ├── sandbox/
│   │   ├── vfs.py                  # 代码层 Path Jail (权限隔离 + Symlink 拦截)
│   │   ├── skill_loader.py         # SKILL.md L1/L2/L3 发现与渐进式加载
│   │   ├── script_runner.py        # uv / Shell 隔离执行器 (黑名单/环境清洗/超时)
│   │   └── mcp_hub.py              # MCP 常驻连接池与生图冷却护栏
│   ├── workers/
│   │   ├── scheduler.py            # SQLite 持久化空闲调度循环
│   │   ├── memory_extractor.py     # 影子 Worker：对话后异步提取记忆
│   │   ├── compactor.py            # 影子 Worker：上下文压缩 (默认 90% 阈值)
│   │   ├── dreamer.py              # 影子 Worker：每日凌晨 2:00 离线整理
│   │   └── media_worker.py         # 影子 Worker：异步生图落盘与事件回填
│   └── transport/
│       ├── rest_api.py             # REST API 路由
│       ├── ws_manager.py           # WebSocket 多端广播与活跃状态追踪
│       └── relay_adapter.py        # [预留空壳接口] 未来对接 paseo-relay E2EE 通道
```

### 3.3 运行时工作区目录（`MainWorkSpace/`）

```text
MainWorkSpace/
├── data/
│   └── app.db                      # SQLite 主库 (WAL 模式)
├── media/                          # 全局多媒体资产 (按 card_id/YYYYMM/uuid.png 存放，不进 Git)
├── mcp_servers.json                # 外部 MCP Server 注册配置
├── Skills/                         # 全局共享技能库 (VFS 层对所有 Agent 强制只读)
│   └── Skill_001/
│       ├── SKILL.md                # YAML Frontmatter (L1) + 正文指南 (L2)
│       └── scripts/                # PEP 723 Python 脚本或 Shell 脚本 (L3)
└── CharacterCards/
    └── Card_001/                   # <-- 独立的隐式 Git 仓库根目录 (.git/)
        ├── .gitignore              # 后端自动校验写入: **/Skills/, *.tmp, *.bak, .cache/
        ├── card.yaml               # 卡片静态元信息与默认规则
        ├── BackAgentWorkSpace/     # 导演目录 (BackAgent 可读写自身 + MainAgent 目录)
        │   ├── AGENTS.md           # 导演职责与全局设定规则
        │   ├── SOUL.md             # 幕后导演风格与克制原则
        │   ├── IDENTITY.md         # 身份与权限声明
        │   ├── HEARTBEAT.md        # 主动消息/定时任务的触发准则与场景灵感
        │   ├── USER.md             # 用户画像与偏好沉淀
        │   ├── Worldbook/          # 完整世界书 (按条目拆分 *.md，供 FTS5 索引)
        │   ├── Memories/
        │   │   ├── MEMORY.md       # 精炼核心长期记忆 (Dreamer 维护)
        │   │   └── daily/          # 按日期归档的增量事件日志 (YYYY-MM-DD.md)
        │   └── Skills/             # 共享 Skill 软链接(只读) + 专属 Skill 目录
        └── MainAgentWorkSpace/     # 演员目录 (严格 Path Jail，禁止访问 BackAgent 目录)
            ├── AGENTS.md           # 角色行为准则与边界
            ├── SOUL.md             # 角色灵魂、性格、口癖与价值观
            ├── IDENTITY.md         # 角色公开身份与基础设定
            ├── USER.md             # 角色主观视角下对用户的认知
            ├── Worldbook/          # 已解封世界书条目 (由 BackAgent 按剧情解锁写入)
            ├── Memories/
            │   ├── MEMORY.md       # 角色主观长期记忆
            │   └── daily/
            └── Skills/             # 共享 Skill 软链接(只读) + 专属 Skill 目录
```

---

## 4. 数据库表结构（SQLite DDL）

建立连接时必须执行：`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`。

```sql
-- 1. 供应商配置表 (参考 pi-ai: 供应商与协议解耦，支持热修改)
CREATE TABLE providers (
    id              TEXT PRIMARY KEY,           -- 如 "openai", "anthropic", "deepseek_relay", "local_vllm"
    display_name    TEXT NOT NULL,
    api_type        TEXT NOT NULL,              -- 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-genai'
    base_url        TEXT NOT NULL,
    api_key_enc     TEXT NOT NULL,              -- 本地加密存储或环境变量引用如 "env:OPENAI_API_KEY"
    extra_headers   TEXT DEFAULT '{}',          -- JSON: 自定义请求头
    compat_json     TEXT DEFAULT '{}',          -- JSON: OpenAI 兼容开关 (见第 5 节)
    enabled         INTEGER DEFAULT 1,
    updated_at      INTEGER NOT NULL
);

-- 2. 模型注册表 (支持任意自定义模型与参数热更新)
CREATE TABLE models (
    id                      TEXT PRIMARY KEY,   -- 格式 "provider_id/model_name"
    provider_id             TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    model_name              TEXT NOT NULL,
    context_window          INTEGER NOT NULL,   -- 物理上下文上限 (如 1000000, 200000)
    max_output_tokens       INTEGER DEFAULT 8192,
    supports_vision         INTEGER DEFAULT 0,
    supports_reasoning      INTEGER DEFAULT 0,
    default_thinking_level  TEXT DEFAULT 'off', -- 'off' | 'low' | 'medium' | 'high' | 'max'
    cache_retention         TEXT DEFAULT 'auto',-- 'none' | 'short' | 'long' | 'auto'
    input_price_per_m       REAL DEFAULT 0.0,
    output_price_per_m      REAL DEFAULT 0.0
);

-- 3. 模型槽位配置表 (scope_id = '__global__' 为全局默认，具体 card_id 为单卡覆写，随时可改)
CREATE TABLE model_slots (
    scope_id        TEXT NOT NULL,              -- '__global__' 或 card_id
    slot_name       TEXT NOT NULL,              -- 'main' | 'back' | 'memory' | 'compact' | 'heartbeat'
    model_id        TEXT NOT NULL REFERENCES models(id),
    temperature     REAL DEFAULT 0.8,
    thinking_level  TEXT,                       -- NULL 则继承模型默认值
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (scope_id, slot_name)
);

-- 4. 角色卡主表与运行态配置
CREATE TABLE cards (
    id                          TEXT PRIMARY KEY,   -- 对应 CharacterCards/<id> 目录名
    name                        TEXT NOT NULL,
    avatar_media_id             TEXT,
    -- BackAgent 触发配置 (JSON: {mode: 'fixed'|'random', min_turns: 2, max_turns: 5, keywords: [], regexes: []})
    trigger_config_json         TEXT NOT NULL,
    -- Heartbeat 主动消息配置 (JSON: {enabled, min_idle_min, max_idle_min, quiet_start, quiet_end, max_unread, allow_image})
    heartbeat_config_json       TEXT NOT NULL,
    -- 上下文与缓存配置
    compact_ratio               REAL DEFAULT 0.90,  -- 默认 90% 触发压缩，可自由配置
    compact_max_tokens          INTEGER,            -- 可选绝对 Token 上限，与 ratio 取小者
    retain_director_notes       INTEGER DEFAULT 1,  -- 1: 留到压缩时清洗(缓存最优); 0: 下一轮剥离
    -- 运行态指针
    turns_since_back            INTEGER DEFAULT 0,
    next_back_threshold         INTEGER DEFAULT 3,
    unread_proactive_count      INTEGER DEFAULT 0,  -- 连续未读主动消息计数 (防刷屏熔断)
    last_user_activity_at       INTEGER DEFAULT 0,
    -- Frozen Prefix 快照 (保活 Prefix Cache)
    frozen_system_prompt        TEXT,
    frozen_prompt_version       INTEGER DEFAULT 0,
    prefix_dirty                INTEGER DEFAULT 1,  -- 1 表示下次压缩或做梦后需刷新 Frozen Prefix
    created_at                  INTEGER NOT NULL,
    updated_at                  INTEGER NOT NULL
);

-- 5. 单主线对话轮次表 (暂不支持平行分支，仅支持回退与重生成)
CREATE TABLE turns (
    id                  TEXT PRIMARY KEY,       -- UUIDv7
    card_id             TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    turn_index          INTEGER NOT NULL,       -- 单卡严格递增 1, 2, 3...
    origin              TEXT NOT NULL,          -- 'user' | 'proactive'
    user_content        TEXT NOT NULL,          -- JSON ContentBlocks (仅用户原话/图片，前端渲染此字段)
    director_tier       TEXT,                   -- NULL | 'PASS' | 'VIBE' | 'NUDGE' | 'STATE_SHIFT'
    director_note       TEXT,                   -- 注入给 MainAgent 的 <director_note> 正文 (前端默认隐藏)
    assistant_content   TEXT,                   -- JSON ContentBlocks (text, thinking, tool_calls, media_refs)
    tool_trace_json     TEXT DEFAULT '[]',      -- 工具调用与异步回填记录
    -- 三点 Git 快照锚定 (支持精准回退与双模式重生成)
    pre_turn_commit     TEXT NOT NULL,          -- 本轮开始前的 commit
    post_back_commit    TEXT NOT NULL,          -- BackAgent 执行完毕后的 commit
    post_turn_commit    TEXT NOT NULL,          -- 本轮完全结束后的 commit
    status              TEXT NOT NULL,          -- 'running' | 'completed' | 'aborted' | 'error'
    is_compacted        INTEGER DEFAULT 0,      -- 1 表示已被压缩归档，不再原样送入 LLM
    model_used_main     TEXT,
    model_used_back     TEXT,
    usage_json          TEXT DEFAULT '{}',      -- {input, output, cache_read, cache_write, cost}
    created_at          INTEGER NOT NULL,
    UNIQUE(card_id, turn_index)
);
CREATE INDEX idx_turns_card_active ON turns(card_id, is_compacted, turn_index);

-- 6. 上下文压缩摘要表
CREATE TABLE compactions (
    id                  TEXT PRIMARY KEY,
    card_id             TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    from_turn_index     INTEGER NOT NULL,
    to_turn_index       INTEGER NOT NULL,
    summary_text        TEXT NOT NULL,
    token_estimate      INTEGER NOT NULL,
    created_at          INTEGER NOT NULL
);

-- 7. 持久化调度任务表 (Heartbeat 随机倒计时 / 每日凌晨 2:00 Dreamer / 异步影子任务)
CREATE TABLE scheduled_jobs (
    id                  TEXT PRIMARY KEY,
    card_id             TEXT REFERENCES cards(id) ON DELETE CASCADE, -- NULL 表示全局任务
    job_type            TEXT NOT NULL,          -- 'heartbeat' | 'dream' | 'memory_extract' | 'compact'
    run_at              INTEGER NOT NULL,       -- Unix timestamp (秒)
    cron_expr           TEXT,                   -- 如 '0 2 * * *'
    status              TEXT NOT NULL,          -- 'pending' | 'running' | 'done' | 'cancelled' | 'failed'
    payload_json        TEXT DEFAULT '{}',
    last_error          TEXT,
    updated_at          INTEGER NOT NULL
);
CREATE INDEX idx_jobs_due ON scheduled_jobs(status, run_at);

-- 8. 多媒体资产表 (独立于 Git，通过鉴权接口访问)
CREATE TABLE media_assets (
    id                  TEXT PRIMARY KEY,
    card_id             TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    turn_id             TEXT REFERENCES turns(id) ON DELETE SET NULL,
    mime_type           TEXT NOT NULL,
    rel_path            TEXT NOT NULL,          -- 相对于 MainWorkSpace/media/
    prompt_used         TEXT,
    status              TEXT NOT NULL,          -- 'pending' | 'ready' | 'failed'
    created_at          INTEGER NOT NULL
);

-- 9. 世界书与记忆全文索引 (FTS5 trigram 支持中文模糊匹配)
CREATE VIRTUAL TABLE fts_docs USING fts5(
    card_id UNINDEXED,
    scope UNINDEXED,        -- 'back_worldbook' | 'main_worldbook' | 'back_memory' | 'main_memory'
    rel_path UNINDEXED,
    title,
    keywords,
    content,
    tokenize = 'trigram'
);

-- 10. 离线增量同步事件日志 (支持 Web/Android 重连按 seq_id 补拉)
CREATE TABLE sync_events (
    seq_id              INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id             TEXT,
    event_type          TEXT NOT NULL,          -- 'turn_created' | 'turn_updated' | 'rewound' | 'media_ready' | 'card_updated'
    payload_json        TEXT NOT NULL,
    created_at          INTEGER NOT NULL
);
```

---

## 5. LLM 适配层规格（Python 移植 `earendil-works/pi-ai`）

严格参考 `earendil-works/pi` 的 `pi-ai` 模块设计：

1. **协议与供应商解耦：** 内置 4 种驱动：`openai-completions`、`openai-responses`、`anthropic-messages`、`google-genai`。任意第三方中转站或本地推理引擎（vLLM/Ollama）只需在 `providers` 表新增记录并绑定对应 `api_type`，无需改代码。
2. **OpenAI 兼容开关（`compat_json`）：**

   ```json
   {
     "supports_developer_role": true,
     "supports_reasoning_effort": true,
     "supports_stream_usage": true,
     "max_tokens_field": "max_completion_tokens",
     "tool_call_id_format": "default",
     "reasoning_content_field": "reasoning_content"
   }
   ```
3. **无 $O(n^2)$ 膨胀的流式事件：** 统一 `AsyncIterator[StreamEvent]`，包含 `start`、`thinking_delta`、`text_delta`、`toolcall_start/delta/end`、`done(message, stop_reason, usage)`、`error`。**硬性要求：`*_delta` 事件只传递增量片段，严禁附带整段已拼接的 partial 文本**。
4. **跨供应商热切换（Cross-Provider Handoff）：** 用户可随时修改 `model_slots` 切换模型（下一轮立即生效）。`handoff.py` 在构造请求前自动完成：
   * 剥离或降级不兼容来源协议的 `ThinkingBlock`（防 Anthropic 签名校验报错）；
   * 规范化历史 `tool_call_id` 字符集与长度；
   * 过滤空消息并确保 Anthropic 要求的 `user / assistant` 严格交替；
   * 跨供应商切换时自动置 `cards.prefix_dirty = 1`。

---

## 6. 双 Agent 编排与 BackAgent 四档微干预协议

### 6.1 BackAgent 强确定性触发器（`trigger.py`）

**明确不做模糊的情绪拐点识别**，仅保留以下 3 种强确定性触发条件（满足其一即在同步前置阶段唤醒 `BackAgent`）：

1. **前端手动推进开关：** 本轮请求携带 `force_director = true`。
2. **关键词 / 正则命中：** 用户消息命中 `trigger_config_json` 中配置的关键词列表或正则表达式。
3. **轮次计数器达标：** `turns_since_back + 1 >= next_back_threshold`（支持固定 $N$ 轮，或在 `[min_turns, max_turns]` 区间内每次触发后随机重抽）。

### 6.2 BackAgent 四档分级微干预协议（核心规范）

**核心理念：** `BackAgent` 被触发后，**绝不是必须强行推进主线剧情**，更不能跨步太大破坏玩家当前互动节奏。后端通过 Structured Output（Pydantic JSON Schema）强制约束 `BackAgent` 必须从以下 4 个档位中选择其一：

| 档位 (`tier`) | 定义与适用场景 | 行为约束与边界 | 对 `MainAgent` 与磁盘的影响 |
| :--- | :--- | :--- | :--- |
| **`PASS`**<br>*(静默跳过)* | 当前玩家与角色互动节奏极佳、情感自然流动，无需任何导演介入。 | 严禁画蛇添足，直接放行。 | **不注入任何 `<director_note>`**，零干扰、零额外 Token。 |
| **`VIBE`**<br>*(体验与细节建议)* | 日常闲聊、情感升温、氛围营造阶段。 | **严禁改写剧情走向或强塞新事件**。仅提供感官细节、氛围烘托、肢体微动作、情绪张力或对话留白建议（$\le 120$ 字）。 | 仅注入轻量 `<director_note>`；**不修改**任何磁盘世界书或剧情状态。 |
| **`NUDGE`**<br>*(轻微伏笔/钩子)* | 互动趋于平淡、需要一点自然波澜，或需要轻轻推一下剧情但把决定权留给角色与玩家。 | **禁止跨步太大、禁止替角色或玩家做重大决定**。只抛一个小契机/环境变化/微弱伏笔（如“远处起风下雨”“手机收到一条未读简讯”“无意间提起旧物”），由 `MainAgent` 自主决定如何承接（$\le 150$ 字）。 | 注入 `<director_note>`；可选择性记录导演侧内部备忘，**不强制改写** `MainAgent` 设定。 |
| **`STATE_SHIFT`**<br>*(状态/世界书更新)* | 剧情抵达关键节点、满足隐藏设定解封条件、角色关系发生实质跃迁，或用户主动点击“推进剧情”。 | 允许 `BackAgent` 先调用文件工具更新 `MainAgentWorkSpace/Worldbook/`（解封设定）或更新剧情状态，再给出自然过渡引导（$\le 200$ 字）。 | 执行 `git commit` 并标记 `prefix_dirty = 1`（**不热刷前缀，保活缓存**）；将本轮新解封的关键变化通过 `<director_note>` 临时带入本轮。 |

**BackAgent 强制输出 JSON Schema：**

```json
{
  "tier": "PASS | VIBE | NUDGE | STATE_SHIFT",
  "note": "string (PASS 时必须为空字符串；其余档位严格遵守字数与克制约束)",
  "state_changed": true
}
```

### 6.3 缓存安全的尾部 XML 注入协议

为保证历史消息 `0 ~ N-1` 逐字节不变（100% 命中 Prefix Cache），所有本轮动态信息统一拼装在最新一条 `user` 消息内（前端入库时 `user_content` 与 `director_note` 分字段存储，前端仅展示 `<user_input>`）：

```xml
<world_recall visibility="internal">
[后端 FTS5 自动召回的已解封世界书片段，无命中则省略本标签]
</world_recall>
<director_note visibility="internal">
[BackAgent 输出的 note 内容，PASS 时省略本标签；严禁在回复中提及或暴露本标签]
</director_note>
<user_input>
去看电影
</user_input>
```

* `cards.retain_director_notes = 1`（默认）：历史中的内部标签保留至上下文压缩时统一清洗，最大化 Prefix Cache 命中率。
* `cards.retain_director_notes = 0`：下一轮发送时剥离上一轮的内部标签。

### 6.4 并发锁、流式中断、重生成与回退语义

* **单卡互斥锁：** 每张角色卡维护独立的 `asyncio.Lock`。前台对话优先获取锁；后台空闲任务启动前与落盘前均校验活跃度。
* **流式中断（Abort）：** 取消当前生成任务，已输出部分以 `status='aborted'` 落库。
* **重生成（Regenerate）双模式：**
  * `mode="main_only"`（默认）：`git reset --hard <last_turn.post_back_commit> && git clean -fd`，保留本轮 `director_note`，仅重跑 `MainAgent`。
  * `mode="full_turn"`（带导演重生成）：`git reset --hard <last_turn.pre_turn_commit> && git clean -fd`，取消排队影子任务，删除最后一条记录，携带原 `user_content`（及可选临时 `hint`）从 `BackAgent` 开始完整重跑。
* **回退到第 $K$ 轮（Rewind）：**
  * 取消该卡所有 pending 影子/心跳任务；
  * `git reset --hard <turn_K.post_turn_commit> && git clean -fd`；
  * SQLite 删除 `turn_index > K` 的轮次及受影响的 `compactions`；
  * 重建该卡 FTS5 索引，置 `prefix_dirty = 1`，写入并广播 `rewound` 同步事件。

---

## 7. 沙箱隔离、Skill 渐进式加载与 MCP 运行时

### 7.1 代码级路径监狱（VFS Path Jail）

所有文件工具（`read_file` / `write_file` / `edit_file` / `delete_file` / `list_dir`）必须经 `vfs.py` 校验 `resolve()` 后的真实物理路径：

* **`MainAgent`：** 仅可读写 `MainAgentWorkSpace/`；对全局共享 `Skills/` 软链接目标**只读**；严禁以任何方式访问 `BackAgentWorkSpace/` 或宿主机外部路径。
* **`BackAgent`：** 可读写 `BackAgentWorkSpace/` 与 `MainAgentWorkSpace/`；对全局共享 `Skills/` 强制**只读**。
* **`Shadow Workers`：** 按任务分配最小权限（如 `Dreamer` 仅可写 `Memories/` 与 `USER.md`，不可改动 `SOUL.md`）。
* **索引联动：** 任何对 `Worldbook/*.md` 或 `Memories/*.md` 的写操作自动触发对应文件的 SQLite FTS5 增量更新。

### 7.2 Skill 三层渐进式披露与 `uv` 脚本沙箱

* **自动软链接：** 启动服务或扫描新卡时，自动将 `MainWorkSpace/Skills/*` 软链接至各 Agent 的 `Skills/` 目录（不覆盖同名专属技能）。
* **三层加载：**
  * **L1：** 仅将所有 `SKILL.md` 顶部 YAML Frontmatter（`name` + `description`）拼入 System Prompt。
  * **L2：** Agent 需要时调用 `read_skill(name)` 读取完整 `SKILL.md` 正文。
  * **L3：** 调用 `run_skill_script(skill_name, script_rel_path, args)` 执行脚本。
* **`uv` 与 Shell 4 道安全护栏（`script_runner.py`）：**
  1. **PEP 723 隔离执行：** Python 脚本统一通过 `uv run --no-project --script <abs_script_path>` 拉起，复用 `uv` 全局缓存且零污染主环境。
  2. **危险命令黑名单：** 借鉴 `hermes-agent`，拦截破坏性或越权 Shell 命令（如 `rm -rf /`、提权、访问 `/etc`、`~/.ssh`、`app.db`）。
  3. **环境变量清洗：** 子进程**严禁继承主服务全量环境变量**，仅传入 `PATH`、`HOME=/tmp/rp_sandbox`、`UV_CACHE_DIR` 及 `SKILL.md` 显式声明允许透传的变量。
  4. **工作目录锁死与截断：** `cwd` 锁死在当前 Agent 工作区；默认超时 `45s`；`stdout/stderr` 超过 `16KB` 自动截断。

### 7.3 MCP 连接池与 MainAgent 自主生图体验保护

* `MCPHub` 读取 `MainWorkSpace/mcp_servers.json`，常驻维护 `stdio` / `Streamable HTTP` 连接，按配置将工具暴露给指定 Agent。
* **文本先行 + 异步回填（针对生图等重工具）：** 当 `MainAgent` 觉得场景应景而自主调用生图工具时：
  1. 检查卡片级软冷却（默认至少间隔 5 轮或 15 分钟，可配），防滥用；
  2. 工具立即返回 `{"status": "queued", "media_id": "..."}` 让 `MainAgent` 顺畅完成文本流式输出，同时向前端推送 `media_pending` 占位事件；
  3. 后台 `MediaWorker` 调用生图 MCP，完成后落盘 `MainWorkSpace/media/` 并推送 `media_ready` 事件原地替换占位符。

---

## 8. 记忆检索、上下文压缩、做梦与空闲调度

1. **混合检索策略：**
   * `MainAgent`：被动吃后端 FTS5 自动召回的已解封世界书（Top-K，总长 $\le 1500$ tokens），保响应速度。
   * `BackAgent` & `Shadow Workers`：主动调用 `search_docs(query, scope)` 与 `read_file`，保全局推理深度。
2. **Compactor（实时止损压缩）：**
   * 触发条件：活跃上下文估算 Token $\ge \min(\text{context\_window} \times \text{compact\_ratio},\ \text{compact\_max\_tokens})$（`compact_ratio` 默认 `0.90`，可随时配置）。
   * 动作：折叠最早 60% 活跃轮次为高密度摘要写入 `compactions` 表，自动清洗旧 `<director_note>` 与 `<world_recall>`，原轮次标为 `is_compacted = 1`（保留原文供前端查阅与回退），并刷新 `frozen_system_prompt`。
3. **Dreamer（离线记忆沉淀）：**
   * 默认每日凌晨 `02:00`（Cron 可配，且支持手动接口立即触发）。
   * 自动触发时若该卡 15 分钟内有用户交互，则顺延 15 分钟。
   * 通读当日增量日志，分别合并去重精简 `BackAgent` 与 `MainAgent` 的 `MEMORY.md`，更新 `USER.md`，执行 `git commit`，刷新 FTS5 与 `frozen_system_prompt`。
4. **Idle Scheduler & Heartbeat（配置级主动消息）：**
   * **配置级确认：** 用户在前端开启并配置规则（随机空闲区间 `[min_idle_min, max_idle_min]`、勿扰时段 `[quiet_start, quiet_end]`、连续未读熔断上限 `max_unread`、是否允许配图）。
   * **统一决策归属：** 心跳决策统一由 `BackAgent` 负责。到点且通过活跃度、勿扰时段、未读熔断 3 道门禁后，唤醒 `BackAgent` 读取 `HEARTBEAT.md` 决定是否发送（可 `SKIP`）、聊什么、是否先调 `MediaWorker` 配图，最后交由 `MainAgent` 生成自然的主动消息落库并推送。

---

## 9. 网关、REST API 与 WebSocket 协议

### 9.1 核心 REST API（前缀 `/api/v1`）

* **角色卡：** `GET /cards`、`POST /cards/rescan`（扫描新导入目录并初始化 Git/FTS5）、`GET /cards/{id}`、`PATCH /cards/{id}/config`、`GET/PUT /cards/{id}/files/{path}`
* **对话与回溯：** `GET /cards/{id}/turns?before=&limit=50`、`POST /cards/{id}/turns`（支持 `force_director`）、`POST /cards/{id}/turns/abort`、`POST /cards/{id}/turns/regenerate`、`POST /cards/{id}/rewind`
* **模型与槽位：** `GET/POST/PATCH/DELETE /providers` & `/models`、`GET/PUT /model-slots/{scope_id}`
* **运维与同步：** `POST /cards/{id}/dream`、`POST /cards/{id}/compact`、`GET /skills`、`GET /mcp/servers`、`POST /mcp/reload`、`GET /sync?after_seq={seq_id}`、`GET /media/{media_id}`、`POST /media/upload`

### 9.2 WebSocket 实时事件协议（`/ws?token=...`）

* **瞬态事件（仅推在线端，不落 `sync_events`）：** `phase`（`director_thinking` / `main_streaming` / `tool_running`）、`text_delta`、`thinking_delta`。
* **持久化同步事件（带严格递增 `seq_id`，落 `sync_events` 供离线补拉）：** `media_pending`、`media_ready`、`turn_completed`、`rewound`、`card_updated`。

---

## 10. 暂不开发的周边模块（仅作架构边界说明）

以下模块**不在当前后端开发范围内**，后端只需保证上述 REST/WS 契约与传输层解耦即可：

1. **前端（Web 端 + Android 移动端）：**
   * 参考 `getpaseo/paseo` 的多端实时同步体验。
   * 采用轻量离线同步方案：App 处于活跃状态时通过 WebSocket 接收实时流与主动消息推送；切回前台或重连时调用 `GET /api/v1/sync?after_seq=...` 拉取错过的消息与图片事件。
2. **中转代理与端到端加密（Relay）：**
   * 未来可部署社区单二进制版 `paseo-relay`（Go/Rust）实现公网安全中转。
   * 后端仅需在 `app/transport/relay_adapter.py` 预留抽象接口，未来通过 `PyNaCl` 实现与 `paseo-relay` 兼容的 NaCl Box（Curve25519 + XSalsa20-Poly1305）密文解包并转发给内部同一套业务分发器。
3. **外部角色卡转写工具：**
   * 作为独立工具存在，不与核心后端强耦合。用于将灵感文本或第三方角色卡通过大模型自动拆解转写为符合本规范的 `MainWorkSpace/CharacterCards/<id>/` 双目录结构，放入目录后调用 `POST /api/v1/cards/rescan` 即可生效。

---

## 11. 后端开发里程碑（供 AI 助手分步执行）

* **M1 — 核心骨架与双 Agent 闭环（MVP）：** 完成 SQLite WAL 建表、仿 `pi-ai` 的 `llm/` 适配层（先通 `openai-completions` 与 `anthropic-messages`）、`VFS Path Jail`、隐式 `git_tracker`，跑通 `Trigger -> BackAgent(4档结构化输出) -> MainAgent(流式 + Frozen Prefix) -> 双模式重生成 & 回退`。
* **M2 — 检索、Skill 与 MCP 生态：** 接入 SQLite FTS5 (`trigram`) 混合检索、`SKILL.md` L1/L2/L3 加载器、`uv` 隔离脚本执行器与 `MCPHub`，打通应景生图的“文本先行 + 异步回填”链路。
* **M3 — 影子 Worker 与空闲守护调度：** 上线 `Compactor`（90% 阈值压缩）、`Dreamer`（每日凌晨 2:00 + 手动触发）、`MemoryExtractor`、`Idle Scheduler` 与 `Heartbeat` 主动消息（含勿扰时段与未读熔断），完善 `sync_events` 离线同步接口。