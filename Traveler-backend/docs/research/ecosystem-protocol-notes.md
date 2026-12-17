# 生态协议与外部参考仓库源码调研设计笔记

本文档基于对本地克隆的四个参考仓库以及本项目当前环境（`pyproject.toml`、`uv.lock`、`.venv`）的实际源码研读整理而成，旨在为 `rp-daemon` 后端以下核心模块提供可直接落地的精确协议规范与工程设计指引：

- `app/sandbox/skill_loader.py` 与 `app/sandbox/script_runner.py`（对齐 `agentskills` / `skills-ref`）
- `app/sandbox/mcp_hub.py`（对齐 `mcp-python-sdk` 与已安装的 `mcp==2.3.0`）
- `app/transport/relay_adapter.py`、`app/transport/ws_manager.py` 与 `sync_events` 增量同步链路（对齐 `paseo-relay` 与 `paseo`）

---

## 0. 源码核对发现的关键工程偏差与前置提醒

在正式进入分模块规格前，需优先同步实际阅读源码后发现的 4 项关键事实（避免沿用过时记忆或文档假设导致实现报错）：

1. **`mcp` 依赖版本已为 2.x 破坏性架构，且已安装 2.3.0 与参考仓 `main` 存在细微差异**：
   - 项目 `pyproject.toml` 声明 `mcp>=1.2.0`，但 `uv.lock` 与 `.venv/Lib/site-packages` 实际锁定并安装的是 **`mcp==2.3.0`** 与 **`mcp-types==2.3.0`**（底层 HTTP 依赖为 **`httpx2>=2.10.0`**，非旧版 `httpx`）。
   - `mcp 2.x` 相比 `1.x` 存在大量破坏性变更（如 `streamable_http_client` 改名且仅返回 2-tuple、模型字段统一为 `snake_case`、新增高层 `Client` 与 `2026-07-28` 无状态发现模式）。
   - 更关键的是：`references/mcp-python-sdk`（commit `ef34c57`）领先于 PyPI `2.3.0`，其新增的 `keep_open_on_network_error` 参数以及 `RequestTimeoutError` / `ConnectionClosedError` / `SessionNotFoundError` 子类在当前 `.venv` 的 `2.3.0` 中**并不存在**。`mcp_hub.py` 必须严格以 `2.3.0` 公开 API 为准，并通过 `MCPError.code` 判断超时与断连。
2. **`agentskills` 顶层 Frontmatter 严格禁止自定义扩展字段**：
   - `skills-ref` 的 `ALLOWED_FIELDS` 仅允许 6 个顶层键：`name`、`description`、`license`、`compatibility`、`metadata`、`allowed-tools`。
   - 工程规格书第 7.2 节要求的“在 `SKILL.md` 中显式声明允许透传的环境变量”，**不应**新增顶层 `allowed-env` 字段（会导致 `skills-ref validate` 失败），而应放入标准扩展槽位 `metadata`（键值均为字符串）下，例如 `metadata.rp_daemon_allowed_env`。
3. **`paseo-relay` 官方实现为 Elixir / OTP / Cowboy，且默认采用 v2 控制+数据分离双通道模型**：
   - 工程规格书第 10 节提及“Go/Rust”，而实际克隆的 `getpaseo/paseo-relay` 是 Elixir OTP/Cowboy 项目。其核心公开契约是平台无关的 `/ws` WebSocket 路由协议，v2 采用 1 条控制通道 + 每客户端 1 条独立数据通道。
4. **`paseo` 端到端加密已演进为 `legacy`（NaCl Box）与 `protected`（Noise_NK）双模式**：
   - 早期 `legacy` 模式为 Curve25519 + XSalsa20-Poly1305（随机 24 字节 Nonce，无防重放保护）；当前 `paseo` 默认已启用 `protected` 模式（`Noise_NK_25519_ChaChaPoly_SHA256` rev 34，带 64-bit 递增计数器和认证分块记录，复用同一 X25519 静态密钥对）。
   - `app/transport/relay_adapter.py` 预留抽象接口时，应将加密握手与加解密编解码器抽象为可插拔的 `SecureChannelCodec`，以便未来同时支持或平滑切到 `protected` 模式。

---

## 1. `agentskills` 规范与 `skills-ref` 校验逻辑

### 1.1 目录结构与文件发现规则

依据 `references/agentskills/docs/specification.mdx` 与 `references/agentskills/docs/client-implementation/adding-skills-support.mdx`，一个合法的 Skill 是一个目录，至少包含 `SKILL.md`：

```text
<skill-name>/
├── SKILL.md          # 必填：YAML Frontmatter (L1) + Markdown 指令正文 (L2)
├── scripts/          # 选填：可执行脚本（L3，如 PEP 723 Python / Shell）
├── references/       # 选填：按需加载的技术参考文档（L3）
├── assets/           # 选填：静态模板、数据表、Schema 或图片（L3）
└── ...               # 允许其他附属文件，但建议引用深度保持在距离 SKILL.md 一层以内
```

文件发现与扫描工程要点（源码依据 `skills-ref/src/skills_ref/parser.py:find_skill_md` 与 `adding-skills-support.mdx`）：

- **文件名兼容**：优先查找大写 `SKILL.md`，若不存在则兼容小写 `skill.md`。
- **忽略与边界控制**：扫描目录树时跳过 `.git/`、`node_modules/` 等非技能目录，建议限制最大扫描深度（4-6 层）与目录数上限（如 2000），避免误扫深层工作树。
- **同名冲突优先级**：通用约定为“更局部作用域覆盖更全局作用域”（对应本项目：角色卡专属 `Skills/<name>` 覆盖 `MainWorkSpace/Skills/<name>` 的全局只读共享软链接；与规格书 7.2 节“自动软链接不覆盖同名专属技能”完全一致）。发生遮蔽时记录告警日志。

### 1.2 `SKILL.md` YAML Frontmatter 精确规范

依据 `specification.mdx`、`skills-ref/src/skills_ref/models.py`、`parser.py`、`validator.py` 源码：

#### 字段规格总表

| 字段名（YAML 键） | `SkillProperties` 属性名 | 是否必填 | 类型与长度限制 | 精确约束与说明 |
| :--- | :--- | :--- | :--- | :--- |
| `name` | `name` | 必填 | 非空字符串，1-64 字符 | 经 `unicodedata.normalize("NFKC", name.strip())` 归一化后校验；仅允许 Unicode 小写字母、数字和连字符 `-`；不可首尾为 `-`；不可包含连续 `--`；必须与父目录名（NFKC 归一化后）完全一致。 |
| `description` | `description` | 必填 | 非空字符串，1-1024 字符 | 描述技能功能与触发时机（何时选用），含关键词供模型 L1 路由判断。 |
| `license` | `license` | 选填 | 字符串（无硬性长度上限） | 许可证标识或随附许可证文件名（如 `Apache-2.0`）。 |
| `compatibility` | `compatibility` | 选填 | 字符串，1-500 字符 | 环境前提说明（目标产品、系统命令、网络需求、运行时如 `Requires Python 3.12+ and uv`）。 |
| `metadata` | `metadata` | 选填 | `dict[str, str]`（默认空字典） | 客户端扩展键值映射；所有键和值都会被强转为字符串；供具体 Agent 宿主存放非标准扩展属性。 |
| `allowed-tools` | `allowed_tools` | 选填（实验） | 空格分隔字符串 | 预授权工具列表（如 `Bash(git:*) Bash(jq:*) Read`）。序列化回 dict 时键名保持连字符 `allowed-tools`。 |

#### `skills-ref` 精确校验逻辑（源码级细节）

1. **分割与 YAML 语法校验**（`parser.py:parse_frontmatter`）：
   - 文件必须以 `---` 开头，执行 `content.split("---", 2)` 必须得到 3 段，否则抛出 `ParseError`。
   - `parts[1]` 为 Frontmatter YAML 原文，`parts[2].strip()` 为 L2 Markdown 正文。
   - `skills-ref` 使用 `strictyaml.load(...)` 解析，要求根节点必须是 YAML mapping（`dict`）；并将 `metadata` 下每个键值强制转为 `{str(k): str(v)}`。
