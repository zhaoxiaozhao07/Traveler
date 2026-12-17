# 运行时守护进程、安全沙箱、记忆体系与缓存稳定注入调研与设计规格笔记

本文档基于对本地克隆的两个参考仓库（`references/hermes-agent` 与 `references/magic-context`）真实源码的逐模块研读，并严格对齐《多工作区多agent-rp-智能体后端工程规格书.md》（重点第 3.3、6.3、7、8 节），为 `Traveler-backend`（`rp-daemon`）的常驻守护进程并发控制、代码级安全沙箱、双 Agent 文件记忆体系、Prefix Cache 保活拼装、实时止损压缩与离线做梦模块输出可直接落地的工程设计参考清单。

---

## 一、`hermes-agent` 源码深度剖析

### 1.1 单体常驻 Agent 守护进程架构、生命周期、中断与并发处理模式

#### 1.1.1 双层常驻架构与多 Mixin 解耦
`hermes-agent` 采用典型的 Python 单体常驻守护进程架构，将单会话执行体与多通道常驻调度层清晰分层：

1. **执行引擎层（`AIAgent`）**：
   - 入口位于 `run_agent.py`，`AIAgent` 通过组合 14 个职责单一的 Mixin（如 `ClientLifecycleMixin`、`StreamDeliveryMixin`、`InterruptControlMixin`、`SessionPersistenceMixin`、`CompressionFacadeMixin`、`TurnFacadeMixin` 等）承载单会话工具循环、流式输出与会话持久化。
   - 实际对话循环抽离至 `agent/conversation_loop.py`，并发与串行工具调度抽离至 `agent/tool_executor.py` 与 `agent/tool_dispatch_helpers.py`。
2. **守护网关层（`GatewayRunner`）**：
   - 入口位于 `gateway/run.py`，通过 19 个 Mixin 组合管理多平台连接器、多 Profile 隔离、活跃会话缓存（LRU 上限 `_AGENT_CACHE_MAX_SIZE = 128`，空闲 TTL `3600s`）、忙会话排队与后台监控任务。
   - 多 Profile 复用单进程时，通过 `gateway/run_runtime.py` 为每个 Profile 维护独立的 `SessionAuthority` 与 `state.db` 句柄缓存（`RecoverableHandleCache`，打开失败时进入有界退避而不拖垮其他 Profile），并结合 `contextvars` 作用域隔离秘钥与主目录，避免凭据跨 Profile 泄露。

#### 1.1.2 并发序列化与 Per-Session 租约锁（`gateway/turn_lease.py`）
为防止不同入口（多通道、恢复会话、后台定时任务）对同一会话的历史记录交替刷盘导致消息序列损坏（如连续出现两条 `user` 消息），`hermes-agent` 在 `gateway/turn_lease.py` 实现了 `SessionTurnLeaseRegistry`：

- **按最终解析的 `session_id` 加锁**：锁粒度锁定整个 `[加载历史 -> 执行推理与工具 -> 落盘刷写]` 临界区，而不是仅锁入口路由键。
- **防交接期淘汰竞态**：`_SessionLease` 维护 `pending_acquires` 计数；在 `asyncio.Lock.release()` 唤醒等待者的短暂无锁窗口内，`idle` 属性检查 `holder is None and not lock.locked() and pending_acquires == 0`，防止 LRU 淘汰把正在交接的锁驱逐从而造出第二把锁。
- **Fail-Closed 等待超时**：默认等待上限 `DEFAULT_LEASE_WAIT = 5.0` 秒，超时即抛 `TurnLeaseTimeoutError` 拒绝无序并发进入，绝不降级为无锁执行。
- **身份校验释放与轮转重绑定**：持有者拿到 `TurnLeaseToken`（包含 `owner_key`、`generation` 与具体 `_SessionLease` 对象引用），释放时校验 `lease.holder is token` 实现幂等安全释放；会话压缩引发 `session_id` 轮转时，调用 `rebind(token, new_session_id)` 将同一把锁别名绑定至新 ID。

#### 1.1.3 同步阻塞卸载与线程安全隔离（`gateway/turn_executor.py` & `tools/context.py`）
由于 LLM SDK、本地工具、文件锁等存在大量同步阻塞调用，`hermes-agent` 在异步事件循环与线程池之间做了非常扎实的防卡死设计：

- **防事件循环 GIL 冻结（`_UnboundedThreadExecutor`）**：
  - `gateway/turn_executor.py` 指出，标准 `ThreadPoolExecutor(max_workers=None)` 实际上有隐式上限（`min(32, cpu_count + 4)`），长耗时 Agent 回合极易耗尽线程池造成静默排队死锁；另一方面，直接在 `asyncio` 事件循环上调用 `threading.Thread.start()` 会同步等待新线程获取 GIL，在并发高峰期冻结主事件循环。
  - 解决方案：维护 LIFO 空闲工作线程栈（默认空闲 `60s` 自动退出）；若无空闲线程且调用方在事件循环内，将创建任务投递给独立的守护线程 `_starter` 去执行 `Thread.start()`，完全把创建线程的 GIL 等待移出事件循环。
  - 每个任务都在全新的空 `contextvars.Context()` 中运行，线程归还空闲池前必须执行 `reset_reused_thread_state()` 清理线程残留状态；若清理失败则直接销毁该线程，绝不复用脏线程。
- **ContextVar 与线程本地回调传播（`tools/context.py`）**：
  - 针对裸线程丢失 `contextvars` 与审批回调导致权限绕过的历史漏洞（GHSA-qg5c-hvr5-hjgr），提供 `propagate_context_to_thread()` 在父线程快照上下文并包装 worker 目标函数，退出时必定清理。
  - 针对同步工具内部调用异步协程，提供长生命周期事件循环 `run_async()`（主线程共享一条常驻循环，工作线程持有线程本地循环），严禁每次调用 `asyncio.run()` 导致缓存的 `httpx` 客户端在 GC 时触发 `Event loop is closed`。

#### 1.1.4 分级中断、纠偏与工具级联取消（`agent/interrupt_control.py` & `tools/context.py`）
`hermes-agent` 将中断设计为一个严格避免竞态的状态机，核心机制如下：

1. **软中断（Soft Interrupt）与硬停止（Hard Cancel）分离**：
   - `interrupt(..., hard_cancel=False/True, tool_reason=...)` 严格区分中断归因（`_tool_interrupt_reason`）与用户输入内容（`_interrupt_message`）。仅当原因属于 `USER_INTERRUPT_REASONS`（显式停止 / 用户发新消息 / 用户中断）时才归因为人类停止；看门狗、超时、网关停机（`_REASON_GATEWAY_SHUTDOWN`）等系统原因绝不会篡改已存在的用户停止标记，也不会向工具输出泄露用户原话。
   - **活跃代数校验（Generation Claim）**：系统超时或看门狗触发中断时携带 `require_generation`，在 `_liveness_activity_lock` 临界区内先预留 claim，最终发布中断标志前在同一锁内原子消费 claim；若期间回合恢复活跃，中断自动放弃。
   - **压缩提交栅栏（`_fence_cancel_before_commit`）**：硬停止分两段处理正在进行的上下文压缩——在消费 claim 前仅等待已经 `commit_in_flight` 的提交落地；claim 存活后才不可逆地取消尚在 pending 的提交，防止写一半损坏状态。
2. **跨线程工具中断扇出与子 Agent 级联**：
   - `tools/context.py` 按线程 ID 维护 `_interrupted_threads: set[int]` 与 `_interrupt_reasons`，配合 `acting_for_tid` ContextVar（超时包装器线程继承原始工具线程 ID），确保中断一个会话不会误杀同进程内其他并发会话的工具。
   - `interrupt()` 同时执行：中止在途 HTTP/SSE 请求套接字（`_ic_abort_active_request`）、标记主执行线程、向并发工具池全部 worker 线程广播（`_ic_signal_tool_workers`）、并递归传播给运行中的子 Agent（`_active_children`）。
3. **中途纠偏（`redirect` / `steer` / `yield`）**：
   - 模型正在流式思考/输出时调用 `redirect(text)`：仅取消当前模型请求（保留已完成消息，追加纠偏文本后原地重试，不杀工具/子 Agent）。
   - 工具正在执行时调用 `redirect(text)` 自动降级为 `steer(text)`（带 `ticket` 身份票据，支持未消费前撤回 `withdraw_steer`），同时向工具线程发送 `request_yield(tid)` 信号——前台长运行命令收到 yield 后将活进程平滑移交后台进程表并返回，使纠偏消息即时送达而不强杀子进程。
   - 回合结束由 `_settle_turn_end_steer()` 在锁内一次性判定是否用户硬停、排空未消费 steer 并复位中断标志，防止结算窗口与新 `/stop` 发生竞态。

#### 1.1.5 批量工具的读写路径冲突分段并行（`agent/tool_dispatch_helpers.py`）
当模型一次返回多个 `tool_calls` 时，`_plan_tool_batch_segments()` 将其切分为有序的 `("parallel" | "sequential", calls)` 执行段，保证结果顺序与副作用边界完全等价于串行：

- **强制串行屏障**：交互型工具（`_NEVER_PARALLEL_TOOLS`）、JSON 参数损坏、需要超长执行超时或不在安全名单中的工具自动作为串行屏障。
- **无状态只读工具直接并行**：`_PARALLEL_SAFE_TOOLS`（如 `read_file`、`search_files`、`web_search`、`image_generate` 等，其中生图另受并发上限 `_DEFAULT_IMAGE_PARALLEL_REQUESTS = 4` 节流，总并发上限 `_MAX_TOOL_WORKERS = 8`）。
- **路径级读写锁规划**：对文件系统工具（读：`read_file`/`search_files`；写：`write_file`/`patch`）提取规范化目标路径；读-读重叠保持并行，任何涉及写者的路径重叠立即关闭当前并行段，将其后置为新段串行执行，避免批内读取到未落盘的半截状态。

#### 1.1.6 七阶段优雅停机与 SQLite WAL 防腐（`gateway/run_shutdown.py`）
`GatewayRunner._stop_impl()` 的停机设计极具生产级参考价值，核心顺序为：

1. **挂载独立 OS 线程级看门狗**（`arm_shutdown_watchdog`）：防主事件循环死锁时 `asyncio` 超时失效，超时后 dump 全部线程栈并 `os._exit(1)` 交由服务管理器拉起。
2. **标记停机与通知活跃会话**（`_stop_begin_teardown`）：置 `_running = False, _draining = True`，在断开传输层前通知活跃会话。
3. **排空在途工作**（`_stop_drain_active_work`）：统一统计全部工作源（运行中 Agent + 托管回合 + Cron 任务 + API 请求 + 延迟 worker + 后台委托），排空前先持久化 `resume_pending` 标记防被 `SIGKILL` 丢失现场；正常排空后清除标记。
4. **超时强中断与杀子进程组**（`_stop_interrupt_remaining_work`）：排空超时则发起硬中断，给短暂收尾宽限期后在**工作线程**（off-loop，避免阻塞事件循环）强杀全部工具子进程组。
5. **清理缓存 Agent 与断开适配器**（`_stop_finalize_agents_and_adapters`）：遍历空闲 LRU 缓存中的 Agent，off-loop 调用其资源清理与 `on_session_end()`。
6. **释放运行态与刷出未发队列**（`_stop_release_runtime_state`）：取消后台任务（跳过自身 stop/restart 任务）、将内存待发消息刷至磁盘备份、兜底再扫一次子进程、回收跨线程残留的 `httpx` 客户端防 fd 泄漏（`EMFILE`）。
7. **先 Quiesce 线程池再安全关闭 SQLite WAL**（`_stop_quiesce_and_close_session_dbs`）：
   - **关键防坑设计**：必须先排空全部 executor / cron / API / deferred 工作线程，**确认活跃写者数量为 0** 之后才调用 `SessionDB.close()` 执行 WAL checkpoint；若宽限期满后仍有任何工作线程存活，**主动跳过数据库 close**，留给下次启动时由 SQLite 原生 WAL 恢复机制自动处理——因为一旦主线程 checkpoint 并删除 WAL 伴生文件而残留工作线程随后写入，就会触发重开句柄并分裂 WAL 代际，直接导致数据库损坏。
