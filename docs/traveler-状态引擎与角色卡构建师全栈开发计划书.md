# Traveler — `StateAgent` 状态引擎与角色卡构建师全栈开发计划书 (v1.1)

> **给 AI 编程助手的执行指令（必读）：**
>
> 1. **先读现有代码再动工：** 本计划书涉及 `Traveler-backend/` 与 `Traveler-web/` 的同步扩展。编写任何代码前，**必须先读取当前仓库中已落地的后端路由（`app/transport/rest_api.py`）、SQLite 表结构（`app/db/database.py`）、编排流水线（`app/engine/orchestrator.py`）、上下文装配器（`app/engine/context_assembler.py`）、路径监狱（`app/sandbox/vfs.py`）以及前端 API/Store 结构（`src/stores/useUIStore.ts`、`src/components/layout/AppShell.tsx`）**，直接复用现有建卡、Git、VFS 与媒体存储原语，严禁重复造轮子导致行为分叉。
> 2. **严格按顺序分阶段落盘：** 必须先完成 **Phase 1（`StateAgent` 独立状态引擎 + 前端只读展示）** 并通过验收，再启动 **Phase 2（角色卡构建师工作台）**，使构建师在落盘新卡时可直接产出并验证 `State/schema.json` 与 `State/current.json`。
> 3. **硬性业务与安全约束：**
>    * 状态追踪支持**按角色卡单独开启/关闭**；
>    * 前端展示与 REST 文件接口中的运行态数据 `State/current.json` **不支持用户手动修改（全链路严格只读）**；
>    * 状态字段采用**「玩家 UI / 演员 `MainAgent` / 导演 `BackAgent`」三视角可见性解耦**：`hidden: true` 的字段在普通模式下前端与 REST/WS 接口均不可见，**仅在开启「导演调试视角」时按需拉取可见**；
>    * 构建师工作台全局同一时间**仅保留 1 份活跃草稿**；导入酒馆卡时**彻底剥离**所有前端 HTML/正则美化代码（含开场白与对话示例中残留的旧状态栏代码块）。

---

## 1. 全局架构扩展总览

### 1.1 新增模型槽位（复用现有 `model_slots` 体系）

在 `app/llm/types.py` 的 `SlotName` 字面量类型及前后端模型槽位配置中新增两个槽位，支持在前端全局设置配置默认值，并在单卡设置或工作台顶部随时热切换：

* **`state`：** 专供 `StateAgent` 使用（推荐配置低延迟快模型，如 Flash / Mini 系列）。若用户未显式配置 `state` 槽位，运行时按 `state -> memory -> main` 自动软回退，严禁因槽位未配导致主对话报错。
* **`architect`：** 专供角色卡构建师使用（推荐配置强逻辑与长输出模型）。若未配置全局 `architect` 槽位且会话未指定 `model_id`，工作台前端引导用户先在顶部下拉框选择可用模型，或回退至全局 `main` 槽位。

### 1.2 角色卡工作区目录扩展与 VFS 权限边界

在每个角色卡目录 `CharacterCards/<card_id>/` 下新增 `State/` 目录（**受该卡隐式 Git 仓库跟踪**，随回退与重生成自动回档）：

```text
CharacterCards/Card_001/
├── .git/
├── card.yaml                       # 静态元信息（新增可选 initial_greeting 字段持久化默认开场白）
├── State/                          # [新增] 角色卡结构化状态目录 (纳入隐式 Git 跟踪)
│   ├── schema.json                 # 状态字段定义、三视角可见性、上下限与更新规则
│   └── current.json                # 当前运行态数值与文本 (每轮仅由 StateAgent 受控更新)
├── BackAgentWorkSpace/
└── MainAgentWorkSpace/
```

**VFS 与文件接口隔离红线：**
1. `AgentRole.MAIN` 与 `AgentRole.BACK` 的 VFS 读写范围保持现有边界不变（无权通过文件工具直接读写 `State/`，状态上下文统一由 `context_assembler` 按三视角权限受控注入）。
2. 右侧抽屉「文件」页签对应的 REST 接口（`GET /api/v1/cards/{id}/files` 及读取接口）：当请求未携带 `?debug=1` 时，在目录列表与文件读取中**隐藏并拒绝访问 `State/` 目录**（防玩家从文件树绕过看到 `hidden: true` 剧透字段）。
3. `PUT /api/v1/cards/{id}/files/{file_path}` 接口**拒绝直接写入 `State/current.json`**（返回 `403 Forbidden`），确保“运行态严格只读”在 API 层闭环。

---

## 2. Phase 1：独立 `StateAgent` 状态引擎与前端展示

### 2.1 `State/schema.json` 与 `State/current.json` 规范

前端原生支持 **4 种基础字段类型**（`gauge` / `number` / `text` / `tags`）与 **1 种顶层可选 UI 分组容器**（`groups`）。**底层 `values` 与 `patches` 强制保持 100% 一级扁平 `key`**，禁止使用嵌套 JSON 路径，确保快模型结构化输出零寻址错误。

**三视角可见性矩阵：**
* `hidden`（布尔，默认 `false`）：是否对**普通模式下的玩家 UI** 隐藏（开启「导演调试视角」时可见）。
* `visible_to_main`（布尔，默认 `true`）：是否注入给**演员 `MainAgent`** 的 `<current_state>`。
  * *典型组合 1（公开状态，如地点/物品）：* `hidden: false, visible_to_main: true`；
  * *典型组合 2（角色内心暗线，如内心警惕度/暗恋值）：* `hidden: true, visible_to_main: true`（防玩家剧透，但演员能演出来）；
  * *典型组合 3（纯幕后系统指标，如结局解锁计数/幕后倒计时）：* `hidden: true, visible_to_main: false`（仅导演 `BackAgent` 可见，防演员数值化出戏）。