2. **未知顶层字段拦截**（`validator.py:_validate_metadata_fields`）：
   - `ALLOWED_FIELDS = {"name", "description", "license", "allowed-tools", "metadata", "compatibility"}`。
   - 若 `set(metadata.keys()) - ALLOWED_FIELDS` 非空，严格校验模式直接报错 `Unexpected fields in frontmatter`。
3. **`name` 的国际化与 NFKC 归一化校验**（`validator.py:_validate_name`）：
   - **并非仅限 ASCII `[a-z0-9-]`**！源码明确支持 i18n（单测 `test_validator.py` 覆盖中文 `"技能"`、俄文 `"мой-навык"` 及组合音标 `"cafe\u0301"`）：
     ```python
     name = unicodedata.normalize("NFKC", name.strip())
     assert len(name) <= 64
     assert name == name.lower()                 # 拒绝大写拉丁/西里尔等字符
     assert not (name.startswith("-") or name.endswith("-"))
     assert "--" not in name
     assert all(c.isalnum() or c == "-" for c in name)  # 拒绝下划线、空格、标点
     assert unicodedata.normalize("NFKC", skill_dir.name) == name
     ```
   - 若需用于正则表达式做纯 ASCII 校验参考，规范文档中的 ASCII 形态等价于 `^[a-z0-9]+(?:-[a-z0-9]+)*$`；但实际 Python 实现应直接复刻 `skills-ref` 的 `NFKC + isalnum() + lower()` 逻辑，以同时支持中文技能名并防止 macOS/Linux NFD 与 NFC 目录名不一致误报。
4. **严格校验 vs 运行时宽容加载（Lenient Validation）**：
   - `adding-skills-support.mdx` 明确建议将“开发期校验器（Strict）”与“运行时加载器（Lenient）”区分：
     - **致命跳过并记错误日志**：YAML 完全无法解析、`description` 缺失或为空、`name` 缺失或为空。
     - **告警但继续加载**：`name` 与父目录不匹配、`name` 超过 64 字符、或包含其他客户端生成的额外字段。
   - **PyYAML 兼容性陷阱**（本项目依赖 `pyyaml>=6.0.2`，未引入 `strictyaml`）：
     - 使用 `yaml.safe_load` 时，PyYAML 会把未加引号的 `version: 1.0` 转为 `float`，把 `yes/no` 转为 `bool`，因此必须显式将 `metadata` 键值强转为 `str`（且处理 `None`）。
     - 跨客户端技能常出现未加引号但正文含冒号的 `description: Use this skill when: user asks...`，导致 `yaml.YAMLError`。按 `adding-skills-support.mdx` 建议，加载器应提供一次轻量 Fallback：按行识别顶层 `key: value`，若解析失败则将含冒号的标量值自动转为双引号字符串或块标量后重试一次。

### 1.3 允许环境变量声明的设计约定

对照 `skills-ref` 源码与工程规格书第 7.2 节（“子进程严禁继承主服务全量环境变量，仅传入 `PATH`、`HOME=/tmp/rp_sandbox`、`UV_CACHE_DIR` 及 `SKILL.md` 显式声明允许透传的变量”）：

- **规范结论**：`agentskills` 开放标准中没有顶层 `allowed-env` 字段，所有客户端特定声明必须归口在 `metadata` 映射下以保持与 `skills-ref validate` 100% 兼容。
- **落地声明格式**：在 `SKILL.md` 的 `metadata` 中定义命名空间键 `rp_daemon_allowed_env`（值必须为字符串，逗号或空白分隔）：
  ```yaml
  ---
  name: weather-lookup
  description: 查询指定城市的实时天气。当用户询问天气或出行穿衣建议时使用。
  compatibility: Requires Python 3.12+ and uv
  metadata:
    author: rp-daemon
    version: "1.0"
    rp_daemon_allowed_env: "WEATHER_API_KEY,WEATHER_API_BASE"
  ---
  ```