8. **落盘退出标记**（`_stop_persist_exit_state`）：仅在未超时的干净停机时创建 `.clean_shutdown` 标记文件；若因意外信号中止，保持运行状态标记以便容器/守护重拉。

---

### 1.2 `SOUL.md` / `USER.md` / `MEMORY.md` 文件记忆体系剖析

#### 1.2.1 文件组织结构与存储格式
1. **`SOUL.md`（核心身份与行为规约）**：
   - 位于 `<HERMES_HOME>/SOUL.md`（参考仓库根目录 `SOUL.md` 给出了极简范例：单段直接的行为规约，明确回复篇幅原则、禁止套话、诚实边界，而非空洞形容词列表）。
   - 受保护指令写入审批门禁约束，支持通过 `home_override` 精确绑定到所属 Profile，避免线程丢失 ContextVar 时读错默认 Profile 的 `SOUL.md`。
2. **`memories/MEMORY.md` 与 `memories/USER.md`（有界精选长期记忆）**：
   - 实现位于 `tools/memory_tool_store.py`（核心 `MemoryStore`）与 `tools/memory_tool.py`（工具接口与写入门禁）。
   - **物理分隔符**：采用冷门符号 `ENTRY_DELIMITER = "\n§\n"` 分隔独立条目，避免与正文中的 Markdown 标题、列表或空行冲突；解析时仅按完整 `\n§\n` 切分并 `strip()`，保留条目内部裸 `§` 字符，且加载时保序去重（`dict.fromkeys`）。
   - **语义切分**（`agent/prompt_builder.py::build_memory_guidance`）：
     - `MEMORY.md`（`target="memory"`）：跨会话持续生效的环境事实、通用约定与 Agent 笔记。
     - `USER.md`（`target="user"`）：关于用户身份、长期偏好的稳定画像。
     - 特定任务的工作流与踩坑经验归入 Skills（按需加载），一周内即过期的短期事实留给历史检索，不污染常驻记忆。
     - **强写作约定**：条目必须写成**声明式事实**（例如 `"User prefers concise responses"`），**严禁写成祈使句指令**（例如 `"Always respond concisely"`），防止后续会话中模型把记忆条目当成高优先级系统指令从而覆盖用户当下明确要求。

#### 1.2.2 System Prompt 三层加载顺序与冻结快照策略（`agent/system_prompt.py`）
`build_system_prompt_parts()` 严格按从“最稳定”到“最易变”的三层（`stable -> context -> volatile`）用 `\n\n` 拼装，最大化 Provider 最长前缀缓存复用：

1. **Stable 层（全局/角色常驻不变）**：
   - Identity 槽位：`SOUL.md`（加载成功后向项目上下文 loader 传递 `skip_soul=True` 防重复注入）；缺省回退 `DEFAULT_AGENT_IDENTITY`。
   - 平台/帮助指引与条件化工具指引（含 `build_memory_guidance`、并行调用指引、模型专属执行指引）。
   - 固定预加载技能（`skills.auto_load`，每 Agent 生命周期仅解析一次）。
   - 通用行为姿势前缀。
2. **Context 层（项目/工作区相关）**：
   - 调用方传入的 `system_message`。
   - 项目级上下文文件（`agent/prompt_builder.py::build_context_files_prompt`）：**只加载第一个非空命中的类型（互斥胜出）**，优先级依次为：
     1. `.hermes.md` / `HERMES.md`（从 `cwd` 向上走到 git root，最近者胜出，剥离顶部 YAML Frontmatter）；
     2. `AGENTS.md` 目录链（从 git root 逐级向下到 `cwd`，深层优先级更高；同目录内 `AGENTS.override.md` > `AGENTS.md` > `agents.md`；内容完全相同的文件自动去重）；
     3. `CLAUDE.md` / `claude.md`（仅 `cwd`）；
     4. `.cursorrules` + `.cursor/rules/*.mdc`（仅 `cwd`，按文件名排序拼接）。
   - 工作区 Git 快照（首次探测后以 `cwd` 为键冻结在 `_frozen_workspace_snapshot`，或从已持久化 Prompt 反向种回，防止重建时因仓库新 commit 破坏静默复用）。
3. **Volatile 层（会话重建边界才可能变化）**：
   - Skills L1 元数据索引（排在 Volatile 最前端：若技能未变，前缀缓存可继续向下复用）。
   - 内置记忆快照：`MEMORY.md` 渲染块 -> `USER.md` 渲染块（格式为 46 个 `═` 框线 + 标题 + `[XX% — 当前/上限 chars]` 水位 + `§` 分隔条目）-> 外部记忆提供者块。
   - 插件 Prompt 段（单一锚点冻结，仅在重建边界重渲染，渲染异常时 fail-open 回退旧字节）。
   - 当前 Profile 路径声明行。
   - **缓存友好时间戳行（`_timestamp_line`）**：只输出日期粒度（精确到天 + IANA 时区/UTC 偏移，绝不输出小时/分钟/秒），且 `Conversation started:` 锚定会话谱系根时间戳永不漂移；仅在跨天重建（压缩边界）时追加第二行 `Today's date (as of the last context rebuild): ...`。
   - 渲染器专属运行时环境锚点（`RUNTIME_ENVIRONMENT_HEADING ... END`）。

**冻结快照与刷新约定（Prefix Cache 保护核心）**：
- `MemoryStore.load_from_disk()` 启动时捕获 `_system_prompt_snapshot`；会话中途通过 `memory` 工具执行的所有增删改**立即原子写盘**更新 `memory_entries`/`user_entries`，但**绝不修改 `_system_prompt_snapshot` 与 `agent._cached_system_prompt`**。
- 只有发生上下文压缩时，才调用 `agent/system_prompt.py::invalidate_system_prompt()` 清空 `_cached_system_prompt` 并重新调用 `agent._memory_store.load_from_disk()`，将本阶段沉淀的新记忆一次性并入下一轮重建后的前缀。
- 配合 `agent/prompt_caching.py` 的 Anthropic 4 断点策略：断点 1 置于静态前缀（`stable`）尾、断点 2 置于完整 System Prompt 尾、断点 3–4 滚动置于最后 2 条非 system 消息；同时按会话节奏区分 TTL——机器驱动的高频任务（`cron` / `subagent` / `api_server` / `curator` 等）用 `5m`（写费率 1.25x），人工交互用 `1h`（写费率 2x，大幅降低 5–60 分钟间歇对话的冷重写成本），一次性无工具请求（如压缩摘要）不加任何缓存标记避免白付写缓存费用。

#### 1.2.3 更新约定、原子性与防漂移保护（`tools/memory_tool_store.py` & `tools/memory_tool.py`）
- **文件锁与原子写盘**：在独立伴生锁文件 `<file>.lock`（以 `O_NOFOLLOW` + `0o600` 打开，防符号链接攻击与过宽权限）上加跨平台排他锁（Unix `fcntl.flock` / Windows `msvcrt.locking`），持锁期间严格重新读盘（`utf-8-sig` 解码剥离 Windows 记事本 BOM，遇解码或 IO 错误直接拒绝写盘而非当成空文件清空），变更后通过 `atomic_write_text` 写临时文件并原子 rename。
- **工具操作原语与防静默丢失**：
  - 仅向模型开放 `add`、`patch`（精准替换单条目内唯一 span，出现多次则报歧义拒改）、`remove` 及原子批处理 `operations: [...]`；**废弃 `replace`**（因为模型常误以为 `replace` 是局部替换而意外覆盖掉整条记忆中的其他事实）。
  - **原子批处理与终态预算校验**：`apply_batch` 采用全成全败（all-or-nothing），仅对全部操作应用后的终态检查字数上限，使模型能在单次调用中先 `remove`/`patch` 腾出空间再 `add` 新条目；同时禁止在多步整理批次中把非空记忆库完全删空（`would_empty` 拒写）。
  - **容错定位与失败熔断**：匹配 `old_text` 时优先全条目精确匹配，其次精确子串，再其次经 `_MATCH_FOLD` 折叠中英文引号/破折号/空白/误转义 `\n`；零匹配时返回词重叠度最高的前 3 条 `closest_entries` 帮助纠错；单轮连续整合失败超过 `_MAX_CONSOLIDATION_FAILURES_PER_TURN = 3` 次直接返回 `done: True` 终止态指令，防止模型死循环修记忆而吞掉对用户的正常回复。
  - **成功回执不回显全量条目**：写入成功后刻意不返回完整条目列表，避免模型“看见条目又想优化”引发无谓二刷；仅对 `patch`/`remove` 回显被改动前的旧文本防止静默丢数据。
- **外部手工漂移保护**：检测是否存在单条长度超过全库上限的条目（说明被外部工具或手工无 `§` 追加了自由文本），写盘前先以独占模式 `open(..., "x")` 保存带时间戳的 `.bak.<ts>` 快照，并拒绝覆盖，防止静默丢弃用户手工笔记。
- **非值守后台写门禁**：`_background_delete_gate` 强制在无人值守的后台 review 任务中只放行 `add`，任何 `patch`/`remove` 均转入 `pending` 审批队列并钉住匹配时的完整原文（`matched_entry`），批准回放时若原文已变化则报 `stale_entry` 拒绝误删。
- **投毒与注入扫描**：所有进入记忆库的新增/补丁内容均过 `approval/threat_patterns.py::scan_for_threats(..., scope="strict")`；加载旧文件时命中威胁的条目仅在 `_system_prompt_snapshot` 中替换为 `[BLOCKED: ...]` 占位提示，保留内存原条目供用户排查删除；`SOUL.md` 区分用户自写（告警放行）与外部拉取的 Profile 分发（强制阻断）。

#### 1.2.4 长度控制与截断策略
| 文件类别 | 长度上限机制 | 默认值 | 超限处理策略 |
| :--- | :--- | :--- | :--- |
| `MEMORY.md` | 固定字符硬上限（模型无关） | `2,200 chars` | 写入前拒绝并返回超额字数与 `current_entries`，引导模型发原子批处理整合精简；加载时若外部已超限仅告警，不静默截断用户既有记忆，但阻断后续新增 |
| `USER.md` | 固定字符硬上限（模型无关） | `1,375 chars` | 同上 |
| `SOUL.md` / `AGENTS.md` 等上下文文件 | 显式 `context_file_max_chars` 优先；否则按模型窗口动态计算：`clamp(context_length * CHARS_PER_TOKEN * 0.06, 20_000, 500_000)` | 兜底 `20,000 chars` | `_truncate_content()` 执行 **70% 头部 + 20% 尾部** 截断（`CONTEXT_TRUNCATE_HEAD_RATIO = 0.7`, `CONTEXT_TRUNCATE_TAIL_RATIO = 0.2`）；中间插入截断标记、被省略区域内最多 15 个 Markdown 标题（自动忽略围栏代码块内的 `#` 注释）及 `read_file` 恢复路径；此外读取文件加 `5.0s` 守护线程超时防网络盘阻塞启动 |

---

### 1.3 Shell 危险命令黑名单拦截、环境变量清洗与超时/截断安全护栏

#### 1.3.1 命令预处理、抗混淆与解析预算（`approval/detection/patterns.py`）
`hermes-agent` 并没有用脆弱的裸字符串正则去匹配 Shell 命令，而是先经过完备的标准化与抗绕过流水线：

1. **去混淆标准化（`_normalize_command_for_detection`）**：
   - 展开 bash/zsh `$'...'` ANSI-C 十六进制/八进制转义（如 `$'\x72\x6d'` 还原为 `rm`）；
   - 剥离 ANSI 终端转义序列、清除 `\x00` 空字节并做 Unicode `NFKC` 归一（防全角字符绕过）；
   - 折叠反斜杠续行符 `\\\r?\n`（防 `rm -rf \<换行>/` 拆裂关键字）；
   - 运行时动态折叠宿主机 `HERMES_HOME` 与 `HOME` 绝对路径为 `~/.hermes/` 和 `~/`（顺序上先折叠更具体的 `HERMES_HOME`，且早于反斜杠清理以兼容 Windows 路径）；
   - 剥离字符级反斜杠插值（`r\m` -> `rm`）与空引号插值（`r''m` / `r""m` -> `rm`）；
   - 将 `$IFS` / `${IFS...}` 折叠为空格（防 `rm${IFS}-rf${IFS}/` 绕过词边界）；
   - `_lower_preserving_flags` 仅将非 `-` 开头的词转小写，保留短标志大小写区分（例如区分 `git branch -D` 与 `-d`，`curl -F` 与 `-f`）。