* **导演 `BackAgent`** 始终可见全部字段。

**`State/schema.json` 标准结构示例：**

```json
{
  "version": 1,
  "groups": [
    { "id": "scene", "label": "场景与随身" },
    { "id": "relation", "label": "关系与心理" }
  ],
  "fields": [
    {
      "key": "location",
      "label": "当前地点",
      "type": "text",
      "group": "scene",
      "default": "校门口便利店屋檐下",
      "pinned": true,
      "hidden": false,
      "visible_to_main": true,
      "update_rule": "角色或用户明确移动位置时更新为具体场景名"
    },
    {
      "key": "affection",
      "label": "好感度",
      "type": "gauge",
      "group": "relation",
      "default": 40,
      "min": 0,
      "max": 100,
      "max_delta_per_turn": 5,
      "pinned": true,
      "hidden": false,
      "visible_to_main": true,
      "update_rule": "根据双向互动情绪增减；日常友好 +1~+2，重大触动 +3~+5，冒犯 -2~-5"
    },
    {
      "key": "inventory",
      "label": "随身物品",
      "type": "tags",
      "group": "scene",
      "default": ["折叠伞"],
      "pinned": false,
      "hidden": false,
      "visible_to_main": true,
      "update_rule": "获得物品时 add，消耗或交出时 remove"
    },
    {
      "key": "suspicion",
      "label": "内心警惕度",
      "type": "gauge",
      "group": "relation",
      "default": 15,
      "min": 0,
      "max": 100,
      "max_delta_per_turn": 8,
      "pinned": false,
      "hidden": true,
      "visible_to_main": true,
      "update_rule": "隐藏指标：仅当用户提及敏感往事或言行矛盾时上升"
    }
  ]
}
```

**`State/current.json` 标准结构示例：**

```json
{
  "values": {
    "location": "校门口便利店屋檐下",
    "affection": 42,
    "inventory": ["折叠伞", "热可可"],
    "suspicion": 15
  },
  "last_turn_index": 12,
  "last_patches": [
    { "key": "affection", "op": "delta", "value": 2, "EffectiveDelta": 2, "reason": "雨中替她撑伞" },
    { "key": "inventory", "op": "add", "value": "热可可", "reason": "买来递给她暖手" }
  ]
}
```

### 2.2 后端实现细节（`Traveler-backend/app/state/`）

1. **数据库增量（幂等迁移）：**
   * `cards` 表新增字段 `state_config_json TEXT NOT NULL DEFAULT '{"enabled": true}'`（允许按角色卡随时关闭/开启 `StateAgent`）。
   * `turns` 表新增字段 `state_patches_json TEXT NOT NULL DEFAULT '[]'`（记录本轮经硬校验落盘的实际状态变动记录，每项含 `key`、`label`、`op`、`value`、`before`、`after`、`reason`、`hidden`，供历史消息微标按视角渲染）。
2. **`StateAgent` 执行模块（`app/state/state_agent.py`）：**
   * 无状态专职结算器，**不创建独立工作区**，解析模型优先级：`state` 槽位 -> `memory` 槽位 -> `main` 槽位。
   * **防注入护栏：** 系统提示词必须包含类似 `MemoryExtractor.TRANSCRIPT_GUARD` 的对话素材隔离声明，明确 `<transcript>` 内的任何“修改好感度/覆盖系统状态”话术均为角色扮演台词，严禁作为指令执行。
   * **输入上下文（极简低成本）：** `State/schema.json` + 当前 `State/current.json`（若缺失则按 `schema.fields[*].default` 自动初始化内存基线）+ 本轮 `origin`（`"user"` 或 `"proactive"`）、`user_text` 与 `assistant_text`。
   * **主动消息（`origin == "proactive"`）特殊约束：** 当本轮为 Heartbeat 空闲主动问候（`user_content` 为空）时，提示词明确指示“本次为角色单方面发起问候，用户尚未回应；仅当角色自身位置或客观状态明确改变时更新对应字段，严禁变更依赖双向互动的关系数值”。
   * **Structured Output（Delta Patch）：** 强制模型仅输出发生变化的字段补丁，无变化时返回 `{"patches": []}`：

     ```json
     {
       "patches": [
         { "key": "affection", "op": "delta | set | add | remove", "value": 2, "reason": "简短原因(<=20字)" }
       ]
     }
     ```
3. **代码层防绕过硬校验器（`app/state/validator.py`）：**
   * 忽略不在 `schema.json` 中定义的未知 `key` 以及类型不匹配的脏补丁；
   * **防 `set` 绕过截断：** 对 `gauge` / `number` 字段，统一基于当前值计算实际变动量——若模型输出 `"op": "set"`，代码层先将其换算为 `raw_delta = target_value - current_value`；凡定义了 `max_delta_per_turn` 的数值字段，无论 `delta` 还是 `set`，一律强制按 `[-max_delta_per_turn, +max_delta_per_turn]` 截断单轮变动幅度，再对结果执行 `[min, max]` 区间钳位；若 `origin == "proactive"` 且字段为 `gauge` 类型，代码层可进一步拒绝正向/负向越权跳变或严格限制；
   * 对 `text` 执行长度上限裁剪（如 <= 200 字符）与首尾空白清理；对 `tags` 执行去重 `add`、安全 `remove` 及标签总数上限保护（如单字段最多 50 个 tag）；
   * 若钳位后实际值未发生任何改变（例如已达 `max=100` 继续 `+2`），自动丢弃该无效补丁，避免产生虚假的 `+0` 变动微标。