- **安全护栏规则**：
  1. 解析 `metadata.get("rp_daemon_allowed_env", "")`，按逗号/空白切分，仅接受合法环境变量标识符（`^[A-Z][A-Z0-9_]*$`）。
  2. **全局禁止透传黑名单（即使 Skill 声明也必须拒绝）**：主进程敏感密钥与内部凭证前缀，例如 `RP_DAEMON_*`、`APP_SECRET*`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GOOGLE_API_KEY`、`DATABASE_*`、`AWS_SECRET_*`、`SSH_*` 等（除非在宿主全局配置白名单中显式允许某个外部业务 Key）。
  3. 仅当变量同时满足“Skill 声明 + 不在宿主黑名单 + 宿主进程环境中存在”时才注入子进程 `env`。

### 1.4 L1 / L2 / L3 渐进式披露协议与脚本执行规范

| 层级 | 披露内容 | 加载时机 | Token / 体积预算 | 协议细节与本项目对接方式 |
| :--- | :--- | :--- | :--- | :--- |
| **L1 目录索引** | `name` + `description`（可选 `location`） | 会话初始化 / 构建 `frozen_system_prompt` 时 | ~50-100 tokens / 技能 | 使用 `skills-ref/prompt.py:to_prompt` 风格的 `<available_skills>` XML 块，所有字段经 `html.escape()` 转义。**无可用技能时彻底省略整个块及指令文本，禁止输出空标签**。采用专用工具 `read_skill(name)` 激活时，L1 可省略 `<location>` 以防暴露宿主机真实绝对路径。 |
| **L2 完整指令** | 去除 Frontmatter 后的 `SKILL.md` 正文 + 附属资源文件清单 | 模型判定任务匹配后调用 `read_skill(name)` | 推荐 < 5000 tokens，正文 < 500 行 | 工具 `name` 参数在 JSON Schema 中用 `enum` 锁定为当前 Agent 可见的技能名集合，杜绝幻觉名。返回内容用 `<skill_content name="...">...</skill_content>` 包裹，并附 `<skill_resources>` 列出 `scripts/`、`references/`、`assets/` 下相对路径（设置上限如 50 条，**不预读内容**）。记录会话内已激活集合避免重复注入；`compactor.py` 压缩上下文时应通过 `<skill_content>` 标签或元数据标记**豁免/摘要保留**正在生效的技能行为指令。 |
| **L3 按需资源与脚本** | `references/*`、`assets/*`、`scripts/*` | 模型阅读 L2 指令后按需读取或执行 | 单次脚本输出截断上限 `16KB` | 所有相对路径相对该技能目录根解析，经 `vfs.py` 校验不得逃逸技能目录；全局 `Skills/` 下所有文件强制只读。Python 脚本遵循 **PEP 723** 内联元数据（`# /// script`），通过 `uv run --no-project --script <abs_script_path>` 在当前 Agent 工作区 `cwd` 下无交互执行（`stdin=DEVNULL`，默认超时 `45s`，`stdout` 返回结构化结果、`stderr` 仅作诊断）。 |

### 1.5 `app/sandbox/skill_loader.py` 实现参考清单

- **数据模型**：
  - `SkillMeta(name: str, description: str, license: str | None, compatibility: str | None, allowed_tools: str | None, metadata: dict[str, str], allowed_env: tuple[str, ...], skill_dir: Path, skill_md_path: Path, is_shared: bool)`
  - `SkillValidationIssue(level: Literal["error", "warning"], message: str)`
- **核心职责**：
  1. `sync_shared_symlinks(global_skills_dir, agent_skills_dir)`：启动与 `POST /cards/rescan` 时同步只读共享技能软链接，保留同名专属技能，清理失效悬空软链接。
  2. `discover_skills(agent_skills_dir) -> dict[str, SkillMeta]`：扫描一级子目录，兼容 `SKILL.md`/`skill.md`，宽容解析 YAML 并记录诊断日志。
  3. `validate_skill_dir(skill_dir) -> list[SkillValidationIssue]`：完整复刻 `skills-ref` 严格校验规则（供管理接口 `GET /skills` 透出诊断信息）。
  4. `render_l1_catalog(skills: Sequence[SkillMeta]) -> str`：渲染带 `html.escape` 的 `<available_skills>` 文本并附简短 `read_skill` 调用指引，空列表返回 `""`。
  5. `load_l2_skill(skill: SkillMeta) -> str`：读取 `SKILL.md` 正文、枚举 `scripts/`、`references/`、`assets/`（不含文件内容）、拼装 `<skill_content>` 结构化 XML。
  6. `resolve_l3_script(skill: SkillMeta, script_rel_path: str) -> Path`：严格校验 `script_rel_path` 位于 `skill.skill_dir / "scripts"` 之内且无符号链接逃逸，返回绝对路径交由 `script_runner.py` 执行。

---

## 2. `mcp-python-sdk` 客户端协议与常驻连接池规格

### 2.1 Python 包名、版本现状与关键差异矩阵

通过核查 `pyproject.toml`、`uv.lock`、`.venv/Lib/site-packages` 与 `references/mcp-python-sdk/pyproject.toml`：

- **PyPI 分发包名**：`mcp`（同步锁步依赖 `mcp-types==<same_version>`）。
- **Python 版本要求**：`>=3.11`（本项目要求 `>=3.12`，完全兼容）。
- **核心运行时依赖（2.x）**：`anyio>=4.9`、`httpx2>=2.10.0`（注意是 **`httpx2`** 而非 `httpx`！）、`pydantic>=2.12.0`、`jsonschema>=4.20.0`、`pywin32`（Windows Job Object 进程树回收）。
- **当前环境实装版本**：`uv.lock` 与 `.venv` 已锁定 **`mcp==2.3.0`** 与 **`mcp-types==2.3.0`**。建议将项目 `pyproject.toml` 中的 `"mcp>=1.2.0"` 收紧为 **`"mcp>=2.3.0,<3.0.0"`**，防止未来自动漂移至不兼容主版本或回退到 1.x。

#### 版本关键 API 差异对照表（严防踩坑）

| 能力点 | 旧版 `mcp 1.x`（记忆易混淆点） | 本项目已装 `mcp==2.3.0`（编码基准） | 参考仓 `main` (`ef34c57`，未发布) |
| :--- | :--- | :--- | :--- |
| Streamable HTTP 函数名 | `streamablehttp_client` | **`streamable_http_client`** | `streamable_http_client` |
| `streamable_http_client` 返回值 | 3-tuple `(read, write, get_session_id)` | **2-tuple `(read_stream, write_stream)`** | 2-tuple `(read_stream, write_stream)` |
| HTTP 客户端类型 | `httpx.AsyncClient` | **`httpx2.AsyncClient`**（通过 `create_mcp_http_client` 创建） | `httpx2.AsyncClient` |
| `keep_open_on_network_error` 参数 | 不存在 | **不存在**（调用传入会报 `TypeError`） | 已新增（默认 `False`） |
| 细分子异常类 | 无 | **仅 `MCPError`、`UrlElicitationRequiredError`、`NoBackChannelError`** | 新增 `RequestTimeoutError`、`ConnectionClosedError`、`SessionNotFoundError` |
| 高层统一 `Client` 类 | 无 | **已提供 `from mcp import Client`**（支持 `mode="auto"/"legacy"`、缓存、自动重试） | 同左（增 `keep_open_on_network_error`） |
| Wire 模型字段命名 | `camelCase`（如 `isError`、`inputSchema`） | **`snake_case` + `to_camel` alias**（如 `is_error`、`input_schema`、`structured_content`） | 同左 |

### 2.2 核心入口模块路径清单

基于 `.venv/Lib/site-packages/mcp/__init__.py` 与 `references/mcp-python-sdk/src/mcp/`：

- **顶层导出（`from mcp import ...`）**：
  - `Client`、`ClientSession`、`ClientSessionGroup`
  - `StdioServerParameters`、`stdio_client`
  - `MCPError`、`MCPDeprecationWarning`、`UrlElicitationRequiredError`、`InputRequiredRoundsExceededError`
  - `types`（`mcp.types` 完整镜像 `mcp_types`，包括 `mcp.types.jsonrpc`、`mcp.types.version`）
- **Streamable HTTP 传输**：
  - `from mcp.client.streamable_http import streamable_http_client, DEFAULT_MAX_SSE_EVENT_SIZE`
  - `from mcp.shared._httpx_utils import create_mcp_http_client, MCP_DEFAULT_TIMEOUT, MCP_DEFAULT_SSE_READ_TIMEOUT`（或直接 `import httpx2` 构造 `httpx2.AsyncClient`）
- **多服务器聚合参数模型**：
  - `from mcp.client.session_group import StreamableHttpParameters, SseServerParameters, ClientSessionParameters`
- **协议常量与错误码**：
  - `from mcp.types import CallToolResult, ListToolsResult, Tool, TextContent, ImageContent, AudioContent, ResourceLink, EmbeddedResource, Implementation, PaginatedRequestParams`
  - `from mcp.types.jsonrpc import CONNECTION_CLOSED, REQUEST_TIMEOUT, HEADER_MISMATCH, UNSUPPORTED_PROTOCOL_VERSION, METHOD_NOT_FOUND, INVALID_PARAMS, INTERNAL_ERROR, PARSE_ERROR, INVALID_REQUEST`

### 2.3 `stdio` 客户端真实异步 API 与生命周期

源码依据：`references/mcp-python-sdk/src/mcp/client/stdio.py`、`src/mcp/os/win32/utilities.py`、`.venv/Lib/site-packages/mcp/client/stdio.py`。

#### 参数模型：`StdioServerParameters`
```python
class StdioServerParameters(BaseModel):
    command: str                                     # 可执行命令（Windows 自动探测 .cmd/.bat/.exe/.ps1）
    args: list[str] = Field(default_factory=list)
    env: dict[str, str] | None = None                # 与 get_default_environment() 合并（非继承全量 env！）
    cwd: str | Path | None = None
    encoding: str = "utf-8"
    encoding_error_handler: Literal["strict", "ignore", "replace"] = "replace"
```

- **默认环境清洗机制**：`stdio_client` **默认不透传全量 `os.environ`**！仅继承 `DEFAULT_INHERITED_ENV_VARS`（POSIX 仅 `HOME, LOGNAME, PATH, SHELL, TERM, USER`；Windows 含 `PATH, SYSTEMROOT, TEMP, USERPROFILE, APPDATA, COMSPEC` 等 17 个基础变量，且自动过滤以 `"()"` 开头的 Shell 函数注入值），再合并 `server.env`。
- **上下文管理器签名**：
  ```python
  async with stdio_client(server_params, errlog=errlog_file) as (read_stream, write_stream):
      ...
  ```
  - 内部通过 `anyio.create_task_group()` 拉起 `stdout_reader` 与 `stdin_writer` 两个后台任务，通过两个零缓冲 `anyio` memory object stream 桥接子进程管道与 `ClientSession`。
  - **关键提醒**：默认 `errlog=sys.stderr`，在常驻守护进程中建议按 server 独立重定向到日志文件或受限缓冲，避免第三方 MCP Server 刷屏污染主服务 stderr。
- **优雅关闭与进程树回收（屏蔽取消信号 `CancelScope(shield=True)`）**：
  1. 关闭读写 memory stream，等待写缓冲排空（`_WRITER_FLUSH_TIMEOUT = 0.5s`）。
  2. 关闭子进程 `stdin`，轮询 `returncode` 等待优雅退出（`PROCESS_TERMINATION_TIMEOUT = 2.0s`）。
  3. 超时未退则强杀整个进程树：POSIX 向新建会话进程组（`start_new_session=True`）发 `SIGTERM` 等待 `FORCE_KILL_TIMEOUT = 2.0s` 后发 `SIGKILL`；Windows 通过启动时绑定的 **Win32 Job Object**（`KILL_ON_JOB_CLOSE` + `CREATE_NO_WINDOW`）一次性终止整棵子进程树。
  4. 持续排空 `stdout` 防止子进程因管道满而死锁退出，最后回收进程传输句柄。

### 2.4 `Streamable HTTP` 客户端真实异步 API 与保活/重连

源码依据：`references/mcp-python-sdk/src/mcp/client/streamable_http.py`、`src/mcp/shared/_httpx_utils.py`、`.venv/Lib/site-packages/mcp/client/streamable_http.py`。

#### 上下文管理器签名（以 `mcp==2.3.0` 为准）
```python
async with create_mcp_http_client(
    headers={"Authorization": f"Bearer {token}"},
    timeout=httpx2.Timeout(30.0, read=300.0),
) as http_client:
    async with streamable_http_client(
        url="https://example.com/mcp",
        http_client=http_client,            # 若为 None，内部自动创建并托管生命周期
        terminate_on_close=True,            # 退出时发送 DELETE 终止服务端会话
        max_sse_event_size=1024 * 1024,     # 单条 SSE 事件上限，默认 1 MiB
    ) as (read_stream, write_stream):
        ...
```

#### 内部协议与生命周期行为
1. **双模式响应处理**：所有客户端请求以 `POST` 发出，请求头固定带 `Accept: application/json, text/event-stream`、`Content-Type: application/json`，以及协商后的 `MCP-Protocol-Version` 与 `mcp-session-id`。服务端可返回：
   - `200 application/json`：单次 JSON-RPC 响应，直接写入 `read_stream`。
   - `200 text/event-stream`：流式 SSE 响应，持续推送服务端通知/进度直到收到对应 `JSONRPCResponse` 或 `JSONRPCError` 后关闭该响应流。
   - `202 Accepted`：通知确认（若服务端误对请求返回 202，客户端合成 `INVALID_REQUEST` 错误防止挂死）。
2. **会话建立与终止**：
   - `initialize` 响应头中若返回 `mcp-session-id`，传输层自动记录并在后续所有 POST/GET/DELETE 携带。
   - 收到客户端发出的 `notifications/initialized` 后，自动拉起后台 `handle_get_stream`（`GET` SSE 长连接，用于接收服务端主动推送通知；若服务端返回 `405` 表示不支持 GET 流，静默退出且不影响正常 POST 通信）。
   - 退出上下文且 `terminate_on_close=True` 且存在 `session_id` 时，发送 `DELETE` 清理服务端会话（若处于已取消作用域，仍屏蔽取消发送，最多宽限 5 秒）。
3. **内建断线重连边界**：
   - **POST SSE 流重连**：仅当流中断前已收到过带 `id` 的 SSE 事件时，自动使用 `Last-Event-ID` 发起 `GET` 续传，默认延迟 `DEFAULT_RECONNECTION_DELAY_MS = 1000ms`（优先尊服务端 `retry:` 字段），最多连续失败 `MAX_RECONNECTION_ATTEMPTS = 2` 次；若流在收到任何事件 ID 前断开，或重试耗尽，合成 `CONNECTION_CLOSED (-32000)` 错误。
   - **GET 服务端推送流重连**：同样携带 `Last-Event-ID`，最多连续异常重试 2 次；服务端正常关闭时重置计数继续重连。
   - **重要局限（2.3.0）**：在 `mcp==2.3.0` 中，POST 期间若发生底层 `httpx2.RequestError`（如网络断连、服务端重启），`post_writer` 后台任务会直接抛出异常并导致整个 `streamable_http_client` 上下文以 `ExceptionGroup` 崩溃关闭。因此**常驻连接池必须在 `MCPHub` 外层实现自动销毁并重建会话的重连循环**，不能指望 SDK 内部自动恢复已断开的 TCP/会话。
4. **安全重定向规则**：SDK 忽略 `http_client.follow_redirects`，自行通过 `stream_within_origin` 仅允许同源重定向（相同 scheme/host/port，或同 host 默认端口的 `http -> https` 升级）且保持方法不变（POST 仅允许 307/308），跨域或降级重定向直接报错。

### 2.5 `Client` / `ClientSession` 初始化、`list_tools`、`call_tool` 与错误类型

源码依据：`references/mcp-python-sdk/src/mcp/client/client.py`、`session.py`、`_probe.py`、`src/mcp-types/mcp_types/_types.py`、`jsonrpc.py`。

#### 两种接入层次与协议代际协商

- **推荐高层入口：`mcp.Client`**（内置连接托管、`mode="auto"` 协议协商、工具响应缓存与 `HEADER_MISMATCH` 自动重拉重试）：
  - `Client(server)` 支持直接传入 `str`（URL，走默认 `streamable_http_client`）、`StdioServerParameters`（走 `stdio_client`）、或已构造好的自定义 `Transport`（例如带自定义认证 Header 的 `streamable_http_client(url, http_client=...)`）。
  - **`mode="auto"`（默认）协商机制**（`_probe.py:negotiate_auto`）：先探测 `server/discover`（`2026-07-28` 现代无状态协议，超时 `DISCOVER_TIMEOUT_SECONDS = 10.0s`）；若服务端返回 `METHOD_NOT_FOUND` 或其他非不兼容 `MCPError`，自动降级到传统的 `session.initialize()` + `notifications/initialized`（支持 `2024-11-05` ~ `2025-11-25`）。
  - 若需要兼容老旧自定义网关（拒绝未知 `server/discover` 请求且直接断 TCP），可按配置显式指定 `mode="legacy"`。
- **底层可控入口：`ClientSession(read_stream, write_stream, ...)`**：
  - 需手动 `async with ClientSession(read, write, read_timeout_seconds=...) as session:` 后调用 `await session.initialize()`（或 `negotiate_auto(session)`）。
- **保活/探活注意**：
  - `2026-07-28` 协议已移除 `ping` 方法，`Client.send_ping()` 标记为 `@deprecated` 且仅在 `mode="legacy"` 连接下有效。
  - 因此连接池健康检查应以协议版本分支处理：legacy 连接可用 `session.send_ping()`；modern 连接或通用保活可依赖“调用异常触发懒重建 + 定期轻量 `list_tools(cache_mode='refresh')` 或检测 Owner Task 存活状态”。

#### `list_tools` 与 `Tool` 结构
```python
# 分页拉取全部工具（避免只拿第一页）
cursor: str | None = None
all_tools: list[types.Tool] = []
while True:
    # 使用 Client 时：
    res: types.ListToolsResult = await client.list_tools(cursor=cursor, cache_mode="refresh")
    # 或使用 ClientSession 时：
    # res = await session.list_tools(params=types.PaginatedRequestParams(cursor=cursor))
    all_tools.extend(res.tools)
    if not res.next_cursor:
        break
    cursor = res.next_cursor
```
- `Tool` 关键属性（全部 `snake_case`，序列化带 `camelCase` alias）：
  - `name: str`、`title: str | None`、`description: str | None`
  - `input_schema: dict[str, Any]`（根必须为 `type: "object"` 的 JSON Schema，直接映射到 LLM Tool 定义）
  - `output_schema: dict[str, Any] | None`（若服务端声明了 `output_schema`，SDK 默认会在 `call_tool` 时自动用 `jsonschema` 校验 `structured_content`，可通过 `validate_tool_results=False` 关闭）
  - `annotations: ToolAnnotations | None`（`read_only_hint`、`destructive_hint`、`idempotent_hint`、`open_world_hint` 提示）

#### `call_tool` 与 `CallToolResult` 返回结构
```python
result: types.CallToolResult = await client.call_tool(
    name="generate_image",
    arguments={"prompt": "..."},
    read_timeout_seconds=60.0,
    progress_callback=on_progress,   # async def (progress: float, total: float | None, message: str | None) -> None
)
```
- **`CallToolResult` 字段**：
  - `content: list[ContentBlock]`：非结构化内容块列表，联合类型包含：
    - `TextContent(type="text", text: str)`
    - `ImageContent(type="image", data: str, mime_type: str)`（`data` 为 Base64 编码图片字节——生图 MCP 落盘 `MainWorkSpace/media/` 时直接解码此字段！）
    - `AudioContent(type="audio", data: str, mime_type: str)`
    - `ResourceLink(type="resource_link", uri: str, name: str, mime_type: str | None, ...)`
    - `EmbeddedResource(type="resource", resource: TextResourceContents | BlobResourceContents)`
  - `structured_content: Any = None`：可选的结构化 JSON 结果。
  - `is_error: bool = False`：**工具业务执行失败标记**。按 MCP 规范，工具自身业务报错（参数值无效、外部接口失败等）会以 `is_error=True` 放在 `CallToolResult` 中正常返回（不抛 `MCPError`），供模型阅读错误信息后自我修正。
  - `result_type: Literal["complete"] = "complete"`。

#### 异常与 JSON-RPC 错误码处理矩阵

| 异常 / 错误来源 | `mcp==2.3.0` 实际抛出类型 | 关键错误码 / 判别方式 | `MCPHub` 处理动作 |
| :--- | :--- | :--- | :--- |
| 请求读超时 | `MCPError`（main 为 `RequestTimeoutError` 子类） | `e.code == -32001`（`REQUEST_TIMEOUT`） | 返回工具超时结果，不立即销毁连接（若连续超时超阈值再重建） |
| 传输断连 / 子进程崩溃 / SSE 中断 | `MCPError` 或 `ExceptionGroup`（含 `httpx2.RequestError`） | `e.code == -32000`（`CONNECTION_CLOSED`）或底层网络异常 | 标记连接为 `unhealthy`，触发该 Server 的 Owner Task 销毁并按指数退避重连；对幂等读操作可尝试重连后重试一次 |
| HTTP 404 会话失效 | `MCPError`（main 为 `SessionNotFoundError` 子类） | `e.code == -32600`（`INVALID_REQUEST`，消息 `Session terminated`） | 销毁旧连接，重新发起 `initialize` 建立新 `mcp-session-id` |
| 2026 工具 Schema 过期 | `MCPError` | `e.code == -32020`（`HEADER_MISMATCH`） | 使用高层 `Client.call_tool` 时已自动重拉 `list_tools` 并重发一次 |
| 工具不存在 / 参数非法 | `MCPError` | `-32601 METHOD_NOT_FOUND` / `-32602 INVALID_PARAMS` | 不重连，封装为明确工具错误文本返回给 LLM |
| 返回结构不符合 `output_schema` | `RuntimeError` 或 `pydantic.ValidationError` | 异常类型直接捕获 | 记录告警日志，返回降级文本或按需将 `validate_tool_results=False` |
| 工具内部业务报错 | 不抛异常，`CallToolResult.is_error == True` | 检查 `result.is_error` | 提取 `content` 文本以错误结果喂回 Agent，不触发连接重建 |
| `stdio` 启动失败 | `OSError` / `ValueError` | 命令不存在、权限不足或含 NUL 字节 | 标记该 Server 为 `failed` 状态并记录 `last_error`，不阻塞其他 Server 启动 |

### 2.6 面向 `app/sandbox/mcp_hub.py` 的常驻连接池设计指引

1. **核心架构防坑：严禁跨 `asyncio.Task` 退出 `anyio` CancelScope（采用 Per-Server Owner Task 模型）**：
   - `stdio_client`、`streamable_http_client` 和 `ClientSession` 内部均创建 `anyio.create_task_group()`。在 `asyncio` 运行时中，若 FastAPI `lifespan` 启动任务进入了某个 `AsyncExitStack`，随后 `POST /mcp/reload` 在 HTTP 请求协程中调用 `await exit_stack.aclose()`，**必然触发 `RuntimeError: Attempted to exit cancel scope in a different task than it was entered in`**！
   - 正确模式：每个已配置的 MCP Server 由一个独立的常驻后台 `asyncio.Task`（`ServerConnectionActor`）独占其 `AsyncExitStack` 与 `Client` 上下文：
     - Owner Task 启动 -> `async with Client(...) as client:` -> 拉取 `list_tools()` 更新快照 -> `ready_event.set()` -> 等待 `stop_event.wait()`（或捕获传输崩溃进入退避重连循环）-> 在**同一 Task** 内退出 `async with` 释放进程与 HTTP 连接。
     - `POST /mcp/reload` 仅需向旧 Actor 设置 `stop_event` 并 `await actor.wait_stopped()`，再启动新 Actor 即可，100% 线程/协程安全。
2. **工具命名空间与 Agent 权限矩阵（`MainWorkSpace/mcp_servers.json`）**：
   - 支持配置项：`transport`（`"stdio"` | `"streamable_http"`）、`command`/`args`/`env`/`cwd` 或 `url`/`headers`/`timeout`/`sse_read_timeout`、`mode`（`"auto"` | `"legacy"`）、`enabled`、`expose_to`（如 `["main", "back"]` 或 `["media_worker"]`）、`tool_kind`（如标记生图工具 `"image_gen"`）。
   - 对外暴露的工具名采用 `<server_id>__<tool_name>`（参照 `ClientSessionGroup` 的 `component_name_hook` 机制），彻底规避多 MCP Server 重名冲突，内部维护 `exposed_name -> (server_id, raw_tool_name)` 反向路由表。
3. **生图等重工具的“文本先行 + 异步回填”护栏边界**：
   - 当 `MainAgent` 调用被标记为生图类的 MCP 工具时，`MCPHub`（或其生图门面工具）拦截直调：
     1. 校验卡片级软冷却（默认至少间隔 5 轮或 15 分钟，通过 SQLite `turns` / `media_assets` 查询最近一次生图记录；未过冷却则直接返回温和拒绝提示供角色自然圆场，不报错）。
     2. 通过冷却后，在 `media_assets` 表插入 `status='pending'` 记录，立即向 `MainAgent` 返回 `{"status": "queued", "media_id": "<uuid>"}` 并通过 `WSManager` 写入并推送 `media_pending` 同步事件。
     3. 将实际 `mcp_hub.call_tool(...)` 投递给后台 `MediaWorker`；收到 `CallToolResult` 后提取 `ImageContent`（Base64 解码）或 URL/本地路径落盘至 `MainWorkSpace/media/<card_id>/<YYYYMM>/<media_id>.<ext>`，更新 `media_assets.status='ready'` 并写入推送 `media_ready` 事件。
4. **生命周期钩子**：在 `app/main.py` 的 FastAPI `lifespan` 中启动 `await mcp_hub.start()`，关闭时 `await mcp_hub.stop()`（设总超时防止僵尸子进程卡死退出）。

---

## 3. `paseo-relay` 与 `paseo` 协议边界及同步架构

### 3.1 `paseo-relay` 路由协议与转发边界

源码依据：`references/paseo-relay/README.md`、`lib/paseo_relay/listener.ex`、`connection.ex`、`socket.ex`、`ownership.ex`、`protocol.ex`、`handshake_validation.ex`、`delivery.ex`、`reroute.ex`。

#### 接入端点与查询参数契约
- **WebSocket 路径**：`/ws`（另提供运维端点 `GET /health`、`GET /ready`、`GET /metrics`）。
- **查询参数**（`Connection.from_query/1`）：
  - `serverId`（必填，1..256 字节，超长返回 HTTP `400`）
  - `role`（必填，`"server"` | `"client"`）
  - `v`（选填，`"1"` | `"2"`，空则默认为 `"1"`；`paseo` 当前默认使用 `"2"`）
  - `connectionId`（仅 v2 有效，上限 256 字节）：
    - `role=server` 且 `connectionId=""`（或省略）：**Daemon 控制通道（Control WS）**。
    - `role=server` 且 `connectionId="<cid>"`：**Daemon 专属数据通道（Data WS）**，绑定单个客户端。
    - `role=client`：客户端数据通道；若省略 `connectionId`，Relay 自动生成 `"conn_" + 16位随机十六进制`。

#### v2 双通道生命周期与控制协议
```text
Daemon (Backend)                     paseo-relay                       Client (Web/Android)
   |                                      |                                     |
   |-- WS /ws?serverId=S&role=server&v=2 ->|                                    |
   |<-- {"type":"sync","connectionIds":[]} |                                    |
   |                                      |<-- WS /ws?serverId=S&role=client&v=2|
   |                                      |    (分配 connectionId = "conn_xxx")  |
   |<-- {"type":"connected",              |                                     |
   |     "connectionId":"conn_xxx"} ------|                                     |
   |                                      |<-- e2ee_hello (若数据通道未就绪则缓冲)|
   |-- WS /ws?serverId=S&role=server&v=2  |    (等待 data_attach_timeout=15s)   |
   |      &connectionId=conn_xxx -------->|                                     |
   |<-- 按序冲刷缓冲帧 (e2ee_hello...) ----|                                     |
   |-- e2ee_ready ----------------------->|------------------------------------>|
   |<========== 双向不透明密文帧透传 ======>|<========== 双向不透明密文帧透传 =====>|
```

- **控制通道协议消息**（UTF-8 JSON 文本帧，单帧上限 `64 KiB`）：
  - Relay -> Daemon：`{"type": "sync", "connectionIds": ["..."]}`、`{"type": "connected", "connectionId": "..."}`、`{"type": "disconnected", "connectionId": "..."}`、`{"type": "pong", "ts": <unix_ms>}`。
  - Daemon -> Relay：仅支持应用层心跳 `{"type": "ping"}`（以及标准 WebSocket 协议 Ping/Pong 帧，Daemon 每 `10s` 发协议 Ping，`30s` 无响应判定僵死重连）。
  - **控制通道看门狗**：客户端连上后若 10 秒内 Daemon 仍未打开对应 Data WS，Relay 重发 `sync` 催促；15 秒仍无响应则以 `1011 Control unresponsive` 强制关闭控制通道触发 Daemon 重连。
- **不透明转发的唯一例外（`HandshakeValidation.check/2`）**：
  - Relay **不解密、不保存**任何会话密钥或业务载荷；唯一会检查载荷的场景是客户端发来的文本/二进制帧若恰好可解码为 `{"type": "hello" | "e2ee_hello", "key": "..."}` JSON：
    - 校验 `key` 必须为严格带填充的规范 Base64、解码恰好 32 字节、小端整数 `< 2^255 - 19`、且不在 7 个 X25519 低阶/非规范黑名单点中。
    - 合法则原样转发；非法则直接以 `1008 Invalid handshake key` 关闭客户端，不转发给 Daemon。
- **帧上限、背压与关键错误码**：
  - 数据通道最大帧载荷：`32 MiB - 14 bytes`（超限关闭 `1009`）；v2 控制通道 `64 KiB`；连接永不因空闲超时断开（`idle_timeout: :infinity`）。
  - 集群多节点重定向：若请求落到非 `serverId` 归属节点，升级前返回 HTTP `409` 并携带 `x-reroute-target` 响应头（部署网关或客户端据此路由）。
  - 典型关闭码：`1001 Client disconnected`（同 `connectionId` 末个客户端断开时关闭对应 Data WS）、`1008 Replaced by new connection` / `Invalid handshake key`、`1012 Server disconnected` / `Session owner moved` / `Session expired`（可重连）、`1013 Relay ingress capacity` / `Relay memory pressure` / `Slow consumer` / `Delivery unavailable`（可退避重连）。

### 3.2 端到端加密通道（E2EE）握手与封包精确边界

源码依据：`references/paseo/docs/relay-endpoint-security.md`、`packages/relay/src/crypto.ts`、`encrypted-channel.ts`、`secure-channel.ts`、`protected-records.ts`、`noise/index.ts`、`noise/cipher-state.ts`。

Daemon 持有一对持久化静态 X25519 密钥对（`daemonKeyPair`: 32 字节公钥 + 32 字节私钥），配对 URI（`relay://<host>:<port>/<serverId>?key=<base64_pubkey>&ssl=true&security=protected`）通过带外渠道将公钥交给前端。每条 Data WS 建立后，在业务消息前执行 E2EE 握手（超时 `HANDSHAKE_TIMEOUT_MS = 15s`）：

#### 模式 A：`legacy` 模式（NaCl Box: Curve25519 + XSalsa20-Poly1305）
1. **握手交换**：
   - Client 生成一次性临时 X25519 密钥对，每 1 秒重发文本帧直至收到 `e2ee_ready`：
     `{"type": "e2ee_hello", "key": "<client_ephemeral_pubkey_b64>", "capabilities": {"binaryCiphertext": true}}`
   - Daemon 解析 `key`（严格规范 Base64 + 32 字节），执行 `X25519(daemon_sk, client_ephemeral_pk)`，**必须校验原始共享密钥不全为零**（防低阶点攻击），再用 `nacl.box.before`（HSalsa20）派生 32 字节 `sharedKey`。
   - Daemon 回复：`{"type": "e2ee_ready", "capabilities": {"binaryCiphertext": true}}`（若客户端未声明则省略 `capabilities`）。
   - **重传幂等与防密钥篡改**：通道打开后若再次收到 `e2ee_hello`，Daemon 重算 `sharedKey` 并常量时间比对，一致则重发 `e2ee_ready`，不一致则立即以 `1008 E2EE re-handshake key mismatch` 断开。
2. **封包与传输格式**：
   - 二进制密文包：`[nonce (24 bytes CSPRNG)] || [XSalsa20-Poly1305 ciphertext (len(plaintext) + 16 bytes Poly1305 MAC)]`（固定加密开销 `40 bytes`）。
   - 协商 `binaryCiphertext: true` 时：应用层二进制帧直接以 WebSocket Binary Frame 承载上述密文包；文本帧仍以 Base64 编码后经 WebSocket Text Frame 承载（接收端按帧 opcode 区分文本 UTF-8 与二进制）。
   - **Python `PyNaCl` 对等映射**：`nacl.public.Box(PrivateKey(daemon_sk), PublicKey(client_pk))` 的 `box.encrypt(plaintext)` 输出格式恰好是 `[24-byte nonce][ciphertext + 16-byte MAC]`，与 `tweetnacl` `nacl.box.after` 逐字节兼容。
3. **安全局限**：随机 Nonce 且无会话序号，存在重放攻击风险（录制的 `e2ee_hello` + 密文帧可在新通道重放）。

#### 模式 B：`protected` 模式（`Noise_NK_25519_ChaChaPoly_SHA256` rev 34）
1. **握手嵌入**：
   - Prologue 固定为 ASCII 字节 `b"paseo-relay-e2ee/1"`，预消息 `<- s` 为 Daemon 静态 X25519 公钥。
   - **Message 1（`-> e, es`）**：内嵌在 `e2ee_hello.protected = {"v": 1, "message": "<base64(msg1)>"}` 中，Noise payload 为 2 字节协商参数 `[0x01, flags]`（bit 0 = `binaryCiphertext`）。同时 `e2ee_hello.key` 仍保留独立的 legacy 临时公钥以兼容旧 Relay 校验与旧 Daemon。
   - **Message 2（`<- e, ee`）**：Daemon 生成全新临时密钥 `e` 并响应 `e2ee_ready.protected = {"v": 1, "message": "<base64(msg2)>"}`，外层 `capabilities` 在 protected 模式下被忽略（因未认证）。
   - **Split**：派生双向独立 `CipherState`（发送与接收密钥分离，64-bit little-endian Nonce 置于 12 字节 ChaChaPoly Nonce 的后 8 字节，发送前同步自增预留，接收端仅在 Poly1305 tag 校验通过后递增，永不回绕）。
   - **重传校验**：Daemon 缓存原样 `helloText` 与 `readyText`，仅字节完全一致的重试才会重发 `readyText`；不同则以 `1008 E2EE re-handshake transcript mismatch` 关闭。若 `protected` 字段存在但非法，**绝不降级到 `legacy`**。
2. **认证分块记录格式（`protected-records.ts`）**：
   - 每个应用帧拆分为 `max(1, ceil(totalLength / 65513))` 个 Noise 传输块（满足 Noise 单消息上限 `65535 = 65513 + 6 header + 16 tag`）：
     ```text
     chunk plaintext = kind(1B: 0x00 text | 0x01 binary) || flags(1B: bit0 FIRST | bit1 FINAL) || totalLength(u32 BE) || data
     wire record     = (ciphertextLength(u16 BE) || AEAD_ciphertext)+
     ```
   - 解包首块前即校验 `protectedRecordByteLength(claimedTotalLength) == len(wire_record)`，杜绝畸形头诱导大内存分配；任何校验/乱序/重放失败立即销毁双方密钥并关闭通道（Daemon 关 `1011`，浏览器客户端关 `4003`）。
   - 协商 `binaryCiphertext` 后文本与二进制均走 WebSocket Binary Frame（因认证头内 `kind` 已标明帧类型）。

#### 服务端统一接入解耦边界（核心借鉴点）

阅读 `references/paseo/packages/server/src/server/relay-runtime.ts`、`relay-transport.ts`、`websocket/secure-relay-ingress.ts`、`websocket/encrypted-relay-socket.ts` 与 `bootstrap.ts:2321-2349` 可见极其干净的 4 层管线：

1. **物理连接管理层（`relay-transport.ts`）**：仅维护控制通道重连、心跳与按 `connectionId` 建/拆原始 Data WS；一旦 Data WS `open`，调用 `attachSocket(rawWs, { transport: "relay", relayConnectionId })`。
2. **安全准入层（`secure-relay-ingress.ts`）**：在原始 Data WS 上执行 15 秒超时限时 E2EE 握手，**并在 `attach` 完成前缓存已解密的早到业务消息**（防止握手刚完成、业务尚未绑定监听器时丢首帧）；随后将加密通道包装为 `EncryptedRelaySocket`。
3. **统一 Socket 抽象层（`encrypted-relay-socket.ts` / `WebSocketLike`）**：对外暴露与普通明文 `ws.WebSocket` 完全同构的 `send` / `close` / `terminate` / `readyState` / `bufferedAmount` / `maxFrameBytes` / `on(message|close|error)` 接口，同时执行单连接出站高水位（`64 MiB`）保护与最大帧长折算。
4. **统一业务会话层（`websocket-server.ts:attachExternalSocket`）**：直连 WebSocket 与经 Relay 解包后的 `EncryptedRelaySocket` 汇聚至**同一套认证、消息路由与事件分发器**，业务代码完全无需关心底层通道是否经由中转或加密。

### 3.3 `paseo` 实时事件与离线增量同步解耦模式

源码依据：`references/paseo/docs/timeline-sync.md`、`packages/protocol/src/sync/schemas.ts`、`packages/server/src/server/sync/handler.ts`、`versioned-collection.ts`、`packages/server/src/server/websocket/physical-socket.ts`。

1. **实时流（Live Stream）与权威增量（Authoritative Sync）严格解耦**：
   - **实时通道**追求低延迟，允许发送增量 delta（如流式文本片段、状态跃迁），不承诺持久化重放每一个中间分片。
   - **权威同步通道**保证最终一致性，仅返回已落库/已归并的权威状态或有序事件日志；单页返回受大小与条数上限约束（分页拉取直到 `hasNewer == false`），避免超出 Relay 帧长上限（32 MiB）或触发出站高水位断开（64 MiB）。
2. **先订阅后读 + 内存缓冲去重（Subscribe-Before-Read，见 `sync/handler.ts:80-142`）**：
   - 解决“客户端先拉增量再订阅 WS 导致窗口期丢事件”的经典竞态：
     1. 后端先将连接挂接到 live 订阅源，此时进入 `buffering` 态；
     2. 再从权威存储读取 `after_seq` 之后的增量（得到 `{ epoch, headSeq, events }`）；
     3. 先发出同步响应，随后将 `ready = True`，**丢弃缓冲中所有 `epoch == response.epoch and seq <= headSeq` 的已覆盖事件**，仅按序补发更新的事件；
     4. 每条 live 推送附带 `prevSeq`（该订阅者上次收到的 `seq`），客户端发现 `event.prevSeq != local_seq` 即可立即识别丢帧并发起 `after` 增量补拉。
3. **基于 `epoch` + `seq` 的变更与快照降级（见 `versioned-collection.ts` & `sync/schemas.ts`）**：
   - 客户端携带游标 `{ epoch, afterSeq }` 请求同步，服务端返回两类明确模式：
     - `mode="changes"`：游标有效，返回 `(afterSeq, headSeq]` 之间的增量变更（upserts / removals / events）。
     - `mode="snapshot"`：游标缺失、已过期、变更过大或 `epoch` 变化（含 Rewind 导致历史回退）时，返回 `reason`（`"no_cursor" | "epoch_changed" | "cursor_expired" | "changes_too_large"`）引导客户端原子替换局部状态而非拼接出断裂区间。
4. **存在性（Presence）与事件投递（Delivery）解耦**：
   - `timeline-sync.md` 明确原则：“Presence is not delivery”。客户端心跳/前台活跃状态仅用于决定**是否发推送通知或主动消息（Heartbeat）**，绝不能作为过滤或丢弃在线 WebSocket 实时事件流的条件；同时连接健康依赖显式应用租约（`ApplicationSocketLease`，如 45s 租约 + 10s 探测）及有界出站缓冲区（满水位直接断开慢消费者，让其重连后走离线补拉，防止 OOM 拖垮其他端）。

### 3.4 面向 `app/transport/` 与 `sync_events` 的落地设计指引

结合工程规格书第 4、9、10 节与上述 `paseo` 架构，给出 `app/transport/` 的具体接口与数据流边界：

#### 1. 统一通道抽象（`app/transport/relay_adapter.py` 与 `ws_manager.py` 共享边界）
```python
from typing import Any, Awaitable, Callable, Literal, Protocol
from pydantic import BaseModel

TransportKind = Literal["direct_ws", "relay_e2ee"]
RelaySecurityMode = Literal["legacy_nacl", "protected_noise_nk"]

class ClientChannel(Protocol):
    """直连 WebSocket 与未来 Relay 解密通道的统一抽象，彻底隔离业务层与传输层。"""
    channel_id: str
    transport_kind: TransportKind
    max_frame_bytes: int

    async def send_json(self, payload: dict[str, Any]) -> None: ...
    async def send_bytes(self, data: bytes) -> None: ...
    async def close(self, code: int = 1000, reason: str = "") -> None: ...
    def is_open(self) -> bool: ...
```
- **直连实现**（M1 落地）：`FastAPIWebSocketChannel` 封装 FastAPI `WebSocket`，附加单连接有界异步发送队列（如上限 256 条或 16 MiB 缓冲）和独立写协程，慢消费者超时或满队时自动关闭连接，避免 `WSManager.broadcast()` 被单个弱网移动端阻塞。
- **`app/transport/relay_adapter.py` 预留空壳接口**（M1–M3 不启动真实连接，但固化契约）：
  - `RelayConfig(enabled: bool = False, endpoint: str = "", use_tls: bool = True, server_id: str = "", protocol_version: Literal["1", "2"] = "2", require_protected_mode: bool = True)`
  - `SecureChannelCodec(Protocol)`：预留 `handshake_as_daemon(raw_ws, daemon_keypair, require_protected) -> tuple[SecureChannelCodec, RelaySecurityMode]`、`encrypt(data: str | bytes) -> tuple[bool, str | bytes]`、`decrypt(is_binary: bool, data: str | bytes) -> str | bytes`，后续同时支持 `PyNaCl`（`legacy_nacl`）与 `Noise_NK`（`protected_noise_nk`）。
  - `RelayAdapter`（空壳实现类）：暴露 `async def start(self, on_client_channel: Callable[[ClientChannel], Awaitable[None]]) -> None` 与 `async def stop(self) -> None`；当前 `enabled=False` 时 `start()` 为安全空操作，若误置 `enabled=True` 则抛出明确的 `NotImplementedError("paseo-relay 适配器尚未在当前里程碑启用")`。

#### 2. `app/transport/ws_manager.py` 职责划分
- 维护 `dict[str, ClientChannel]`（同时接纳直连 `FastAPIWebSocketChannel` 与未来 `RelayAdapter` 回调注入的 `ClientChannel`）。
- 区分两类事件发送接口（严格对应工程规格书 9.2 节）：
  1. `broadcast_transient(event_type, payload, card_id=None)`：仅向当前在线连接投递瞬态事件（`phase`、`text_delta`、`thinking_delta`），**绝不写 `sync_events`，不分配 `seq_id`**；若发送队列满可丢弃非关键 delta 或断开慢端。
  2. `emit_sync_event(db, event_type, payload, card_id=None) -> int`：**持久化同步事件的唯一入口**（用于 `turn_created`、`turn_updated`、`turn_completed`、`media_pending`、`media_ready`、`rewound`、`card_updated`）。先在 SQLite 事务中写入 `sync_events` 获取严格单调递增的 `seq_id`，事务提交后再封装统一信封广播给在线连接：
     ```json
     {
       "kind": "sync",
       "seq_id": 1042,
       "card_id": "Card_001",
       "event_type": "turn_completed",
       "payload": { "...": "..." },
       "created_at": 1765939567
     }
     ```
- **在线活跃度追踪（Presence != Delivery）**：记录每个客户端最近心跳时间及当前查看的 `card_id`，提供 `is_user_active(card_id, within_sec)` 给 `Heartbeat` / `Dreamer` 做空闲判断，但**广播同步事件时始终推送给所有已鉴权连接**，不因客户端焦点切换而漏推。

#### 3. `sync_events` 与 `GET /api/v1/sync?after_seq={seq_id}` 增量同步约定
- **查询契约**：`GET /api/v1/sync?after_seq=100&limit=200`（`limit` 默认 200、硬上限 500，防止单次响应体过大撑爆移动内存或未来 Relay 32 MiB 帧上限）。
- **响应结构**：
  ```json
  {
    "events": [
      {
        "seq_id": 101,
        "card_id": "Card_001",
        "event_type": "media_ready",
        "payload": { "media_id": "...", "turn_id": "...", "mime_type": "image/png" },
        "created_at": 1765939600
      }
    ],
    "head_seq": 125,
    "next_seq": 101,
    "has_more": true
  }
  ```
- **前端重连无漏帧标准流程（借鉴 `paseo` Subscribe-Before-Read）**：
  1. 客户端先建立 `/ws?token=...` 连接并开始在本地暂存收到的 `kind="sync"` 事件；
  2. 随后循环调用 `GET /api/v1/sync?after_seq={last_applied_seq}&limit=200` 直到 `has_more == false`；
  3. 对暂存的在线事件丢弃 `seq_id <= head_seq` 的重复项，再按 `seq_id` 严格递增应用剩余事件；若运行中收到跳跃（或收到 `rewound` 事件），触发定向补拉或重新拉取 `GET /cards/{id}/turns` 校验权威历史。
- **Rewind 一致性保障**：执行 `POST /cards/{id}/rewind` 时，在删除 `turn_index > K` 的同一个 SQLite 事务中追加一条 `event_type="rewound"`（payload 含 `{"card_id", "target_turn_index": K}`）的 `sync_events` 记录，确保离线端重连补拉时必然看到回退指令并丢弃本地失效轮次。

---

## 附录：实际研读的参考源码与配置文件索引

### 本项目配置与规格文件
- `pyproject.toml`
- `uv.lock`
- `多工作区多agent-rp-智能体后端工程规格书.md`
- `.venv/Lib/site-packages/mcp/__init__.py`
- `.venv/Lib/site-packages/mcp/client/stdio.py`
- `.venv/Lib/site-packages/mcp/client/streamable_http.py`
- `.venv/Lib/site-packages/mcp/client/client.py`
- `.venv/Lib/site-packages/mcp/client/session.py`
- `.venv/Lib/site-packages/mcp/shared/exceptions.py`

### `references/agentskills`
- `references/agentskills/docs/specification.mdx`
- `references/agentskills/docs/client-implementation/adding-skills-support.mdx`
- `references/agentskills/docs/skill-creation/using-scripts.mdx`
- `references/agentskills/skills-ref/pyproject.toml`
- `references/agentskills/skills-ref/src/skills_ref/models.py`
- `references/agentskills/skills-ref/src/skills_ref/parser.py`
- `references/agentskills/skills-ref/src/skills_ref/validator.py`
- `references/agentskills/skills-ref/src/skills_ref/prompt.py`
- `references/agentskills/skills-ref/src/skills_ref/errors.py`
- `references/agentskills/skills-ref/src/skills_ref/cli.py`
- `references/agentskills/skills-ref/tests/test_parser.py`
- `references/agentskills/skills-ref/tests/test_validator.py`
- `references/agentskills/skills-ref/tests/test_prompt.py`

### `references/mcp-python-sdk`
- `references/mcp-python-sdk/pyproject.toml`
- `references/mcp-python-sdk/VERSIONING.md`
- `references/mcp-python-sdk/src/mcp/__init__.py`
- `references/mcp-python-sdk/src/mcp/client/__init__.py`
- `references/mcp-python-sdk/src/mcp/client/client.py`
- `references/mcp-python-sdk/src/mcp/client/stdio.py`
- `references/mcp-python-sdk/src/mcp/client/streamable_http.py`
- `references/mcp-python-sdk/src/mcp/client/session.py`
- `references/mcp-python-sdk/src/mcp/client/session_group.py`
- `references/mcp-python-sdk/src/mcp/client/_probe.py`
- `references/mcp-python-sdk/src/mcp/shared/exceptions.py`
- `references/mcp-python-sdk/src/mcp/shared/_httpx_utils.py`
- `references/mcp-python-sdk/src/mcp/shared/jsonrpc_dispatcher.py`
- `references/mcp-python-sdk/src/mcp/os/win32/utilities.py`
- `references/mcp-python-sdk/src/mcp/types/__init__.py`
- `references/mcp-python-sdk/src/mcp-types/mcp_types/_types.py`
- `references/mcp-python-sdk/src/mcp-types/mcp_types/_wire_base.py`
- `references/mcp-python-sdk/src/mcp-types/mcp_types/jsonrpc.py`
- `references/mcp-python-sdk/src/mcp-types/mcp_types/version.py`

### `references/paseo-relay`
- `references/paseo-relay/README.md`
- `references/paseo-relay/TDD.md`
- `references/paseo-relay/lib/paseo_relay/listener.ex`
- `references/paseo-relay/lib/paseo_relay/connection.ex`
- `references/paseo-relay/lib/paseo_relay/protocol.ex`
- `references/paseo-relay/lib/paseo_relay/handshake_validation.ex`
- `references/paseo-relay/lib/paseo_relay/socket.ex`
- `references/paseo-relay/lib/paseo_relay/ownership.ex`
- `references/paseo-relay/lib/paseo_relay/delivery.ex`
- `references/paseo-relay/lib/paseo_relay/reroute.ex`
- `references/paseo-relay/test/relay_protocol_test.exs`

### `references/paseo`
- `references/paseo/docs/timeline-sync.md`
- `references/paseo/docs/relay-endpoint-security.md`
- `references/paseo/packages/protocol/src/daemon-endpoints.ts`
- `references/paseo/packages/protocol/src/websocket-message-limit.ts`
- `references/paseo/packages/protocol/src/sync/schemas.ts`
- `references/paseo/packages/relay/src/types.ts`
- `references/paseo/packages/relay/src/crypto.ts`
- `references/paseo/packages/relay/src/encrypted-channel.ts`
- `references/paseo/packages/relay/src/secure-channel.ts`
- `references/paseo/packages/relay/src/protected-records.ts`
- `references/paseo/packages/relay/src/noise/index.ts`
- `references/paseo/packages/relay/src/noise/cipher-state.ts`
- `references/paseo/packages/server/src/server/relay-runtime.ts`
- `references/paseo/packages/server/src/server/relay-transport.ts`
- `references/paseo/packages/server/src/server/bootstrap.ts`
- `references/paseo/packages/server/src/server/websocket-server.ts`
- `references/paseo/packages/server/src/server/websocket/physical-socket.ts`
- `references/paseo/packages/server/src/server/websocket/encrypted-relay-socket.ts`
- `references/paseo/packages/server/src/server/websocket/secure-relay-ingress.ts`
- `references/paseo/packages/server/src/server/sync/handler.ts`
- `references/paseo/packages/server/src/server/sync/versioned-collection.ts`
- `references/paseo/packages/client/src/daemon-client-transport-types.ts`