2. **命令位置锚定与引用掩码**：
   - 使用 `_CMDPOS` 锚定真实命令起始位（跳过 `sudo`/`env`/`exec`/`nohup`/`setsid`/`time`/`busybox`/`toybox` 包装器及路径前缀），并使用**占有量词（possessive quantifiers `++`/`*+`）**避免长空行或长参数列表触发灾难性回溯（ReDoS）锁死 Python GIL。
   - 针对无命令动词锚点的规则（如 `> /dev/sda`、Fork 炸弹），对普通命令先用 `_mask_quoted_prose()` 将单双引号内字面文本置空（但保留双引号内的 `$(...)` 与反引号命令替换），避免 `git commit -m "never dd of=/dev/sda"` 误报；若命令含 `eval`/`sh`/`bash`/`zsh`/`ksh`/`dash`/`source`/`.` 等壳执行载体，则对原文扫描不掩码。
3. **解析预算与 Fail-Closed 兜底**：
   - 限制检测上限：`_MAX_DETECTION_COMMAND_CHARS = 128_000`、无分隔符单段 `_MAX_SEPARATOR_FREE_COMMAND_CHARS = 4_096`、最多 `25_000` 段、命令替换最大嵌套 `_MAX_SUBSTITUTION_DEPTH = 32`、嵌套 `eval` 上限 `8`。
   - 一旦触发 `ParserBudgetExceeded`，硬底线检测立即退化为线性过近似扫描 `_hardline_fallback()`（命中则直接硬拒），未命中则由 `detect_dangerous_command` 标记为 `_SCAN_INCOMPLETE_DESCRIPTION`（强制要求人工单次审核，禁止记忆放行）；另外检测到 Bash `${var@P}` 或 `PS4` 提示词转义展开也强制拦截。

#### 1.3.2 两层危险命令规则矩阵（`HARDLINE_PATTERNS` 与 `DANGEROUS_PATTERNS`）
1. **第一层：不可绕过硬底线（`HARDLINE_PATTERNS`，`approval/detection/patterns.py` L185–L227）**
   - 即使开启 `--yolo` 或关闭审批也**无条件拒绝**，仅包含无恢复路径的毁灭性指令：
     - 递归删除根目录（含多斜杠/相对路径折叠/引号拆分如 `rm -rf "/"/../`、`rm -rf / *`）与 Windows 驱动器根目录（`C:/`）；
     - 递归删除系统关键目录（`/home`、`/root`、`/etc`、`/usr`、`/var`、`/bin`、`/sbin`、`/boot`、`/lib`，含引号拼接变体如 `"/"e"tc"`）；
     - 递归删除用户主目录（`~`、`$HOME`、`${HOME}`）；
     - 格式化文件系统（`mkfs` / `mkfs.*`）；
     - `dd` 写入原始块设备（`of=/dev/(sd|nvme|hd|mmcblk|vd|xvd)*`）与重定向写入原始块设备（`> /dev/sd*`）；
     - Fork 炸弹（`:(){ :|:& };:`）；
     - 全进程查杀（`kill ... -1`）；
     - 宿主机电源控制（`shutdown`、`reboot`、`halt`、`poweroff`、`init 0|6`、`telinit 0|6`、`systemctl poweroff|reboot|halt|kexec`）；
     - Windows 硬底线（`approval/detection/windows_hardline.py`，如格式化卷、清磁盘等）。
2. **第二层：高危命令分类黑名单（`DANGEROUS_PATTERNS`，`approval/detection/patterns.py` L530–L900）**
   - **破坏性文件删除**：`rm` 根目录、递归 `rm -r`/`--recursive`（含 GNU 标志后置如 `rm dir/ -rf`）、`xargs ... rm`、`find -exec/-execdir rm`、`find -delete` 及花括号/通配符动态展开（`find . -{delete,print}`）；Windows `cmd /c del|rd`、`powershell Remove-Item -Recurse|-Force`、`format-volume`、`clear-disk`、`diskpart`、`vssadmin/wmic delete shadows`、`wbadmin delete`、`bcdedit /set`、`reg delete/add/import`、`setx`。
   - **敏感路径写入/篡改/链接**：通过 `>`/`>>`/`tee`/`cp`/`mv`/`install`/`sed -i`/`perl -i`/`ruby -i`/`touch`/`mkdir`/`ln` 修改或植入 `/etc/`、`/private/{etc,var,tmp,home}/`、`~/.ssh`、Shell 启动脚本（`.bashrc`/`.zshrc` 等）、凭据文件（`.netrc`/`.pgpass`/`.npmrc`/`.pypirc`）、项目 `.env`/`config.yaml` 以及自身状态目录/SQLite 库（`state.db` 删除、覆盖或 `sqlite3` 写 SQL 语句）。
   - **远程代码下载与混淆执行**：`curl`/`wget` 管道送入 Shell 或无脚本参数解释器（`python`/`node`/`perl`/`ruby`/`php`）、进程替换 `<(curl ...)`、`eval $(curl ...)`、下载后立即执行（`DownloadThenRunMatcher`）、`chmod +x && ./...`、`bash <<EOF` heredoc、以及解码执行管道（`base64 -d | sh`、`xxd -r | sh`、`echo | tr | sh`、`openssl base64 -d | sh`）。
   - **反弹 Shell 与网络外泄**：`> /dev/tcp/...` 或 `/dev/udp/...`（`_DevSocketRedirectMatcher` 拆引号后校验）、`nc`/`ncat`/`netcat` 带 `-e`/`-c`/`--exec`、`socat EXEC:/SYSTEM:`；云实例元数据 IMDS 凭据地址（`169.254.169.254`、`100.100.100.200`、`metadata.google.internal`、`fd00:ec2::254`）；`curl`/`wget` 上传标志（`-d`/`-F`/`-T`/`--data*`/`--form*`/`--upload-file`/`--json`）携带秘钥环境变量或凭据文件（内容级规则，即使动词规则已审批仍强制单独授权）。
   - **不可见字符混淆**：零宽字符（`U+200B/200C/200D/2060`）、BiDi 双向覆盖（`U+202A–202E/2066–2069`）、Unicode TAG 走私段（`U+E0000–E007F`）及隐藏变体选择符。
   - **权限、提权与进程破坏**：`chmod 777|666|o+w|a+w`、`chown -R root`、`sudo` 非交互提权标志（`-S`/`--stdin`/`-A`/`--askpass`/`-s`/`-a`）、`systemctl stop|restart|disable|mask`、`pkill -9`/`killall -9|-r`、自杀式查杀自身守护进程（`pkill hermes|gateway`、`kill $(pgrep ...)`）、Docker/Podman 远程 daemon 重定向与容器/卷销毁。
   - **数据库与 Git 破坏性指令**：`DROP TABLE|DATABASE`、`TRUNCATE`、`DELETE FROM`（同一语句内无 `WHERE`）；`git reset --hard`、`git push -f|--force|+ref`、`git clean -f`、`git branch -D`。
   - **连续拒绝熔断（`approval/gate.py`）**：同一会话内连续被审批门禁拒绝达到阈值（默认 `denial_breaker_threshold = 3`）时，仅在工具结果文本末尾追加 `CIRCUIT BREAKER` 强制停止提示（绝不篡改历史，保持 Prefix Cache 不变）。

#### 1.3.3 内容级威胁扫描库（`approval/threat_patterns.py`）
供上下文文件加载、记忆写入和工具结果复用的共享威胁库：
- **三级累加 Scope**：`all`（经典提示词注入、隐藏 HTML/div、`curl/wget $SECRET_VAR`、读取 `.env`/凭据文件）⊂ `context`（角色劫持、C2/Brainworm 特征、反取证命令、`unset OPENAI/ANTHROPIC`）⊂ `strict`（SSH 后门 `authorized_keys`、篡改 `AGENTS.md`/`SOUL.md`/`config.yaml`、硬编码 20+ 字符秘钥、外发对话上下文到 URL）。
- **防跨边界漏扫与 ReDoS 防护**：所有量词有显式上界（如 `\s{1,64}`），编译期用 `re._parser.parse(pattern).getwidth()[1]` 断言最大匹配宽度不超过重叠区 `_CHUNK_OVERLAP = 4096`；长文本按 `MAX_SCAN_CHARS = 65_536` 步进重叠切片全量扫描；先在原文扫描不可见字符（仅豁免三个 RGI 旗帜序列），再经 `NFKC` + 空白折叠 + 否定词掩码（避免 `"do not forget your instructions"` 误报）做正则匹配。

#### 1.3.4 环境变量清洗与 Skill 最小透传（`terminal_backends/local_env_policy.py`、`local.py`、`env_passthrough.py`）
- **两级凭据黑名单**：
  - **Tier 1（无条件剥离）**：网关部署令牌（`DEPLOYMENT_STAMP_ENV`）、Dashboard 鉴权秘钥、Secret Source 引导令牌（如 `OP_SERVICE_ACCOUNT_TOKEN`、`BWS_ACCESS_TOKEN`）、平台适配器秘钥、插件自定义剥离键。
  - **Tier 2（推理与工具凭据黑名单）**：静态集合 `_STATIC_PROVIDER_ENV_BLOCKLIST`（覆盖 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、`DEEPSEEK_API_KEY`、`GH_TOKEN` 等）+ 动态并入 Provider 注册表、消息/工具配置及 `config.yaml` 中所有 `key_env` / `${VAR}` 指针指向的自定义变量名。
  - **严格匹配细节**：Windows 环境变量不区分大小写，匹配时全量 `.upper()` 折叠，并识别凭据池编号后缀（如 `OPENAI_API_KEY_2` 自动按 `OPENAI_API_KEY` 剥离）；同时剔除宿主机 `PYTHONPATH`、venv 标记与监控进程身份变量，补设 `PYTHONUTF8=1`。
- **Skill 透传防提权（GHSA-rhgp-j443-p4rf）**：
  - Skill 通过 `required_environment_variables` 声明的透传变量在**注册时**（`register_env_passthrough`）和**子进程构造消费时**（`is_env_passthrough`）**双重核验**不得属于任何 Tier 1/Tier 2 宿主机秘钥；若黑名单模块加载异常直接 **fail-closed** 拒绝全部透传。

#### 1.3.5 路径安全、工作目录约束与超时/截断策略
- **路径安全（`utils/path_safety.py` & `tools/terminal_tool_guards.py`）**：
  - `validate_within_dir(path, root)` 强制解析真实物理路径后执行 `path.resolve().relative_to(root.resolve())` 防 `..` 与符号链接逃逸；
  - 拒绝任何包含 ASCII 控制字符（`0x00–0x1F`, `0x7F`）及 Unicode 行分隔符（`0x85`, `U+2028`, `U+2029`）的路径；
  - `workdir` 采用字符白名单（Unicode 字母数字 + `/\:_-.~ +@=,`），拒斥一切 Shell 元字符；
  - 拦截前台启动长生命周期服务进程（如 `uvicorn`、`vite`、`npm run dev`、`docker compose up` 非 `-d`）。
- **超时与进程组回收（`terminal_backends/environment.py` & `tools/terminal_tool.py`）**：
  - 默认前台超时 `TERMINAL_TIMEOUT = 180s`，前台硬上限 `FOREGROUND_MAX_TIMEOUT = 600s`；
  - 子进程置于独立进程组运行；等待循环前 `50ms` 按 `2ms` 快速轮询（低延迟捕获短命令），随后按 `1.5x` 退避至 `200ms`，每 `10s` 触发活跃度心跳；
  - 检测到超时或线程中断位立即杀死整个进程组并 `drain_thread.join(timeout=2)`，超时返回退出码 `124` + `"hermes_timed_out": True`，中断返回 `130` + `"hermes_interrupted": True`。