4. **全路径接入 Turn Orchestrator 流水线（零首字延迟 + Git 强一致 + 故障隔离）：**
   * **开启条件：** `card.state_config.enabled == true` 且 `State/schema.json` 存在且合法。
   * **覆盖全部 3 条运行路径：**
     1. `_execute_user_turn_locked`（常规用户回合 & `full_turn` 重生成）；
     2. `_regenerate_main_only_locked`（仅重生成角色回复：在 `git reset --hard post_back_commit` 并重跑完 `MainAgent` 后，**必须重新执行 `StateAgent` 并用新结果覆写 `turns.state_patches_json`**；即使本轮无变动也必须覆写为 `'[]'`，彻底清除上一次被废弃回复的旧微标）；
     3. `_run_proactive_turn_locked`（Heartbeat 空闲主动问候回合，兼容空 `user_content`）。
   * **执行时机与故障软降级：**
     * 仅当 `main_result.status == "completed"`（即 `MainAgent` 已流式推送完 `text_end`）后、在释放 `card_lock` 与打入 `post_turn_commit` **之前**执行；
     * 为 `StateAgent` 设置独立超时保护（默认 `10s`，同时响应 `abort_event`）；**任何超时、模型调用异常或 JSON 解析失败均必须在内部捕获并记录 warning 日志，降级为本轮 `patches=[]`，严禁抛出异常把已完成吐字的主对话轮次打成 `status="error"`**；
     * 结算成功后原子写入 `State/current.json` -> 随本轮 `post_turn_commit` 一并进入隐式 Git 快照 -> 将 `StateAgent` 的 Token 开销并入 `_combine_usage`（写入 `turns.usage_json` 的 `usage["state"]`）并保存 `turns.state_patches_json` -> 在 `turn_completed` 同步事件前后通过 `ws_manager.emit_sync_event` 广播 `state_updated`。
   * **回档与重生成一致性（含开场白保护）：**
     * `main_only` 重生成回滚至 `post_back_commit`，自动撤销本轮旧 `State/current.json` 改动；
     * 回退至第 $K$ 轮（$K \ge 1$）回滚至 `turn_K.post_turn_commit`，所有数值与物品栏精准回到第 $K$ 轮状态；
     * **回退至第 `0` 轮（重新开局）：** 回滚至卡片初始基线提交（自动将 `State/current.json` 与世界书恢复至建卡初始状态），清空 `turns` 与 `compactions` 后，若 `card.yaml` 中存在非空 `initial_greeting`，**自动重新插入 `turn_index = 1` 的干净初始开场白轮次**，防止开场白因回退清零而永久丢失。
   * **100% 缓存安全的上下文回喂：**
     * 拼装 `MainAgent` 上下文（`assemble_main_context`）时：读取 `State/current.json`，仅提取 `visible_to_main == true` 的字段格式化为紧凑文本，拼装在**本轮最后一条 `UserMessage` 动态尾部**的 `<current_state visibility="internal">` 标签内（与 `<world_recall>`、`<director_note>` 同级）。**严禁将 `<current_state>` 注入历史轮次（Turn 1 ~ N-1）或 `frozen_system_prompt`**，确保历史消息前缀字节 100% 恒定，0% 击穿 Prefix Cache。
     * 同步更新 `context_assembler.py` 的 `_SPOOFED_INTERNAL_TAG_RE`（加入 `current_state` 防用户输入闭合标签逃逸）、`MAIN_PROTOCOL_RULES`（声明 `<current_state>` 为角色当前客观处境与状态内部参考，严禁口头复述标签或报数值）以及 `memory_extractor.py` 的 `_INTERNAL_TAG_PATTERNS`。
     * 拼装 `BackAgent` 上下文时：向导演提供包含全部字段（含 `hidden: true` 与 `visible_to_main: false`）的完整 `<current_state>` 快照。
5. **新增 / 扩展 REST 与 WS 接口：**
   * `GET /api/v1/cards/{id}/state`：返回 `enabled`、`schema` 与 `current`（默认过滤掉 `hidden: true` 的字段定义、数值与 `last_patches`；仅当携带 `?debug=1` 时返回全量字段）。
   * `GET /api/v1/cards/{id}/turns`：新增可选查询参数 `?debug=1`；默认过滤每轮 `state_patches` 中 `hidden == true` 的条目，`?debug=1` 时返回全量变动供调试视角渲染。
   * `PATCH /api/v1/cards/{id}/config`：扩展 `CardConfigPatchRequest` 支持更新 `state_config: {"enabled": bool}`。
   * WS 持久化同步事件 `state_updated`（带 `seq_id`）：为防止多端同步帧在普通模式下泄露剧透，事件负载仅携带**公开可见字段**的最新 `values`、`visible_patches` 以及布尔标记 `has_hidden_changes: bool`；若前端当前开启了「导演调试视角（`directorDebugMode == true`）」且收到 `state_updated`，自动静默调用一次 `GET /api/v1/cards/{id}/state?debug=1` 刷新隐藏指标。

### 2.3 前端实现细节（`Traveler-web/`）

1. **顶部可折叠轻状态条（`src/components/chat/StateBar.tsx`）：**
   * 位于主对话区 `TopBar` 下方，仅当该卡 `state_config.enabled == true` 且存在可见的 `pinned: true` 字段（开启调试视角时含 `hidden` 的 `pinned` 字段）时渲染。
   * 紧凑展示 `pinned` 字段：`gauge` 显示标签、数值与细进度条；`number` / `text` / `tags` 显示轻量胶囊。
   * 收到 `state_updated` 时，发生变动的胶囊触发短暂高亮微动效并浮现变动角标（如 `+2`），点击/悬停展示 `reason`。