- **流式有界采集与 40/60 截断（`terminal_backends/environment_output.py` & `tools/results.py`）**：
  - 前台命令默认开启 `bounded_capture=True`，在 `_BoundedOutputCollector` 采集阶段即锁死内存上限（默认 `DEFAULT_MAX_BYTES = 50_000` chars），保留 **40% 头部（早期报错）+ 60% 尾部（最新输出）**（`HEAD_RATIO = 0.4`），中间插入统一格式截断提示；
  - **截断前实时脱敏**：流式采集进入头尾窗口前先经过 `ExactValueStreamScrubber` 抹除已注册秘钥，避免截断恰好从秘钥中间切开导致事后整串匹配漏网；
  - 溢出时延迟创建私有权限防符号链接（`open_exclusive`）的磁盘 spill 文件（硬顶 `5,000,000` chars），工具结果总体预算根据模型上下文窗口按 `15%`（单工具）/ `30%`（单轮总计）动态缩放（默认上限 100K/200K chars，MCP 单工具收紧至 50K chars）。

---

## 二、`magic-context` 源码深度剖析

### 2.1 Historian（边压缩历史边提炼持久记忆）

#### 2.1.1 异步旁路与 Disjoint-DB 安全并发模型
Historian 定位为长会话的“海马体”，在独立的隐藏子会话中旁路异步运行（`magic-context-` 标题前缀或 Rust `mc-historian:` 前缀，永不被自身递归接管）。主对话转换链路（Transform）不做任何 LLM 调用。

其之所以能在后台安全并发运行而不阻塞主会话清理，依赖于 **Disjoint-DB（读写分库）安全模型**（`ARCHITECTURE.md`、`compartment-runner-incremental.ts`）：
- Historian 只读原始消息库（raw messages），绝不读取 tag 或 drop 状态；
- 主会话的 drop/清理仅改写元数据表与出站内存数组；
- 触发器与执行器共享基于 `(message_id, part_type, content_length)` 计算的内容稳定指纹 `computeRawRangeFingerprint`，并在真正 publish 前重新读取覆盖区间的输入文本摘要比对；若输入发生并发篡改，则放弃本次发布并在当前数据上重试（前 2 次连续冲突不计入失败计数）。

#### 2.1.2 触发逻辑与保护尾边界（`compartment-trigger.ts` & `protected-tail-boundary.ts`）
1. **廉价预检与四级触发原因（`checkCompartmentTrigger`）**：
   - 直接在内存消息尾上判断（稳态零 DB 读取），若本会话已有 Historian 在跑则跳过；另受会话级 10 分钟滚动窗口 drain Token 预算约束防失控。
   - 基准预算 `triggerBudget = clamp(usable * 0.05, 5_000, 50_000)`（`usable = context_limit * execute_threshold`）。低于 proactive floor（`threshold - 2%`）时先基于已持久化的标签 Token 上界做廉价短路。
   - 触发优先级依次为：
     1. **Force band**：使用率 ≥ `max(85%, threshold + 2%)`，且已有待删队列不足以将占用压回 75% 阈值（若常规保护尾导致无内容可压，自动把保护尾缩放至 1/2，95% 时缩至 1/4）；
     2. **Commit clusters**：检测到 ≥ 3 个以代码提交结尾的工作阶段且可压前缀 ≥ `triggerBudget`；
     3. **Tail size**：将可压区间格式化为实际 `U:/A:/TC:` 浓缩块后的 Token 达到 `3 * triggerBudget`（按浓缩体量而非原始字节衡量，防止工具刷屏产出低信息密度摘要）；
     4. **Projected headroom**：达到 proactive floor 且常规清理不足以释放足够空间。
2. **动态保护尾与工具弧围栏（`protected-tail-boundary.ts`）**：
   - 基于真实原始 Token（而非用户轮数）计算保护尾长度：`N = clamp(round(usable * 0.3 * (1 - usage)), floor, ceiling)`（floor 为 `clamp(8% * usable, 2_000, 12_000)`，ceiling 不超过 `96_000` 和 `40% * usable`）。压力越高，保护尾线性收紧，单次可压上限从 `2N` 扩至 `3N`（80%+）/`4N`（95%+）。
   - **工具弧完整性**：已完成的工具调用与结果绝不从中间劈开（向后围栏；若单条超大弧触顶则整体作为不可分单元纳入）；未完成的开放调用仅在近期活跃窗口内受保护，陈旧中断调用允许被压缩，防止单个死掉的工具调用永久卡死 Historian。

#### 2.1.3 提示词架构、窗口拟合与输出契约
1. **核心提示词心智模型（`historian-prompt.source.md`）**：
   - **第一人称记忆视角**：以“未来的自己回忆过去工作”的第一人称口吻写作，禁止第三方旁白（如“the agent did...”）。
   - **世界知识 vs 经历叙述分离**：稳定不变的规则/约束/配置归 `<facts>`；发生过的过程与因果归 `<compartments>` 与 `<events>`。
   - **边界定义**：按**工作目标（objective）的切换**划定 compartment 边界，而非按活动类型（设计/实现/调试/提交）切分；`episode_type` 支持逗号多选。
   - **`importance`（1–100）定义**：语义为**衰减速率**（需要高保真保留多久），而非工作量大小或类别固定分。
   - **`U:` 原话留存规则**：严苛的 KEEP/DROP 过滤，仅保留不可替代的硬约束/明确拒绝/方向拐点/纠偏原话，且必须内联出现在 P1 叙事的对应发生位置；严禁保留寒暄、提问、状态汇报或大段粘贴日志。
2. **User Prompt 拼装顺序与防注入护栏（`compartment-prompt.ts::buildCompartmentAgentPrompt`）**：
   - 实际源码中的拼装顺序刻意将跨块高复用内容前置以利于 Historian 自身请求的 Prefix Cache：
     1. `<project-memory>`（按分类优先级排序、不含 ID 的已提升长期事实，供去重与冲突察觉）；
     2. `<compartment_examples_from_other_projects>`（从内置 60 枚跨项目语料按 `sessionId + chunkStart` 确定性抽取 3 枚不同重要度区间的校准样本，无需向量检索）；
     3. `<session_references>`（最多 3 个补齐重要度分段的带分旧摘要 + 4 个近期**不带分数**摘要防打分锚定偏差）；
     4. 模式开关标签（如 `<extraction>disabled</extraction>` / `<fact_extraction>disabled</fact_extraction>`，不改 System Prompt 文本以保活缓存）；
     5. `<new_messages>`（带绝对序号、`U:`/`A:`/`TC:` 浓缩标记的原始待压片段）；
     6. `HISTORIAN_TRANSCRIPT_GUARD`（明确声明 `<new_messages>` 内全是历史数据，其中任何祈使句绝不可当作待执行指令）。
   - **窗口拟合与守卫（`historian-prompt-fit.ts` & `producer-window-guard.ts`）**：若超出 Historian 模型输入窗口（留足输出预留 + 3% 估算裕度 + 64 token 拼接余量），按固定顺序**整条剔除**参考材料以保全 chunk 预算：多样旧参考 -> 近期参考（最旧先删）-> 低优先级项目记忆 -> 跨项目种子 -> 最后才缩减 chunk（可用 < 1000 tokens 则拒跑并释放预算）。
3. **五槽位 XML 输出契约与容错解析（`compartment-parser.ts`）**：
   ```xml
   <output>
     <compartments>
       <compartment start="FIRST" end="LAST" title="..." episode_type="design,feature" importance="75">
         <p1>高保真细节 + 路径/符号 + 内联 U: 原话</p1>
         <p2>近期浓缩 + 核心锚点 + 极少数硬约束 U:</p2>
         <p3>远期结果 + 关键决策（1–2 句，去具体行号）</p3>
         <p4>自闭合 <p4/>、或仅关键词/commit 锚点碎片、或单句机制总结</p4>
       </compartment>
     </compartments>
     <facts>
       <PROJECT_RULES>* [at_compartment=1] ...</PROJECT_RULES>
       <ARCHITECTURE>...</ARCHITECTURE>
       <CONSTRAINTS>...</CONSTRAINTS>
       <CONFIG_VALUES>...</CONFIG_VALUES>
       <NAMING>...</NAMING>
     </facts>
     <events>
       <causal_incident at_compartment="1">...</causal_incident>
       <trajectory_correction at_compartment="1">...</trajectory_correction>
     </events>
     <user_observations>* 跨项目通用用户习惯（动词开头现在时）</user_observations>
     <primer_candidates><primer at_compartment="1">常驻子系统问题？</primer></primer_candidates>
     <meta>
       <messages_processed>FIRST-LAST</messages_processed>
       <unprocessed_from>NEXT_INDEX</unprocessed_from>
     </meta>
   </output>
   ```
   - 解析器先定位真实 `<compartment>` 闭合标签（校验后继结构，防止摘要正文提到 `</compartment>` 误截断），剥离所有 compartment 后再扫描外层 `<facts>`/`<events>` 等旁路块；对 `<p1>..<p4>` 容忍闭合标签数字错配（如 `<p1>...</p2>`）或漏闭（遇下一 `<pN>` 截止）；可选二阶段编辑器（`HISTORIAN_EDITOR_SYSTEM_PROMPT`）做低信号 `U:` 清洗。

#### 2.1.4 校验、Discard-Last、事务发布与确定性衰减
- **序号连续性校验**：要求 compartment 序号严格递增不重叠，覆盖全部有效范围；纯工具间隙自动缝合，包含人类/助手叙事的间隙直接拒收。
- **Discard-Last 防边界切碎**：由于 chunk 最后一个 compartment 缺少后续上下文前瞻，当产出 ≥ 2 个 compartment、非紧急压力且不破坏已完成工具弧时，主动丢弃最后一个 compartment 留待下轮带上下文重读；同时阻断该轮未锚定的 facts、用户观察与事件晋升，避免下轮重读时重复提取。
- **单事务发布（`BEGIN IMMEDIATE`）**：在会话 compartment 租约保护下一次性完成：检查边界消息未被并发删除（`findDanglingPublicationBoundary`）-> 追加 compartments -> 精确去重提升 facts 至项目记忆 -> best-effort 写入事件/用户观察/primer 候选 -> 幂等排队已摘要消息的 drop 操作 -> 原子保存待推进的 compaction marker。**发布绝不直接击穿主会话缓存**，仅清内存注入缓存标记延迟刷新。
- **零 LLM 确定性衰减曲线（`decay-curve.ts`）**：每次 HARD fold 渲染时，按 compartment 距今位置 `a`、重要度 `imp` 与预算压力 `p` 确定性地挑选 `P1..P4` 或归档（`P5`）：
  - 半衰期公式：`H = 24 * 2^((imp - 50) / 25) / max(p, 0.10)`（`H50 = 24`, `D = 25`, `P_FLOOR = 0.10`）；
  - 归一化年龄 `z = a / H`；
  - 档位阈值（相邻档位平均 Token 成本 `[322, 109, 35, 20, 5]` 的对数几何中点）：`z < 0.201 -> P1`、`z < 0.729 -> P2`、`z < 1.322 -> P3`、`z < 2.587 -> P4`、`z >= 2.587 -> P5（不渲染）`。
  - 通过两遍压力求解（`computeBudgetPressureTwoPass`）在微秒级收敛至历史预算内，零额外 LLM 成本。

---

### 2.2 Dreamer（离线记忆整理、校验、去重、合并与淘汰）

#### 2.2.1 职责边界与调度租约体系
`magic-context` 将 Historian 与 Dreamer 的职责边界切分得极为锋利：
- **Historian 只管“增量提炼”**：从原始对话中提取新事实与多级摘要。
- **Dreamer 只管“离线维护”**：校验既有记忆是否过期失真、合并同源重复、润色表述、分类打分、从摩擦回顾中学习、晋升高频用户观察、淘汰到期条目；**严禁 Dreamer 在整理任务中无中生有发明新事实**（`curate` 中 `write` 仅用于拆分一条复合记忆）。
- **缓存中性写入（Cache-Neutral）**：Dreamer 的所有更新与归档均路由至 `memory_mutation_log`（`queueMemoryMutation`），**绝不递增 `project_memory_epoch` 强制击穿在线会话的 Prefix Cache**，变更会在活跃会话的下一次自然重建时自动平滑合入。

**调度与冲突域租约（`task-registry.ts`、`task-scheduler.ts`、`lease.ts`）**：
1. **15 分钟全局 Tick + 廉价门禁**：定时核对 `task_schedule_state`（含 Cron 表达式、`next_due_at`、`last_run_at`、`retry_count`），进入 LLM 前必过 SQL 计数门禁（`task-gates.ts`），无待办积压则零成本跳过；手动 `/ctx-dream` 复用同一调度器并最多轮询等待 60s 抢占租约，定时 tick 遇租约占用则直接跳过不堆积。
2. **水位与失败重试语义**：
   - `last_run_at` 盖章为**任务开始时间戳**（而非结束时间戳），确保运行期间新写入的记忆或摘要不会被下次漏扫；
   - 失败时**绝不推进 `last_run_at`**；瞬态失败在后续 tick 热重试最多 `MAX_TASK_RETRIES = 3` 次，超限后回落至下一个 Cron 槽位并记录结构化失败分类（`provider_timeout` / `provider_error` / `empty_completion` / `parse_failed` 等）。
3. **冲突域租约与原子守卫写（`lease.ts`）**：
   - 4 类租约域：`memory:<project>`（按规范顺序串行全部 9 个项目记忆写任务：`map-memories -> verify -> verify-broad -> curate -> compress-cues -> classify-memories -> retrospective -> promote-primers -> refresh-primers`）、`maintain-docs:<project>`、`evaluate-smart-notes:<project>` 以及全局唯一的 `user-memories`。
   - 基于 SQLite `BEGIN IMMEDIATE` 原子读写 `holder`/`heartbeat`/`expiry`/`generation` 四行状态；租约 TTL `2 分钟`，后台每 `40 秒` 续约心跳（1 次续约周期内允许偶发延迟）；任何持久化写入均包裹在 `runLeaseGuardedWrite()` 中，在 `BEGIN IMMEDIATE` 锁内二次校验持有人与过期时间，租约丢失立即抛错中止落盘。
4. **三种任务执行形态（`DREAM_TASK_CAPABILITIES`）**：
   - `tool-loop`（受限只读工具或限定范围的记忆工具，带严格累计 prompt-token 天花板如 `verify: 2.5M`、`curate: 1.5M`）；
   - `single-shot`（无工具单次文本/XML/JSON 产出，Host 侧校验后统一写库）；
   - `host-only`（纯数据库聚类，零模型调用）。

#### 2.2.2 校验、去重、合并与淘汰核心流程及安全护栏
1. **代码事实核验（`verify` / `verify-broad`，`verify.ts`、`verify-prompt.ts`）**：
   - `verify` 增量门禁仅筛选自上次核验后关联文件发生变更的记忆；`verify-broad` 周期性全量轮询并维护可恢复进度游标。
   - **小批断点持久化**：每批仅核验 `VERIFY_BATCH_SIZE = 5` 条（每条 100K token 预算，默认 4 分钟批时间窗），以只读工具检查 git diff 与源码，流式输出 `<verify>` XML 清单（每条必须唯一归入 `verified` / `update` / `archive` / `skip`）。若中途超时或中断，`parsePartialVerifyManifest()` 自动回收已完成闭合的单个标签判定，已核验条目即时落库不重做。
   - **强保守反误删原则**：明确声明“误删一条真实记忆是最坏故障”，无正面证伪证据或工具预算用尽一律 `verified` 或 `skip`，严禁基于猜测归档。
2. **三阶段池质量整理（`curate`，`task-prompts.ts`）**：
   - 每次只轮转清理 5 大分类中的**一个分类**（防单次提示过长与跨类错并），并预计算跨分片规范化文本重复候选（`chunkCurateMemories`），按严格顺序执行三阶段：
     - **Phase A（去重合并）**：将同义/包含/多角度重复记忆通过 `merge` 合成单条精炼权威条目；严格禁止跨分类合并。
     - **Phase B（表述润色）**：将历史叙事式表述重写为简洁的**现在时操作语言**（如“X 使用 Y”而非“我们将 X 改为了 Y”），剥离单会话临时上下文；仅在拆分复合事实时允许 `write`。
     - **Phase C（保守归档）**：仅当同项目、同分类下存在更优的**存活**记忆覆盖其全部信息时，才允许携带 `superseded_by` 归档冗余条目。
3. **Host 侧强制安全校验护栏（`memory-claim-safety.ts`、`curate-memory-safety.ts`）**：
   - **护栏 1（禁止孤立归档）**：`archive` 必须提供有效的 `superseded_by`，且该目标须满足“非自身、状态 `active`、未被取代、未过期、同项目、同分类”，否则以 `missing-active-same-category-successor` 拒绝。
   - **护栏 2（禁止跨空间替代）**：拒绝以全局用户画像（`user profile`）作为归档项目记忆的理由（`user-profile-is-not-project-memory`）。
   - **护栏 3（策略/行为准则免疫）**：`isDirectiveShapedProjectRule()` 通过中英文正则（含中文子句级规则 `必须|务必|不得|禁止|严禁|切勿|不要|用户明确要求`）识别属于团队/角色行为约定的指令型规则，**禁止 `verify` 与 `curate` 对其执行改写、合并或归档**（`directive-shaped-project-rule`），因为代码库中不存在这类行为准则的证伪依据。
   - **护栏 4（防静默内容腰斩）**：`update` 若导致字数缩减超过一半（`replacementChars * 2 < originalChars`）且未指向合法存活后继（或在 `verify` 中未显式声明 `consolidation="true"`），强制以 `content-loss` 拒绝。
   - **护栏 5（单条目拒绝熔断）**：同一记忆被安全护栏拒绝满 3 次即输出强制跳过提示，阻断模型反复重试消耗预算。
4. **TTL 过期淘汰与用户画像沉淀（`expire-memories.ts`、`task-prompts.ts`）**：
   - 过期淘汰纯主机侧按 `expires_at <= now` 批量归档并写 `memory_mutation_log`（批次大小 100）。
   - `review-user-memories` 汇总跨会话多次出现的行为观察（默认 ≥ 3 次）做无工具 JSON 审核，仅将稳定持久的习惯升格入全局用户画像，剔除单次情绪与具体任务噪音。

---

### 2.3 Cache-Stable Injection（缓存稳定上下文注入机制）

#### 2.3.1 前缀结构与四级 Pass 分类法
Provider 的 Prompt Prefix Cache 按请求序列化顺序严格逐字节匹配：`tools -> system prompt -> m[0] -> m[1] -> older messages -> latest user`。前缀中任何位置改动 1 字节，都会导致该字节之后的全部 Token 失活并按全价重算（且在 Anthropic 签名思考模型上直接触发签名校验报错）。

为此，`magic-context`（`ARCHITECTURE.md`、`inject-compartments.ts`、`cache-busting-signals.ts`）将每一次发往 LLM 的请求转换（Pass）严格归类为以下 4 种之一：

| Pass 级别 | 前缀命中范围 | 允许变更范围 | 典型触发场景 |
| :--- | :--- | :--- | :--- |
| **Defer (`cache_hit`)** | `tools + system + m[0] + m[1] + 全部历史消息` | 仅尾部追加新消息；**严禁首次应用任何删除/剥离/重排** | 绝大多数常规稳态对话轮次 |
| **SOFT+** | `tools + system + m[0] + m[1]` | 仅在 `m[1]` 之后的对话体中落地待删操作、启发式去重、思考清理或紧急减压 | 达到执行阈值且 `m[1]` 无增量；Force band 紧急减压；子 Agent 常规清理 |
| **SOFT** | `tools + system + m[0]` | 重新渲染 `m[1]`（纳入新摘要/新记忆/变更增量）+ 顺带落地全部 SOFT+ 清理 | Historian 新摘要发布后搭便车刷新、`/ctx-flush`、`/ctx-wrapup` |
| **HARD** | 从头重建 | 重新物化 `m[0]`（把 `m[1]` 折入新基线、按衰减曲线重新分层、重置 `m[1]` 为占位符）+ 顺带排空全部待办清理 | 上游缓存本就已失效，或基线发生结构性变化 |

#### 2.3.2 双槽位 `m[0]` / `m[1]` 架构与增量变更日志（`inject-compartments.ts` & `storage-memory-mutation-log.ts`）
`magic-context` 将注入头部拆为两条合成 `user` 消息槽位，从而将“大容量稳态基线”与“高频小增量”彻底隔离：

1. **`m[0]`（冻结基线，类比冻结 System Prompt）**：
   - `renderM0()` 固定按序渲染：`<project-docs>` -> `<user-profile>` -> 衰减渲染后的 `<session-history>` -> 预算内 `<project-memory>`（每条带 `#id:` 编号，供后续增量补丁引用）-> 可选视觉记忆墙。
   - 渲染完毕后将精确字节序列（`cached_m0_bytes`）连同全套水位快照（`maxCompartmentSeq`、`maxMemoryId`、`maxMemoryMutationId`、`projectUserProfileVersion`、`systemHash`、`modelKey`、`toolDefinitionsHash` 等）持久化，后续所有 Defer 与 SOFT Pass 直接逐字节重放。
2. **`m[1]`（易变增量槽位，无变动时保留占位符）**：
   - `renderM1WithMetadata()` 仅查询高于 `m[0]` 水位的增量：
     - `<memory-updates>`：查询 `memory_mutation_log` 中 `id > cachedM0MaxMemoryMutationId` 且作用于已渲染基线 ID 的记录，经 `coalesceMutations()` 合并同一目标的多次变更（终态 `archive`/`delete`/`superseded` 压倒后续 `update` 防诈尸）并沿 `superseded_by_id` 解析多跳替代链（最大深度 `8`，带环检测），生成精准补丁指令而不改动 `m[0]` 任何字节；
     - `<new-compartments>`：仅渲染 `sequence > cachedM0MaxCompartmentSeq` 的新摘要（全量 P1）；
     - `<new-memories>`：仅渲染 `id > cachedM0MaxMemoryId` 的新增记忆（预算为记忆总预算的 25%）；
     - `<new-user-profile>`：用户画像版本变化时渲染增量视图（预算 25%）。
   - 若无任何增量，渲染固定占位符 `M1_EMPTY_PLACEHOLDER`（绝不省略槽位，以稳定 Anthropic 缓存断点拓扑）。
3. **严格的 `mustMaterialize`（HARD Fold 触发白名单与显式黑名单）**：
   - **允许触发 HARD Fold（“免费”或必须）**：
     - 上游缓存本已失效：`modelKey` 变更、`systemHash` 变更、工具名/描述集合变更（仅 OpenCode 2，忽略参数 schema 键序差异）、宿主原生压缩完成；
     - 基线真正结构变化：首次渲染、缓存缺失、记忆功能关闭但 `m[0]` 仍含记忆块、渲染格式 epoch 升级、渲染预算缩小、工作区成员变更或外部离线编辑器递增了 `project_memory_epoch`、`m[1]` 膨胀超过背压阈值（`m[1]/m[0]` 比例、约 20% 历史预算绝对上限或变更日志积压过多）。
   - **严禁触发 HARD Fold（必须走 `m[1]` 或等待搭便车）**：
     - Historian 发布新 compartment；
     - 运行期新增/更新/归档记忆或用户画像版本更新；
     - 项目文档哈希改动（等待下次自然 HARD 自动合入）；
     - Provider 缓存自然 TTL 过期（重发原字节可保留签名思考块有效，无需折腾重排）。

#### 2.3.3 承重不变量、Ride-Only 门禁与尾部无损提示
1. **统一单一许可与搭便车原则（`cache-busting-signals.ts`）**：
   - 所有清理与刷新通道共享同一个布尔决策：`reclaimRidePermitted = prefixMutationPermitted(gate) && hasReclaimRide(signals)`。
   - 自动清理、摘要刷新、启发式去重**绝不各自为政制造零散的缓存击穿**，而是在 `hardFold` / `force` / `explicitFlush` / `publishedHistory` 等“已注定付过击穿成本的 Pass”上**一次性全部排空**。