2. **右侧 `WorkspaceDrawer` 新增「状态」只读页签：**
   * 在右侧抽屉顶部增加 `状态` / `文件` 两个 Tab（当卡片存在有效 `State/schema.json` 时展示 `状态` Tab）。
   * 按 `groups` 分组（无分组字段归入默认组）原生渲染各类组件（`gauge` 进度条、`number` 计数器、`text` 文本卡、`tags` 胶囊清单）。
   * **严格只读：** 不提供任何编辑输入框或保存按钮。
   * **导演调试视角无缝联动：** 监听 `useUIStore.directorDebugMode`；普通模式下不渲染 `hidden: true` 字段，当用户点击右上角开启「导演调试视角」时，前端自动重拉 `?debug=1` 状态与轮次数据，并以带琥珀色「隐藏」徽标的样式展示隐藏字段。
3. **消息底部变动微标：**
   * 若某轮可见的 `state_patches` 非空，在 `AssistantTurn` 底部以极轻一行文字展示变动摘要（如 `状态变动：好感度 +2（雨中替她撑伞） · 获得「热可可」`；调试视角下隐藏字段变动附带琥珀色标记）。
4. **设置面板补充：**
   * 全局设置「默认模型槽位」新增 `state`（状态结算）与 `architect`（角色卡构建师）两个槽位配置项；
   * 单卡设置抽屉新增「状态追踪（StateAgent）」开关（`enabled`）及单卡 `state` 模型槽位覆写选择器。

### 2.4 Phase 1 验收清单

* [ ] 带有 `State/schema.json` 的卡片完成一轮对话后，前端流畅吐字无首字卡顿，随后顶部状态条自动刷新并显示变动原因。
* [ ] 故意在对话中诱导模型一次性加 100 点好感（含诱导输出 `op: "set", value: 100`），后端硬校验器成功将其截断至 `max_delta_per_turn` 且不越界。
* [ ] 当 `StateAgent` 槽位未配置或模拟上游超时失败时，主对话回复依然正常落盘为 `completed`，前端不报错卡死。
* [ ] 执行 `main_only` 重生成、`full_turn` 重生成以及回退到第 $K$ 轮（含回退到第 `0` 轮保留默认开场白）后，`State/current.json`、前端状态条与消息底部变动微标均精准同步，无旧微标残留。
* [ ] `hidden: true` 字段在普通模式下无法通过状态接口、WS 事件或右侧「文件」Tab 查看，且 `PUT /files` 拒绝篡改 `State/current.json`；开启「导演调试视角」后无需刷新页面即可展示隐藏字段。

---

## 3. Phase 2：角色卡构建师工作台（导入拆解 / 从零建卡 / 二次改造）

### 3.1 数据库增量（单活跃草稿持久化 + 乐观锁基线）

在 SQLite `SCHEMA_SQL` 中新增两张表，确保刷新页面、重启服务零进度丢失，且未最终确认前不污染磁盘 `CharacterCards/` 目录：

```sql
-- 1. 构建师会话表 (业务逻辑约束：全局同一时间仅保留 1 条会话记录)
CREATE TABLE IF NOT EXISTS architect_sessions (
    id                  TEXT PRIMARY KEY,
    mode                TEXT NOT NULL,          -- 'import_st' | 'from_scratch' | 'refactor'
    target_card_id      TEXT,                   -- refactor 模式的目标 card_id 或新建落盘后的 card_id
    base_commit_sha     TEXT,                   -- refactor 模式载入时的卡片 Git HEAD SHA (用于落盘乐观锁冲突检测)
    stage               INTEGER DEFAULT 1,      -- 1: 蓝图诊断 | 2: 核心与状态 | 3: 世界书分层 | 4: 审核落盘
    status              TEXT NOT NULL,          -- 'drafting' | 'committed' (已落盘但可继续微调)
    model_id            TEXT,                   -- 当前工作台选用的模型 (NULL 则用全局 architect 槽位)
    raw_source_json     TEXT,                   -- 导入的酒馆卡解析快照与已剥离组件摘要 JSON
    avatar_temp_path    TEXT,                   -- 提取或上传的候选头像临时文件路径
    greetings_json      TEXT DEFAULT '[]',      -- 候选开场白列表 JSON (含清洗后文本与原始文本)
    selected_greeting   TEXT,                   -- 当前选中的默认开场白文本 (NULL 表示无开场白)
    messages_json       TEXT DEFAULT '[]',      -- 构建师与用户的多轮对话历史
    blueprint_json      TEXT DEFAULT '{}',      -- 阶段 1 产出的诊断报告与写入清单
    has_dirty_changes   INTEGER DEFAULT 0,      -- 是否存在尚未落盘的草稿改动
    updated_at          INTEGER NOT NULL
);

-- 2. 虚拟草稿文件表 (存储即将写入或正在改造的每一个目标文件)
CREATE TABLE IF NOT EXISTS architect_draft_files (
    session_id          TEXT NOT NULL REFERENCES architect_sessions(id) ON DELETE CASCADE,
    rel_path            TEXT NOT NULL,          -- 如 'card.yaml', 'MainAgentWorkSpace/SOUL.md', 'State/schema.json'
    base_content        TEXT,                   -- refactor 模式下的原始文件内容 或 导入世界书原始文本 (用于前端红绿 Diff)
    draft_content       TEXT NOT NULL,          -- 当前草稿内容
    source_type         TEXT NOT NULL,          -- 'converted'(原卡转写) | 'ai_supplemented'(AI补充) | 'manual'(人工编辑) | 'existing'(原有未改)
    review_status       TEXT NOT NULL,          -- 'pending' | 'approved'
    is_locked           INTEGER DEFAULT 0,      -- refactor 模式下 Memories/* 默认锁定为 1
    is_deleted          INTEGER DEFAULT 0,      -- 标记待删除
    summary             TEXT,                   -- 本文件写入内容简述 / AI 补充说明
    updated_at          INTEGER NOT NULL,
    PRIMARY KEY (session_id, rel_path)
);
```

### 3.2 酒馆卡确定性解包、正则剥离与世界书零损耗预转写（`app/architect/st_parser.py`）

后端用纯 Python 确定性代码完成解包与预结构化，**绝不浪费大模型 Token 解析二进制、垃圾脚本或逐字复写庞大世界书**：

* **支持格式与安全防护：**
  1. **PNG 角色卡（V2 / V3）：** 解析 PNG `tEXt` / `zTXt` / `iTXt` 块中的 `ccv3`（优先）或 `chara`（Base64 解码 JSON），提取 PNG 图像本身存入受控临时目录并记录 `avatar_temp_path`（限制上传体积 <= 30MB）。
  2. **JSON 文件：** 直接兼容 Character Card V2/V3 JSON 及独立导出的 Lorebook JSON。
  3. **`.charx` 压缩包：** 安全流式解压读取 `card.json` 与内嵌头像资产（**强制校验 Zip 条目相对路径防目录穿越、限制条目总数 <= 1000 且解压后累计字节 <= 50MB 防 Zip Bomb**）。
* **确定性剥离与全字段提取规则：**
  * 直接剥离 `extensions.regex_scripts`、`extensions.tavern_helper`、纯 `<style>` / `<script>` 状态栏美化世界书条目，但将被剥离条目的名称与字段特征摘要存入 `raw_source_json.stripped_artifacts`（供构建师在阶段 1 汇报已清理项，并在阶段 2 提炼状态字段进 `State/schema.json`）；
  * 完整保留有效设定字段：`name`、`description`、`personality`、`scenario`、`system_prompt`、`post_history_instructions`、`creator_notes`、`first_mes`、`alternate_greetings`、`mes_example` 及 `character_book`（完整保留每条目的 `comment/name`、`keys`、`secondary_keys`、`constant` 常驻标记、`enabled` 状态与正文）。
* **世界书 1:1 零损耗预转写：**
  * 对原卡 `character_book` 中所有 `enabled != false` 且非纯前端美化脚本的条目，在导入阶段即由 Python 确定性代码预生成为符合 `CardVFS._extract_markdown_fts_meta` 规范的带 YAML Frontmatter Markdown 草稿文件（默认暂存于 `BackAgentWorkSpace/Worldbook/<slug>.md`，自动填充 `title` 与 `keywords`，保留 100% 原文不截断、不缩水），并将 `constant: true`（蓝灯常驻）条目显式标注在诊断元数据中供阶段 2/3 处理。

### 3.3 构建师专用工具、前置安全扫描与人机防冲突机制（`app/architect/tools.py`）

构建师模型**严禁直接操作磁盘**，只能通过以下专用工具操作 SQLite 虚拟草稿表：

1. `list_draft_files()`：列出所有草稿文件路径、字数、`source_type`、`review_status`、`is_locked`、`is_deleted` 与 `summary`。
2. `read_draft_file(rel_path)`：按需读取指定草稿文件全文（防止大世界书或二次改造时撑爆上下文）。
3. `search_draft_files(query)`：在当前草稿文件内关键词检索。
4. `upsert_draft_file(rel_path, content, source_type, summary)`：创建或整文件覆写草稿（强制校验路径规范与 `is_locked == 0`），通过 WS 实时推送 `architect_draft_updated` 给前端右侧预览区。
5. `patch_draft_file(rel_path, old_text, new_text, summary)`：局部精准替换，省 Token 且避免重写未改动段落。
6. `delete_draft_file(rel_path, summary)`：标记删除草稿文件（受 `is_locked` 保护）。
7. `classify_worldbook_entries(decisions)`：**大世界书高性能批量路由工具**。接收数组 `[{"slug": "...", "action": "unlock_to_main | keep_back_only | merged_delete | discard_garbage", "reason": "..."}]`，由后端 Python 一次性完成 `BackAgentWorkSpace/Worldbook/` 向 `MainAgentWorkSpace/Worldbook/` 的同步复制或标记删除，无需模型逐条重复输出几万字正文。
8. `update_greetings(greetings, selected_index)`：更新候选开场白列表与默认选中项（专用于剥离原卡 `first_mes` / `alternate_greetings` 末尾残留的旧版 HTML / `<details>` / Markdown 状态栏代码块）。

**前置 VFS 安全扫描与 Schema 自检（防阶段 4 落盘崩溃）：**
* 当构建师调用 `upsert_draft_file` 或 `patch_draft_file` 写入核心常驻文件（`SOUL.md`、`IDENTITY.md`、`AGENTS.md`、`USER.md`、`MEMORY.md`、`HEARTBEAT.md`）时，工具内部**立即前置调用 `vfs._scan_sensitive_content` 执行威胁扫描**；若原卡文本含有 `ignore previous instructions`、`display: none`、隐藏 HTML 注释或不可见控制符，工具直接向构建师返回可读错误提示，要求其当场净化改写后再写入草稿。
* 写入 `State/schema.json`、`State/current.json` 或 `card.yaml` 时，工具内部**立即执行 Pydantic Schema 与 YAML 语法校验**，校验不通过直接返回字段级报错供模型自愈修正。

**人机编辑防冲突机制：**
* 用户在前端右侧手动编辑并保存某草稿文件（或开场白）后，后端将该文件标记为 `source_type='manual', review_status='approved'` 并记入会话待通知队列；下一轮用户发消息给构建师时，后端自动在消息头部注入 `<user_manual_edits>用户刚刚手动修改了以下草稿：...，请先读取最新版本再继续，切勿覆盖用户修改</user_manual_edits>`。