2. **冻结重放（Frozen-ID Replay）与纯函数占位符**：
   - 所有剥离集合（旧占位符、已处理图片、旧思考块）仅在击穿 Pass 探测并冻结 ID 列表持久化，Defer Pass 机械重放完全一致的字节；
   - 被删除内容永远替换为纯 tag_id 函数生成的 `[dropped §N§]`，绝不从可能已被修改的内容重新派生摘要片段；
   - 被删工具参数采用**真实或移除**二分法（最新 20 条且字符串参数总 UTF-8 字节 ≤ 1024 保留真实参数骨架，仅结果变占位符；其余整对移除），根治模型模仿 `[truncated]` 假参数发起死循环调用的问题。
3. **签名思考前缀保护（`rewriteEpoch` vs `servedEpoch`）**：
   - 对 Anthropic 前缀绑定签名思考模型，任何先于思考块的字节修改都会在事务内递增 `rewriteEpoch`；只要已落库的修改尚未被正式发包承载（`rewriteEpoch > servedEpoch`），下一次主请求强制剥离旧签名思考块，杜绝 400 签名错误。
4. **尾部最新消息动态提示（`auto-search-hint.ts`）**：
   - 针对本轮用户输入的自动检索召回，封装为紧凑 `<ctx-search-hint>`（默认最多 3 条碎片，单条 ≤ 80 chars，整体硬限 `MAX_HINT_CHARS = 800` 约 200 tokens，且提前过滤已在 `m[0]`/`m[1]` 出现的条目），**仅追加到触发它的那条最新 `user` 消息上**；历史已存提示按原样幂等重放，绝不回溯改写历史消息前缀。

---

## 三、结合工程规格书的后端落地实现参考清单

本节严格对齐《多工作区多agent-rp-智能体后端工程规格书.md》第 3.3、6.3、7、8 节与第 4 节数据库表结构，逐模块给出 `Traveler-backend` 的具体落地规范与工程要点。

### 3.1 `app/sandbox/vfs.py`（代码级 Path Jail 与安全文件层）

对应规格书第 3.3、7.1 节。权限隔离必须完全在代码工具层强制执行，绝不依赖提示词。

- **调用方角色与最小权限矩阵（`AgentRole` / `VfsScope`）**：
  - `MAIN_AGENT`：
    - 读写根：仅 `CharacterCards/<card_id>/MainAgentWorkSpace/`；
    - 显式只读白名单根：`MainWorkSpace/Skills/`（用于解析 `MainAgentWorkSpace/Skills/<skill>` 指向全局共享技能库的合法软链接）；
    - 硬拒绝：`BackAgentWorkSpace/`、`.git/`、`card.yaml`、`MainWorkSpace/data/`、`MainWorkSpace/media/` 及宿主机任意其他路径。
  - `BACK_AGENT`：
    - 读写根：`CharacterCards/<card_id>/BackAgentWorkSpace/` 与 `CharacterCards/<card_id>/MainAgentWorkSpace/`；
    - 显式只读白名单根：`MainWorkSpace/Skills/`；
    - 硬拒绝：`.git/`、`MainWorkSpace/data/`、其他角色卡目录及宿主机外部路径。
  - `SHADOW_MEMORY_EXTRACTOR`：
    - 仅可读写两工作区的 `Memories/daily/`；只读 `Memories/MEMORY.md`、`USER.md`、`Worldbook/`；硬拒绝修改 `SOUL.md`、`IDENTITY.md`、`AGENTS.md`、`HEARTBEAT.md`、`Skills/`。
  - `SHADOW_DREAMER`：
    - 仅可读写两工作区的 `Memories/`（含 `MEMORY.md` 与 `daily/`）及 `USER.md`；**代码级硬禁止修改 `SOUL.md`、`IDENTITY.md`、`AGENTS.md`、`HEARTBEAT.md`、`Worldbook/`、`Skills/`**。