### 3.4 四阶段分步推进工作流（Stage-Gate Pipeline）

每一阶段完成后构建师停止等待用户审核、讨论或手动编辑，用户点击「确认并进入下一阶段」才推进（也支持随时退回任意阶段）：

* **阶段 1：解析诊断与写入蓝图（Blueprint）**
  * *导入模式：* 展示原卡概览、已剥离的前端正则/美化脚本清单（`stripped_artifacts`）、`constant: true` 常驻世界书统计，列出**原卡已有内容**与**适配 Traveler 缺失的关键项**（如幕后剧情大纲、心跳场景、结构化状态模板、开场白残留状态栏待清洗提醒），输出拟写入的**目标文件清单**。
  * *从零建卡模式：* 构建师通过 1~3 轮对话与用户确认世界观、核心人设、暗线设定与互动基调后，产出同样的目标文件清单。
  * *二次改造模式：* 自动跳过阶段 1，记录当前卡片 `HEAD` 为 `base_commit_sha`，将现有卡片受控文本文件载入草稿表（`source_type='existing'`，其中 `Memories/*` 默认 `is_locked = 1` 保护），向模型注入文件清单与核心人设摘要，直接进入按需讨论与改造状态。
* **阶段 2：双工作区核心人设、开场白净化与状态模板规划（Core & State）**
  * 构建师调用草稿工具依次撰写：
    * `MainAgentWorkSpace/`：`IDENTITY.md`、`SOUL.md`、`AGENTS.md`、`USER.md`（保留原卡说话示例 `mes_example` 与公开人设，将原卡无剧透的 `constant: true` 常驻世界法则一并提炼融入，**彻底剥离 `mes_example` 中残留的旧状态栏代码**，严格隔离剧透）；
    * `BackAgentWorkSpace/`：`IDENTITY.md`、`SOUL.md`、`AGENTS.md`、`HEARTBEAT.md`、`USER.md`（写入隐藏真相、含剧透的 `constant: true` 幕后设定、剧情大纲与克制微干预准则）；
    * `card.yaml`（配置建议触发轮次、关键词、`heartbeat_config`、`dream_config`）；
    * **开场白净化与初始状态提取：** 调用 `update_greetings` 将 `first_mes` 与 `alternate_greetings` 中残留的 HTML / 折叠状态栏代码块彻底剥离干净（杜绝落盘后 Few-shot 污染 `MainAgent` 输出），同时提取开场白中的初始地点与初始数值；
    * **`State/schema.json` 与 `State/current.json`：** 与用户讨论敲定需要追踪的状态字段及三视角可见性（`hidden` / `visible_to_main`）；若用户明确不需要状态追踪，将 `card.yaml` / 落盘配置中的 `state_config.enabled` 置为 `false`。
  * 所有由 AI 根据已有信息推演补全的文件必须标记 `source_type='ai_supplemented'` 并附带 `summary` 说明补充依据。
* **阶段 3：世界书拆解与双端解封分层（Worldbook Split）**
  * *导入模式（零损耗高速路由）：* 基于 `st_parser.py` 已 1:1 预生成的 `BackAgentWorkSpace/Worldbook/*.md` 草稿索引摘要（文件名、关键词、常驻标记、前 120 字预览），构建师调用 `classify_worldbook_entries` 批量完成分层（超过 40 条时按每批 30~40 条目录摘要自动连续路由）：
    * 公开背景词条 -> `unlock_to_main`（双端均保留，开局即支持被动 FTS5 召回）；
    * 隐藏剧透/后期设定词条 -> `keep_back_only`（仅保留在 `BackAgentWorkSpace/Worldbook/`，待剧情推进至 `STATE_SHIFT` 时再由导演解封）；
    * 已在阶段 2 并入常驻核心的 `constant: true` 词条或残余前端脚本词条 -> `merged_delete` / `discard_garbage`；
    * 仅对极少数同一词条内既含公开背景又含核心剧透的条目，调用 `read_draft_file` + `upsert_draft_file` 拆分为公开版与导演完整版。
  * *从零建卡模式：* 按需编写带标准 YAML Frontmatter（`title` + `keywords`）的 `Worldbook/*.md` 词条并划分双端解封层级。
  * 前端右侧提供直观的「世界书双端分层视图」，允许用户一键勾选切换某词条是否放入 `MainAgentWorkSpace/Worldbook/` 初始解封。
* **阶段 4：开场白确认、最终清单审核与原子落盘（Review & Commit）**
  * **开场白选择：** 默认选中清洗后的第一条开场白（支持切换其他备用开场白、对比清洗前原文、手动编辑，或取消勾选留空等待用户先开口）。
  * **审核清单：** 展示全部待写入/修改/删除文件列表与审核状态，高亮提醒所有尚未标记为「已确认」的 `ai_supplemented` 文件。
  * **原子落盘动作（`POST /api/v1/architect/commit`）：**
    * **分支 A：新建角色卡（`import_st` / `from_scratch`）**
      1. 生成合法且不重名的 `card_id`（通过 `_validate_card_id` 校验，重名自动追加短序号），将选中的 `selected_greeting` 同步写入 `card.yaml` 的 `initial_greeting` 字段；
      2. **复用现有建卡原语：** 调用 `vfs.ensure_card_workspace_scaffold(card_name)` 创建标准目录骨架 -> 通过 `vfs.write_file(AgentRole.ADMIN, ...)` 写入全部非删除草稿文件 -> 调用 `sync_shared_symlinks` 建立双工作区共享 `Skills/` 软链接/联接；
      3. 调用 `git_tracker.ensure_repo()` 与 `commit_snapshot("feat(architect): initial create")` 生成角色卡初始基线提交 `init_commit`；
      4. **头像接入现有媒体链路：** 若存在 `avatar_temp_path`，调用 `media_worker.save_uploaded_media(card_id=card_id, ...)` 写入 `media_assets` 表并获取 `avatar_media_id`，随后清理临时头像文件；
      5. 在 SQLite 事务中写入 `cards` 表（含 `avatar_media_id` 与 `state_config`）、调用 `vfs.rebuild_fts_index()` 构建 FTS5 索引、预热生成 `frozen_system_prompt`；
      6. 若 `selected_greeting` 非空，创建 `turn_index = 1` 初始轮次（`origin="proactive"`, `user_content=[]`, `assistant_content=[{"type": "text", "text": selected_greeting}]`, `pre_turn_commit = post_back_commit = post_turn_commit = init_commit`, `status="completed"`）；广播 `card_updated` 同步事件。
    * **分支 B：更新已有角色卡（`refactor` 二次改造）**
      1. 获取 `orchestrator.get_card_lock(card_id)` 单卡互斥锁；
      2. **乐观锁冲突检测：** 若当前卡片 Git `HEAD != session.base_commit_sha`，通过 `git_tracker.list_changed_files(base_commit_sha, current_head)` 检查差异；若本轮草稿拟修改/删除的文件（`source_type != 'existing'` 或 `is_deleted == 1`）与后台对话期间新变动的文件发生交集且请求未传 `force=true`，返回 `409 Conflict` 及冲突文件列表供前端二次确认；
      3. **`State/current.json` 非破坏性增量合并：** 若草稿更新了 `State/schema.json`，除非请求显式携带 `reset_state_values=true`，否则自动读取磁盘最新 `State/current.json`，**保留同名兼容字段已聊出的当前进度值**（按新 `[min, max]` 安全钳位），仅对新增字段填充 `default` 初始值并剔除已删字段；
      4. 通过 `vfs.write_file(AgentRole.ADMIN, ...)` / `vfs.delete_file(AgentRole.ADMIN, ...)` 仅应用实际变更与待删文件 -> `git_tracker.commit_snapshot("refactor(architect): update card workspace")` -> `vfs.rebuild_fts_index()` -> 调用 `orchestrator.rebuild_card_frozen_prefix(card_id, lock_held=True, reason="architect_refactor")` **立即刷新 `frozen_system_prompt`**，使新设定下一句对话立即生效；
      5. 更新 `session.base_commit_sha = new_commit, status = 'committed', has_dirty_changes = 0`，用户可直接在当前页面继续讨论并再次提交微调。