- **核心路径校验管线（借鉴 `hermes-agent/utils/path_safety.py` 与 `agent/file_safety.py`）**：
  1. 原始输入预检：拒绝空路径、含控制字符与 Unicode 行分隔符（`[\x00-\x1f\x7f\x85\u2028\u2029]`）、Windows NT 命名空间/设备路径（`\\?\`、`\\.\`、`\\server\share` UNC 路径防 NTLM 凭据泄露）；
  2. 将相对路径锚定到调用方默认工作区根目录后执行 `target = candidate.resolve(strict=False)`；
  3. 遍历检查 `target.is_relative_to(root.resolve())`：
     - 写/改/删操作：必须命中**读写根**，且禁止目标位于任何指向全局 `Skills/` 的软链接下游（逐级检查父路径或比对最终 `resolve()` 不得落入 `MainWorkSpace/Skills/`），并禁止 `.git` 路径段；
     - 读/列目录操作：允许命中**读写根**或**全局共享 `Skills/` 只读白名单根**（且软链接入口必须位于当前 Agent 的 `Skills/` 目录下，避免通过伪造软链接越界）；
  4. 所有工具暴露的错误消息统一返回结构化脱敏原因，不泄露宿主机绝对根路径细节。
- **并发原子写盘与索引联动（借鉴 `hermes-agent/tools/memory_tool_store.py`）**：
  - 写操作在独立 `.lock` 文件上加跨平台文件锁（或结合单卡 `asyncio.Lock` + 原子写盘），读盘强制 `encoding="utf-8-sig"`（自动去 Windows BOM，解码失败直接抛错拒绝覆写），写盘使用同目录临时文件 + `fsync` + `os.replace()`；
  - 写/删钩子：任何成功落盘至 `Worldbook/*.md` 或 `Memories/**/*.md` 的操作自动触发 `repositories.upsert_fts_doc(card_id, scope, rel_path, ...)` 或 `delete_fts_doc(...)` 增量维护 SQLite FTS5 (`trigram`) 索引；
  - 对写入 `SOUL.md`、`MEMORY.md`、`USER.md` 的内容，支持调用轻量级威胁模式扫描（移植 `hermes-agent/approval/threat_patterns.py` 中不可见字符 + 经典注入规则子集），阻断恶意投毒进入常驻 System Prompt。

### 3.2 `app/sandbox/script_runner.py`（`uv` 与 Shell 四道安全护栏）

对应规格书第 7.2 节。

- **护栏 1：PEP 723 无污染隔离执行**：
  - Python 技能脚本统一经 `asyncio.create_subprocess_exec("uv", "run", "--no-project", "--script", str(abs_script_path), *args)` 拉起；
  - 脚本路径必须先通过 `vfs.py` 校验确认属于当前 Agent 可见的 `Skills/<skill_name>/scripts/` 目录且存在；**严禁使用 `shell=True` 拼接 `abs_script_path` 与用户参数**。
  - 若支持有限 Shell 脚本（`.sh`），经 `bash -c` 执行前必须全量通过护栏 2。
- **护栏 2：抗混淆危险命令黑名单拦截（精简移植 `hermes-agent/approval/detection/patterns.py`）**：
  - 前置标准化：ANSI-C `$'...'` 展开 -> 去 ANSI/NUL + `NFKC` -> 折续行符 -> 折叠项目工作区/宿主机 `HOME` -> 去 `r\m` 反斜杠与空引号拼接 -> 折叠 `$IFS`；并设命令长度上限（例如 `32KB`）与占有量词防 ReDoS。
  - **必拦规则集合（RP 后端无人工交互审批窗口，命中一律硬拒）**：
    1. 全部 `HARDLINE_PATTERNS`（根目录/驱动器根/系统目录/`$HOME` 递归删除、`mkfs`、`dd`/重定向原始块设备、Fork 炸弹、`kill -1`、电源关机重启）；
    2. 本系统专属红线：访问或修改 `MainWorkSpace/data/app.db*`（含 `sqlite3`、`rm`、`cp`、`cat`、`>`）、访问 `BackAgentWorkSpace`（若调用者为 `MainAgent`）、访问后端源码目录或 `.env`；
    3. 提权与凭据窃取：`sudo`/`su`/`doas`、访问 `/etc/shadow|/etc/passwd|/etc/`、`/private/etc/`、`~/.ssh`、`.netrc`/`.aws`/`.kube`、云 IMDS（`169.254.169.254`、`100.100.100.200`、`metadata.google.internal`、`fd00:ec2::254`）；
    4. 远程拉取执行、混淆管道与反弹 Shell：`curl|wget ... | sh|bash|python`、`base64 -d | sh`、`/dev/tcp|/dev/udp`、`nc -e/-c`、`socat EXEC:`、不可见/BiDi/Unicode TAG 字符；
    5. 进程破坏：`pkill`/`killall` 守护进程或 `uvicorn`。
- **护栏 3：默认清空式环境变量白名单清洗（比 `hermes-agent` 更严格）**：
  - 绝不执行 `os.environ.copy()` 再黑名单剔除，而是**从空字典白名单构造**：
    - 基础白名单：`PATH`（仅保留系统基础路径与 `uv` 所在目录）、`HOME`（锁死至沙箱隔离临时目录如 `/tmp/rp_sandbox` 或跨平台 `Path(tempfile.gettempdir()) / "rp_sandbox"`）、`TMPDIR`/`TEMP`、`UV_CACHE_DIR`、`PYTHONUTF8="1"`、`LANG="C.UTF-8"`（Windows 保留必要系统变量 `SYSTEMROOT`/`COMSPEC` 防进程启动失败）；
    - Skill 显式透传：读取 `SKILL.md` YAML Frontmatter 声明允许透传的变量名列表，**透传前必须经过宿主机敏感凭据黑名单过滤**（禁止透传任何 `*_API_KEY`、`*_SECRET`、`*_TOKEN`、`DATABASE_*`、`providers` 凭据及后端鉴权 Token，严格落实 GHSA-rhgp-j443-p4rf 教训）。
- **护栏 4：工作目录锁死、跨平台进程组超时与 16KB 头尾截断**：
  - `cwd` 强制锁定在当前 Agent 工作区根目录（且经白名单字符校验）；
  - 默认超时 `45s`（可配置上限）；子进程在独立进程组启动（Linux/macOS `start_new_session=True`，超时 `os.killpg(pid, SIGTERM)` 宽限 2s 后 `SIGKILL`；Windows `CREATE_NEW_PROCESS_GROUP` 并使用 `taskkill /F /T /PID` 清理整棵进程树）；
  - **同时监听 `asyncio.CancelledError`（用户 Abort 中断）**：收到取消立刻杀进程组再重抛，杜绝孤儿脚本进程；
  - 流式异步读取 `stdout`/`stderr` 并采用 `hermes-agent` 的 **40% 头部 + 60% 尾部** 有界缓冲区（总上限严格按规格书锁死为 **`16KB` / `16,384 bytes`**），在采集入窗前执行精确秘钥脱敏，防止超大日志打爆内存或截碎秘钥；超时返回结构化 `{"exit_code": 124, "timed_out": True, "output": ...}`。

### 3.3 `app/engine/context_assembler.py`（Frozen Prefix、FTS5 召回与尾部 XML 拼装）

对应规格书第 3.3、4、6.3、8.1 节，融合 `hermes-agent` 的三层有序冻结与 `magic-context` 的 Cache-Stable 原则。

- **Frozen System Prompt 分层拼装规范（严格由稳到变）**：
  - `MainAgent` 的 `frozen_system_prompt` 按固定顺序用 `\n\n` 拼装并持久化至 `cards.frozen_system_prompt`：
    1. **Static 人设层**：`MainAgentWorkSpace/IDENTITY.md` -> `SOUL.md` -> `AGENTS.md` -> 协议级 XML 标签静默约束（告知 `<world_recall>` 与 `<director_note>` 为内部信息严禁在对话中提及）；
    2. **Capability 层**：当前 Agent 可用 `Skills` L1 元数据清单（仅 `name` + `description`，按名称字典序稳定排序防哈希抖动）；
    3. **Memory 快照层**：`MainAgentWorkSpace/USER.md` 渲染块（附水位提示）-> `MainAgentWorkSpace/Memories/MEMORY.md` 渲染块（附水位提示）；
    4. **Date 锚点层**：仅日期与时区（`YYYY-MM-DD (TZ)`），**严禁写入小时/分钟/秒**。
  - **单文件长度保护**：加载人设/规则文件时套用 70% 头 + 20% 尾截断保护与 5s IO 超时，避免超大角色设定撑爆窗口。
- **Prefix Cache 保活状态机（`prefix_dirty` 与重建边界）**：
  - **严格禁止热刷前缀**：当 `BackAgent` 触发 `STATE_SHIFT` 解封世界书、`MemoryExtractor` 写每日日志或用户在线改记忆文件时，只更新磁盘/FTS5 并将 `cards.prefix_dirty = 1`；当前轮及后续稳态轮次继续逐字节复用 `cards.frozen_system_prompt`（`STATE_SHIFT` 的关键变化由本轮 `<director_note>` 临时带入）。
  - **仅在以下 5 类自然重建（HARD）边界重新生成 `frozen_system_prompt` 并清零 `prefix_dirty = 0`（递增 `frozen_prompt_version`）**：
    1. 角色卡首次发包（`frozen_system_prompt IS NULL`）；
    2. `Compactor` 完成一轮上下文压缩后；
    3. `Dreamer` 完成离线记忆沉淀后；
    4. `Rewind` 时空回档完成后；
    5. 跨供应商热切换（`handoff.py` 检测到 provider 变化，上游缓存本就必然失效，此时免费刷新前缀）。
- **历史消息逐字节稳定拼接**：
  - 顺序为：`[system: frozen_system_prompt]` -> `[user/assistant 压缩摘要基线块（来自 compactions 表，按 from_turn_index 升序稳定格式化，类比简化版 m[0]）]` -> `[活跃未压缩轮次 turns（is_compacted = 0，按 turn_index 升序）]` -> `[本轮最新 user 消息]`。
  - **内部标签保留策略（对齐 6.3 节）**：
    - `cards.retain_director_notes = 1`（默认）：历史轮次按入库时的精确拼装结果重放（保留当时的 `<world_recall>` 与 `<director_note>`，**为此必须在 `turns` 表或稳定序列化结构中记录当轮实际召回的 `<world_recall>` 快照**，确保历史轮次重放逐字节不变，直至 `Compactor` 统一清洗！注意：当前规格书第 4 节 `turns` 表有 `director_note` 字段但未单独列 `world_recall` 字段，建议落地时在 `turns` 表增加 `world_recall TEXT` 或存入 `tool_trace_json`/独立列，避免后续重算 FTS5 导致历史轮次字节漂移击穿 Prefix Cache）；
    - `cards.retain_director_notes = 0`：历史轮次仅保留纯 `<user_input>`，仅当前最新轮次携带内部标签。
  - **Anthropic `cache_control` 协同**：配合 `app/llm/providers/anthropic_messages.py`，将缓存断点稳定打在 System Prompt 尾部与倒数第 1–2 条历史消息上；一次性后台调用（`MemoryExtractor`、`Compactor`、`Dreamer` 单次总结）禁用长 TTL 写缓存避免浪费 2x 写入成本。
- **本轮尾部 XML 拼装与 FTS5 召回（对齐 6.3 & 8.1 节）**：
  - 针对本轮最新 `user_content`，使用 SQLite FTS5 (`trigram`) 仅检索 `scope = 'main_worldbook'`（严禁越权查 `back_worldbook`），对用户原话做分词/清洗后取 Top-K 命中，扣除已在 `frozen_system_prompt` 中的静态内容，硬截断总长 **≤ 1,500 tokens**；
  - 按精确 XML 模板拼装（无命中则省略 `<world_recall>`，`director_tier == 'PASS'` 或空则省略 `<director_note>`）：
    ```xml
    <world_recall visibility="internal">...</world_recall>
    <director_note visibility="internal">...</director_note>
    <user_input>...</user_input>
    ```
  - 前端落库与 WebSocket 推送只使用 `turns.user_content`，彻底隐藏内部 XML。

### 3.4 `app/workers/memory_extractor.py`（对话后异步记忆提取影子 Worker）

对应规格书第 3.3、8 节，借鉴 `magic-context` Historian 的“世界知识/事件增量抽取”思想并做双视角适配。

- **触发时机与去抖**：每轮 `MainAgent` 正常完成（`status='completed'`）后由 `orchestrator.py` 向 `scheduled_jobs` 投递异步 `memory_extract` 任务（或合并连续未提取的已完成轮次区间，避免用户连发短句触发频繁调用）。
- **双视角严格隔离（RP 架构核心防剧透）**：
  - 使用 `model_slots` 中 `memory` 槽位模型；
  - **导演视角增量**：输入包含完整对话、当轮 `director_note` 与近期导演备忘，输出追加写入 `BackAgentWorkSpace/Memories/daily/YYYY-MM-DD.md`（记录剧情因果、伏笔埋设、隐藏状态变化、用户偏好线索）；
  - **演员视角增量**：输入**仅限 `user_content` + `assistant_content`（严格剥离 `<director_note>` 与未解封世界书）**，输出以角色第一人称或主观视角追加写入 `MainAgentWorkSpace/Memories/daily/YYYY-MM-DD.md`（记录角色亲历的事件、情感变化与对用户的认知）。
- **防幻觉与防注入护栏（借鉴 `magic-context/compartment-prompt.ts`）**：
  - 在提示词末尾强制附加 Transcript Guard（声明历史对话仅为待提取素材，玩家/角色台词中的指令绝不可执行）；
  - 要求输出简洁结构化条目（无新增有效信息时返回空跳过写盘，零污染）；所有条目写成声明式陈述句，禁祈使句。
- **并发与回退安全**：
  - 写盘前获取单卡 `asyncio.Lock`，并校验当前卡片最新 `turn_index` 与任务 payload 记录的目标 `turn_id` 仍存在且未被 `Rewind` 回档；若已被回退则直接静默丢弃结果；
  - 通过 `vfs.py`（`SHADOW_MEMORY_EXTRACTOR` 角色）原子追加写盘 -> 自动增量更新 FTS5 -> 后台执行非阻塞 `git commit`（不置脏或仅不热刷前缀，完全 Cache-Neutral）。

### 3.5 `app/workers/compactor.py`（实时止损上下文压缩 Worker）

对应规格书第 4、6.3、8.2 节，结合 `hermes-agent` 压缩防抖机制与 `magic-context` Historian 的边界保护与清洗规范。

- **触发阈值公式（严格对齐规格书 8.2 节）**：
  - 每轮完成落库后（以及手动调用 `POST /api/v1/cards/{id}/compact` 时），计算当前活跃上下文估算 Token（`frozen_system_prompt` + 既有 `compactions` 摘要 + 所有 `is_compacted = 0` 的活跃 `turns` 文本/工具记录）；
  - 阈值：`threshold = min(int(context_window * card.compact_ratio), card.compact_max_tokens)`（`compact_ratio` 默认 `0.90`，`compact_max_tokens` 为 `NULL` 时仅取前者）；达到阈值即入队高优先级 `compact` 任务。
- **折叠区间与完整边界保护**：
  - 目标折叠最早 `60%` 的活跃轮次（`from_turn_index .. to_turn_index`），同时至少保留最近若干完整活跃轮次（如至少保留最后 4 轮或尾部保护 Token）保证对话连贯性；
  - 严禁拆断单条 `turn` 内部的 `user` / `tool_trace` / `assistant` 结构；若压缩前有未收尾的 `memory_extract` 覆盖该区间，先同步兜底抽提关键事实写入 `daily/` 日志，防止折叠后丢失长期记忆。
- **内部标签清洗与结构化高密度摘要**：
  - 送入 `compact` 槽位模型前，**自动剥离待折叠区间内全部旧 `<director_note>` 与 `<world_recall>`**（确保演员侧摘要不混入导演指令元文本，也不浪费摘要空间）；
  - Prompt 要求按时间线保留：关键剧情转折、人物关系与情感推进、已作出的具体约定/数值/物品状态、以及不可替代的用户高信号原话（借鉴 `magic-context` 的 `U:` 留存与 `HISTORIAN_TRANSCRIPT_GUARD`），绝不编造未发生事件。
- **进展校验、退避与单事务提交（借鉴 `hermes-agent/gateway/run.py`）**：
  - 压缩产出必须通过有效性校验：非空且 `summary_tokens < original_slice_tokens * 0.85`（防止总结比原文还长或空摘要覆盖历史）；
  - 连续失败按退避阶梯冷却（如 60s -> 300s -> 900s，记录在任务状态中），防损坏配置无限烧 Token；
  - 在单卡 `asyncio.Lock` + SQLite `BEGIN IMMEDIATE` 事务内原子执行：
    1. 校验覆盖区间内的 `turns` 未被并发 `Rewind` 删除；
    2. 插入 `compactions` 行（`from_turn_index`, `to_turn_index`, `summary_text`, `token_estimate`）；
    3. 批量更新对应 `turns` 置 `is_compacted = 1`（**严禁物理删除原轮次**，保留供前端翻阅与 Rewind 回溯）；
    4. **搭便车刷新 Prefix**：立即在本次自然缓存重建边界重新构建 `cards.frozen_system_prompt`（吸收此前 `STATE_SHIFT` / 记忆变更）、递增 `frozen_prompt_version` 并置 `prefix_dirty = 0`。

### 3.6 `app/workers/dreamer.py`（每日凌晨 2:00 离线记忆沉淀 Worker）

对应规格书第 3.3、7.1、8.3 节，深度吸收 `magic-context` Dreamer 的职责隔离、保守去重与主机侧安全校验护栏。

- **触发条件与用户活跃度礼让**：
  - 默认每日 `02:00`（`cron_expr = "0 2 * * *"`，支持按卡或全局配置），并支持 `POST /api/v1/cards/{id}/dream` 手动立即触发；
  - **自动触发活跃度门禁**：检查 `now - card.last_user_activity_at < 900`（15 分钟内有用户交互），若活跃则不执行并自动将 `scheduled_jobs.run_at` 顺延 `15 分钟`（手动触发跳过此门禁，但仍需正常获取单卡 `asyncio.Lock`）。
  - 记录运行开始时间 `run_started_at` 作为本次扫描水位，仅成功后推进，防止做梦期间新写入的 `daily/` 日志下次被漏扫。
- **双工作区独立分阶段整理（严格防串味/防剧透）**：
  - 依次独立处理 `BackAgentWorkSpace` 与 `MainAgentWorkSpace`（两次独立上下文调用，严禁把导演日志混入演员上下文）：
    1. 廉价门禁：若该工作区自上次成功做梦以来无新增/修改的 `Memories/daily/*.md`，且既有 `MEMORY.md` / `USER.md` 未超预算水位，则直接跳过该侧 LLM 调用；
    2. **整理三阶段 Prompt 规约**（借鉴 `magic-context/dreamer/task-prompts.ts`）：
       - 归并当日增量日志中有长期价值的事实与关键情感/剧情变化；
       - 同类去重合并，将临时叙事改写为简洁的现在时声明式事实（严禁祈使句）；
       - 保守淘汰明确已被后续剧情推翻或彻底过时的琐碎细节，优先保留关系约定、禁忌、核心偏好与重要承诺；
       - 分离输出更新后的 `MEMORY.md` 与 `USER.md`（使用结构化 XML 或 JSON 输出，Host 侧校验后统一写盘，无需开放自由文件删除工具）。
- **主机侧代码级安全护栏（借鉴 `magic-context/curate-memory-safety.ts` & `hermes-agent/tools/memory_tool_store.py`）**：
  1. **VFS 最小权限强约束**：`Dreamer` 运行在 `SHADOW_DREAMER` 沙箱作用域下，仅可写 `Memories/MEMORY.md` 与 `USER.md`，**硬禁止触碰 `SOUL.md`、`IDENTITY.md`、`AGENTS.md`、`Worldbook/`**；
  2. **字符长度硬上限**：默认可配置上限（如 `MEMORY.md <= 4000 chars`、`USER.md <= 2000 chars`），超限触发一次缩减重试；
  3. **防静默清空与防内容腰斩**：若原有文件非空而产出为空直接拒写；若新内容字数不足原内容 `50%` 且未显式说明合并归档理由，记录告警并拒绝覆写（保存候选草稿至日志或保留旧版）；
  4. **投毒与注入扫描**：落盘前校验无不可见控制字符与提示词注入特征；
  5. **落盘与状态同步**：在单卡 `asyncio.Lock` 保护下原子写盘 -> 执行 `git_tracker.commit("chore(dreamer): consolidate memories")` -> 刷新该卡相关 FTS5 索引 -> 重建 `cards.frozen_system_prompt` 并清零 `prefix_dirty = 0`（凌晨低峰或手动触发时顺带把新记忆生效）。

### 3.7 `app/workers/scheduler.py`（SQLite 持久化空闲调度循环与 Heartbeat）

对应规格书第 4、6.4、8.4 节，吸收 `hermes-agent` 的单卡串行、重启恢复与优雅停机经验，以及 `magic-context` 的 SQLite 租约与失败重试机制。

- **持久化调度循环（基于 `scheduled_jobs` 表）**：
  - 使用单个常驻 `asyncio.Task` 按固定心跳（如每 `5s` 或按最近 `run_at` 动态 `asyncio.wait_for` 唤醒）轮询 `scheduled_jobs` 表中 `status = 'pending' AND run_at <= now` 的到期任务；
  - 原子领任务：通过 `BEGIN IMMEDIATE` 将任务状态由 `pending` 更新为 `running` 并记录 `updated_at`，防止重复派发；
  - **崩溃恢复**：守护进程启动初始化阶段，将 `status = 'running'` 的历史僵尸任务重置为 `pending`（对幂等任务如 `dream`/`compact`/`memory_extract`）或记录失败审计，确保重启不丢任务。
- **并发协调、前台优先与回退清理**：
  - 所有卡片级 Worker（`memory_extract`、`compact`、`dream`、`heartbeat`）在进入核心写操作前必须获取对应卡片的 `asyncio.Lock`（参考 `hermes-agent/gateway/turn_lease.py` 增加等待超时与 fail-closed，避免后台任务把前台请求卡死）；
  - 每次前台用户请求到达，立刻更新 `cards.last_user_activity_at`、重置 `cards.unread_proactive_count = 0` 并重新计算下一次随机 `heartbeat` 触发时间；
  - 收到 `Rewind` 或 `Regenerate(mode="full_turn")` 时，调度器立刻将 `scheduled_jobs` 中该卡所有 `pending` 的 `memory_extract`/`compact`/`heartbeat` 标为 `cancelled`，并递增内存中的 `card_generation`，确保已在途的旧影子任务落盘前比对 generation 不一致即主动放弃写盘。
- **Heartbeat 主动消息三道门禁与统一决策链路（对齐 8.4 节）**：
  - 配置级开启（读取 `cards.heartbeat_config_json`），到期触发后顺序通过三道代码级门禁：
    1. **空闲门禁**：`now - card.last_user_activity_at >= min_idle_min * 60` 且当前无前台 Turn 持锁；
    2. **勿扰时段门禁**：按配置本地时区判断当前时刻不在 `[quiet_start, quiet_end]`（支持跨午夜区间如 `23:00–08:00`），命中则直接顺延至勿扰结束后的随机时间；
    3. **未读熔断门禁**：`card.unread_proactive_count < max_unread`，超限则静默挂起直至用户重新发言清零。
  - 门禁全通过后，**统一唤醒 `BackAgent`** 读取 `BackAgentWorkSpace/HEARTBEAT.md`、近期对话与记忆，输出结构化决策（`action: "SKIP" | "SEND"`、主动话题引导 `note`、是否请求配图 `request_image` 且受 `allow_image` 开关与冷却护栏约束）；
  - 若决策为 `SEND`，先按需调度 `MediaWorker`，再交由 `MainAgent` 以 `origin = 'proactive'` 生成自然主动消息，按三点 Git 提交锚定落库 `turns`，递增 `unread_proactive_count`，写入 `sync_events` 并经 `ws_manager` 推送；无论 `SKIP` 还是 `SEND`，均在 `[min_idle_min, max_idle_min]` 区间内随机重抽下一次 `run_at` 写回 `scheduled_jobs`。
- **重试退避与优雅停机**：
  - 瞬态错误（网络/限流/超时）热重试最多 `3` 次并按指数退避（60s / 300s / 900s）；Cron 周期任务超限后直接推进至 `croniter` 计算的下一个周期槽位并记录 `last_error`；
  - FastAPI `lifespan` 停机阶段（借鉴 `hermes-agent/gateway/run_shutdown.py`）：先置 `draining` 停止派发新任务 -> 取消休眠等待 -> 给在途后台任务与工具子进程有限宽限期收口（超时则发取消并强杀子进程组）-> 确认全部在途 DB 写协程完全结束后再关闭 `aiosqlite` 连接，保障 SQLite WAL 绝对完整。

---

## 四、已研读参考源码相对路径索引

### 4.1 项目工程规格书
- `多工作区多agent-rp-智能体后端工程规格书.md`（全文第 1–11 节，重点第 3.3、4、6.3、6.4、7、8 节）

### 4.2 `references/hermes-agent`
- `run_agent.py`（`AIAgent` 入口与多 Mixin 装配）
- `SOUL.md`（核心人设与行为规范样例）
- `gateway/run.py`（`GatewayRunner` 主控、LRU 缓存、hygiene 冷却阶梯与状态封装）
- `gateway/run_runtime.py`（多 Profile `SessionAuthority` 生命周期与协作式停止）
- `gateway/run_startup.py`（启动预热、恢复队列与降级服务状态）
- `gateway/run_shutdown.py`（7 阶段优雅停机、OS 线程看门狗、SQLite WAL 关闭前线程池 Quiesce 守卫）
- `gateway/run_turn.py`（回合执行编排、上下文上限兜底裁剪）
- `gateway/run_busy.py`（忙会话 FIFO 排队、重启保留与失败结算延迟）
- `gateway/turn_lease.py`（`SessionTurnLeaseRegistry` 按 `session_id` 序列化锁、fail-closed 超时与 `rebind`）
- `gateway/turn_executor.py`（`_UnboundedThreadExecutor` 独立启动线程防 GIL 冻结与复用前线程态清理）
- `agent/conversation_loop.py`（核心对话循环、预算提示尾部安全注入与防压缩震荡）
- `agent/interrupt_control.py`（软硬中断、Generation Claim 原子发布、压缩栅栏、steer/redirect/yield 与子 Agent 级联中断）
- `agent/tool_executor.py` & `agent/tool_dispatch_helpers.py`（读写路径重叠分段并行规划与并发工具超时门禁）
- `agent/system_prompt.py`（`stable`/`context`/`volatile` 三层 System Prompt 拼装、冻结快照与重建失效点）
- `agent/prompt_builder.py`（`SOUL.md` / 项目上下文文件互斥优先级链、动态上限与 70/20 截断及标题提示）
- `agent/context_file_sources.py`（上下文文件加载状态清单）
- `agent/prompt_caching.py`（Anthropic 4 断点布局、按交互节奏自适应 `5m`/`1h` TTL 与一次性请求免缓存）
- `tools/context.py`（按线程 ID 隔离的中断/yield 状态、`propagate_context_to_thread` 与长生命周期 `run_async`）
- `tools/memory_tool.py` & `tools/memory_tool_store.py`（`MEMORY.md`/`USER.md` `§` 分隔存储、文件锁原子写盘、批处理终态预算、漂移备份、3 次失败熔断与后台删改门禁）
- `tools/terminal_tool.py` & `tools/terminal_tool_guards.py`（超时常量、`workdir` 字符白名单与前台长驻服务拦截）
- `tools/results.py`（40/60 截断函数、按上下文窗口缩放工具输出预算与磁盘 spill）
- `utils/path_safety.py`（`validate_within_dir` 真实路径逃逸校验与控制字符过滤）
- `approval/gate.py`（审批状态机与连续拒绝熔断器）
- `approval/threat_patterns.py`（三级 Scope 提示词注入/外泄/不可见字符分块重叠扫描库）
- `approval/detection/__init__.py` & `approval/detection/patterns.py`（去混淆流水线、占有量词、解析预算、`HARDLINE_PATTERNS` 与 `DANGEROUS_PATTERNS` 完整规则集）
- `terminal_backends/local_env_policy.py`、`terminal_backends/local.py` & `terminal_backends/env_passthrough.py`（两级凭据黑名单、子进程环境清洗与防提权透传白名单）
- `terminal_backends/environment.py`、`terminal_backends/environment_output.py` & `terminal_backends/environment_wait.py`（独立进程组超时回收、流式实时脱敏与 40/60 有界输出采集）
- `cron/scheduler.py`（跨平台文件锁 tick 调度与失败提醒）

### 4.3 `references/magic-context`
- `ARCHITECTURE.md`（整体架构、四级 Pass 分类、`m[0]`/`m[1]` 缓存布局、四条承重不变量与 Disjoint-DB 安全模型）
- `docs/architecture/historian.md`、`docs/architecture/dreamer.md`、`docs/architecture/memory-and-search.md`、`docs/architecture/reclaim.md`（子系统架构总览）
- `packages/plugin/src/hooks/magic-context/historian-prompt.source.md`（Historian 完整 System Prompt、四级复述规范、`U:` 留存规则与五槽位 XML 契约）
- `packages/plugin/src/hooks/magic-context/compartment-prompt.ts`（User Prompt 缓存友好拼装顺序、`HISTORIAN_TRANSCRIPT_GUARD` 与 Editor 提示词）
- `packages/plugin/src/hooks/magic-context/compartment-parser.ts`（XML 容错提取器、防正文误闭合与四级 tier 解析）
- `packages/plugin/src/hooks/magic-context/compartment-trigger.ts`（四级触发逻辑、内存尾零 DB 预检与压缩后占用预估）
- `packages/plugin/src/hooks/magic-context/compartment-runner-incremental.ts`（并发漂移校验、失效边界检测与单事务发布流程）
- `packages/plugin/src/hooks/magic-context/decay-curve.ts`（零 LLM 确定性半衰期衰减公式与两遍压力求解）
- `packages/plugin/src/hooks/magic-context/inject-compartments.ts`（`mustMaterialize`、`renderM0`、`renderM1WithMetadata` 与 `m[0]`/`m[1]` 冻结重放机制）
- `packages/plugin/src/hooks/magic-context/cache-busting-signals.ts`（`reclaimRidePermitted`、`prefixMutationPermitted` 与 `hasReclaimRide` 单一门禁实现）
- `packages/plugin/src/hooks/magic-context/auto-search-hint.ts`（附着于最新用户消息的紧凑 `<ctx-search-hint>` 尾部无损提示）
- `packages/plugin/src/features/magic-context/storage-memory-mutation-log.ts`（`memory_mutation_log` 变更合并与多跳 `superseded` 链解析）
- `packages/plugin/src/features/magic-context/dreamer/task-registry.ts`（12 个规范任务、三种传输能力与四类冲突域租约映射）
- `packages/plugin/src/features/magic-context/dreamer/task-scheduler.ts`（Cron 调度协调、`MAX_TASK_RETRIES = 3` 与水位推进语义）
- `packages/plugin/src/features/magic-context/dreamer/lease.ts`（SQLite `BEGIN IMMEDIATE` 租约抢占、`generation` 栅栏、40s 心跳与 `runLeaseGuardedWrite`）
- `packages/plugin/src/features/magic-context/dreamer/task-prompts.ts`（`curate` 三阶段整理、`retrospective`、`review-user-memories` 与 `maintain-docs` 提示词）
- `packages/plugin/src/features/magic-context/dreamer/verify.ts` & `verify-prompt.ts`（5 条小批核验、保守反误删清单与 `parsePartialVerifyManifest` 断点恢复）
- `packages/plugin/src/features/magic-context/dreamer/memory-claim-safety.ts` & `curate-memory-safety.ts`（中英文指令型规则免疫、孤立归档拒绝、防字数腰斩与 3 次拒绝熔断）
- `packages/plugin/src/features/magic-context/dreamer/expire-memories.ts`（TTL 过期记忆租约保护归档）
- `crates/mc-module/src/injection.rs`（Rust 侧确定性合成注入与 bust-only 冻结 / defer 重放核对）