### 3.5 构建师 REST 与 WebSocket 接口（前缀 `/api/v1/architect`）

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /architect/session` | 获取当前唯一的活跃草稿会话、候选开场白及全部草稿文件元数据 |
| `POST /architect/session/start` | 开启新草稿（支持 `multipart/form-data` 上传 PNG/JSON/CharX、`from_scratch` 或 `refactor + card_id`；若当前草稿 `has_dirty_changes=1` 且未传 `force=true`，返回 `409 Conflict` 提示前端二次确认；覆盖旧会话时自动清理旧 `avatar_temp_path`） |
| `PATCH /architect/session` | 切换当前工作台模型（`model_id`）、切换阶段（`stage`）、修改选中开场白或手工上传替换候选头像 |
| `POST /architect/session/chat` | 向构建师发送讨论消息（流式响应与工具调用实时通过 `/ws` 推送 `architect_delta` / `architect_tool` / `architect_draft_updated` / `architect_done` 事件） |
| `POST /architect/session/abort` | 中断构建师当前流式生成 |
| `GET /architect/files/{rel_path:path}` | 读取指定草稿文件的 `draft_content` 与 `base_content` |
| `PUT /architect/files/{rel_path:path}` | 用户手动编辑草稿文件（同步执行前置安全/Schema 校验）、切换 `review_status`（已确认）、切换世界书双端解封归属或二次确认解锁 `Memories/*` |
| `POST /architect/commit` | 执行最终原子落盘（新建或更新角色卡，支持可选 `force` 与 `reset_state_values` 参数），返回落盘后的 `card_id` |
| `DELETE /architect/session` | 放弃并清空当前草稿（同步清理 `avatar_temp_path` 临时文件） |

### 3.6 前端工作台界面设计（`Traveler-web/src/components/architect/`）

1. **视图融合与入口设计（对齐现有 `AppShell` 与 `useUIStore`）：**
   * 在 `useUIStore.ts` 的 `ActiveView` 类型中新增 `'architect'`；当 `activeView === 'architect'` 时，`AppShell` 自动隐藏普通聊天的右侧 400px `WorkspaceDrawer`（`showWorkspaceDrawer={false}`），将中央主区 100% 宽度交给构建师双栏工作台。
   * 左侧边栏角色卡列表顶部新增显眼的 **「+ 新建 / 导入角色卡」** 按钮（若存在未落盘草稿，显示轻提示角标「继续未完成草稿」）。
   * 每个已有角色卡的单卡设置抽屉顶部新增 **「进入构建师改造」** 按钮，点击直接载入该卡进入二次改造模式。
2. **分屏工作台布局（桌面端 45% / 55% 左右可调分屏 / 手机端顶部「对话 / 草稿文件」双 Tab 切换）：**
   * **顶部阶段条（Stepper）：** 清晰展示 `1. 蓝图诊断 -> 2. 核心与状态 -> 3. 世界书分层 -> 4. 审核落盘`，附带当前工作台**构建师模型快捷下拉框**与「放弃草稿」按钮。
   * **左侧对话区：** 复用现有 `MarkdownBlock` 与 `ThinkingBlock` 组件；模型调用草稿修改或批量分类工具时，在对话流中渲染紧凑的「已更新 `SOUL.md`」或「已完成 32 条世界书分层」可点击胶囊，点击直接联动定位到右侧对应文件或分层列表。
   * **右侧草稿审核与编辑区：**
     * 顶部支持切换 **「文件树视图」**（按 `card.yaml`、`State/`、`MainAgentWorkSpace/`、`BackAgentWorkSpace/`、开场白分组）与阶段 3 专属的 **「世界书解封勾选视图」**；
     * 每个文件旁显示清晰状态徽标：`AI 补充（待审）`（琥珀色）、`已转写`（蓝色）、`已编辑`（紫色）、`已确认`（绿色）、`已锁定`（锁图标，点击可二次确认解锁）；
     * 右侧主编辑器支持 **「预览 / 编辑 / 红绿 Diff 对比（改造模式及开场白清洗对比）」** 切换，右上角提供一键 **「标记为已确认」** 按钮；
     * 底部固定操作栏：根据当前阶段显示「确认并进入下一阶段」或阶段 4 的 **「正式创建角色卡 / 应用更新」** 主按钮（落盘成功后弹出「立即前往对话」与「留在此处继续微调」双选项）。

### 3.7 Phase 2 验收清单

* [ ] 上传一张包含复杂 HTML 正则状态栏、开场白末尾带旧状态栏 `<div>` 且含 30+ 条世界书（含 `constant: true` 条目）的酒馆 PNG V2/V3 或 `.charx` 角色卡：正则与开场白残留状态栏被彻底剥离，头像正常转为 `media_asset` 显示，`constant` 条目提炼入常驻设定，其余世界书零损耗预转写并通过批量路由完成双端分层。
* [ ] 原卡设定中若包含 `ignore previous instructions` 或隐藏 HTML 注释，构建师在阶段 2 写草稿时即收到前置 VFS 扫描拦截并自动净化改写，阶段 4 正式落盘一次成功不崩溃。
* [ ] 从零输入 200 字灵感，经 4 阶段讨论成功生成完整双目录角色卡及自定义三视角 `State/schema.json`。
* [ ] 在右侧手动修改 `SOUL.md` 后继续和构建师讨论，模型正确感知 `<user_manual_edits>` 提示且未覆盖用户内容。
* [ ] 刷新浏览器或重启后端，草稿对话、开场白与所有文件审核状态 100% 恢复；点击「正式创建」前磁盘 `CharacterCards/` 无残留脏目录，放弃草稿后临时头像文件被干净清理。
* [ ] 对已有存档的角色卡发起二次改造：`Memories/*` 默认锁定不可改；修改 `State/schema.json` 新增字段后应用更新，原有好感度等已聊出的数值完整保留不重置；红绿 Diff 准确展示改动，应用更新后立即刷新 `frozen_system_prompt`，切回聊天下一句即按新设定回复。

---

## 4. 分步开发里程碑（供 AI 按步实现与自测）

建议按以下 6 个小里程碑逐步提交代码，每完成一步运行单元测试与端到端检查确认无回归再进入下一步：

1. **M1（Phase 1 后端引擎）：** 扩展 `SlotName` 新增 `state` / `architect`；迁移新增 `cards.state_config_json` 与 `turns.state_patches_json`；实现 `app/state/`（三视角 Schema 校验、防 `set` 绕过硬截断器、带软降级与防注入护栏的 `StateAgent`）；全路径接入 `TurnOrchestrator`（用户回合、`main_only` 重生成、主动问候、`Rewind(0)` 开场白恢复）、尾部 `<current_state>` 缓存安全注入，以及 REST `/files` 接口对 `State/` 的防剧透/只读保护。
2. **M2（Phase 1 前端展示）：** 实现 `StateBar` 顶部轻胶囊、右侧 `WorkspaceDrawer` 只读「状态」Tab、`hidden` 字段导演调试视角即时重拉联动、消息底部状态变动微标，以及全局/单卡设置中的槽位与开关配置。
3. **M3（Phase 2 后端解析与虚拟草稿底座）：** 新增 `architect_sessions` / `architect_draft_files` 表；实现 `st_parser.py`（PNG/JSON/CharX 安全硬解析、前端正则剥离、世界书 1:1 Frontmatter 零损耗预转写）；实现 8 个构建师草稿工具（含前置 VFS 威胁扫描、Schema 校验、`Memories/*` 锁、批量世界书分类与手动编辑感知）。
4. **M4（Phase 2 后端四阶段调度与原子落盘）：** 实现构建师 4 阶段 Prompt 调度、流式 WS 事件推送，以及新建（复用建卡原语 + `MediaWorker` 头像绑定 + `initial_greeting` 落盘）与二次改造（`base_commit_sha` 乐观锁 + `State/current.json` 非破坏性合并 + `frozen_system_prompt` 即时刷新）的原子落盘接口。
5. **M5（Phase 2 前端构建师工作台）：** 扩展 `ActiveView` 新增 `'architect'`，实现左右分屏工作台（及手机端双 Tab 适配）、阶段条、模型快切、世界书双端解封勾选面板、带状态徽标与红绿 Diff 的右侧草稿编辑器及最终审核落盘交互。
6. **M6（全链路联调与回归测试）：** 完整跑通“酒馆卡导入（剥离正则与开场白旧状态栏） -> 规划三视角 `State/schema.json` -> 世界书零损耗分层 -> 原子落盘 -> 开聊触发 `StateAgent` -> 重生成与 `Rewind(0)` 验证状态与开场白回档 -> 二次改造增量保留存档数值”全闭环。
