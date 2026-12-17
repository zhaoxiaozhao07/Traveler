# Traveler — Web 前端开发手册 (v1.1)

> **给 AI 编程助手的执行指引（必读）：**
>
> 1. **先读现有后端契约再编码：** 后端位于 `Traveler/Traveler-backend/`。在编写前端 API 客户端与 TypeScript 类型前，**必须先读取 `Traveler-backend/` 中的实际路由、Pydantic Schema 或导出的 `/openapi.json`**，确保所有接口路径、字段名、WebSocket 事件格式与现有后端 100% 对齐，禁止凭空猜测。
> 2. **先完成第 1 节的 2 处后端微小补丁：** 再按第 6 节里程碑推进 `Traveler/Traveler-web/` 开发。
> 3. **部署与网络边界：** 本 Web 端与 `Traveler-backend/` 运行在同一台服务器，局域网/同机通过 IP 同源直连，**不做中转代理、不做端到端加密、不做用户自定义 CSS**（内置浅色/深色双主题即可）。

---

## 1. 后端微小增量补丁（前端开发前先核对并补齐）

在搭建 `Traveler-web/` 前，请先检查 `Traveler-backend/`，若缺失以下 2 项能力请先补齐：

1. **单卡“做梦”启用开关：**
   * 在角色卡配置中增加 `dream_config`（如 `cards.dream_config_json`），结构如下：

     ```json
     {
       "enabled": true,
       "cron_expr": null
     }
     ```
     * `enabled`（`bool`，默认 `true`）：控制该角色卡是否参与每日定时做梦。
     * `cron_expr`（`string | null`，默认 `null`）：为 `null` 时继承全局默认做梦时间（如 `0 2 * * *`）；非空时覆盖为单卡独立计划。
   * 确保 `PATCH /api/v1/cards/{id}/config` 支持读写该字段；后台 `Dreamer` 定时调度在执行前跳过 `enabled == false` 的角色卡（前端手动点击「立即做梦」不受此开关限制，仍允许触发）。
2. **同机静态产物托管与 SPA 回退：**
   * 在 FastAPI 入口挂载编译后的前端产物目录 `Traveler-web/dist`。
   * **路径解析要求：** 优先读取环境变量 `WEB_DIST_DIR`，默认基于后端源码文件路径（`Path(__file__).resolve()`）向上推导至 `Traveler/Traveler-web/dist`，**禁止写死脆弱的相对 `cwd` 路径**。
   * 路由优先级：`/api/*` 与 `/ws` 走后端路由；`dist/` 内存在的静态文件直接返回；其余前端路径统一回退返回 `dist/index.html`。
   * 核对 `GET /api/v1/media/{media_id}` 鉴权方式：若仅支持 `Authorization: Bearer` 请求头，前端需封装 `AuthImage` 组件通过 `fetch` 转 `Blob URL` 渲染图片。

---

## 2. 技术栈与 `Traveler-web/` 目录规划

### 2.1 技术栈选型

| 层级 | 选型 | 说明 |
| :--- | :--- | :--- |
| **核心框架** | **React 19 + TypeScript 5 + Vite 6** | 现代 SPA，构建纯静态产物交由 `Traveler-backend` 单端口同源托管 |
| **样式与组件库** | **Tailwind CSS v4 + shadcn/ui (Radix UI) + Lucide Icons** | 无头组件保障桌面端键盘交互与移动端抽屉/弹窗体验 |
| **状态管理** | **Zustand**（流式缓冲 / WS 状态 / UI 状态）+ **TanStack Query v5**（REST 缓存与热更新） | 高频 `text_delta` 写入与列表/表单状态隔离，避免整树重渲染 |
| **富文本渲染** | `react-markdown` + `remark-gfm` + `remark-math` + `rehype-katex` + **`shiki`** | 完整 Markdown、表格、LaTeX 公式、双主题自适应代码高亮与一键复制 |
| **表单与校验** | React Hook Form + Zod | 供应商配置、模型参数与角色卡策略表单强校验 |
| **主题方案** | **内置浅色 / 深色 / 跟随系统**（CSS Variables + `dark` class） | 仅保留内置双主题，**不做**自定义 CSS 注入功能 |

### 2.2 `Traveler-web/` 源码结构

```text
Traveler-web/
├── package.json
├── vite.config.ts                  # 开发期代理 /api 与 /ws 至本地 Traveler-backend
├── index.html
└── src/
    ├── main.tsx
    ├── App.tsx
    ├── styles/
    │   └── globals.css             # 浅色/深色语义化 CSS 变量与排版样式
    ├── api/
    │   ├── client.ts               # 同源直连 Fetch 封装、Token 注入、统一错误处理
    │   ├── ws.ts                   # WebSocket 管理器 (心跳/指数退避重连/离线 sync 补拉)
    │   ├── endpoints.ts            # 对齐 Traveler-backend /api/v1/* 的强类型函数
    │   └── types.ts                # 严格对齐后端契约的 TS 类型定义
    ├── stores/
    │   ├── useAuthStore.ts         # API Token 管理
    │   ├── useStreamStore.ts       # 当前流式阶段(phase)、thinking/text 增量缓冲、工具态
    │   └── useUIStore.ts           # 主题模式、左右抽屉状态、导演调试视角开关
    ├── hooks/
    │   ├── useSyncReconnect.ts     # 监听 WS 重连与 visibilitychange，按 seq_id 补拉同步
    │   ├── useAutoScroll.ts        # 智能贴底滚动 (用户上翻时不抢滚动条)
    │   └── useAuthImage.ts         # 带鉴权的图片加载与 Blob URL 缓存回收
    ├── components/
    │   ├── layout/
    │   │   ├── AppShell.tsx        # 响应式三栏骨架 (左侧栏 + 主区 + 右侧文件抽屉)
    │   │   ├── Sidebar.tsx         # 左侧导航与角色卡列表
    │   │   └── TopBar.tsx          # 主区顶部极简状态栏
    │   ├── chat/
    │   │   ├── ChatView.tsx        # 主对话视图
    │   │   ├── MessageList.tsx     # 分页加载历史 + 回到底部悬浮按钮
    │   │   ├── UserBubble.tsx      # 用户消息气泡 (含图片预览与长文折叠)
    │   │   ├── AssistantTurn.tsx   # 角色回复流 (阶段提示/思考块/工具卡/正文/操作栏)
    │   │   ├── ThinkingBlock.tsx   # 可折叠流式思考面板
    │   │   ├── ToolCallCard.tsx    # Skill/MCP 工具执行状态卡与异步生图占位卡
    │   │   ├── MarkdownBlock.tsx   # 块级 Memo 切分渲染 + Shiki 高亮 + 复制按钮
    │   │   └── Composer.tsx        # 底部悬浮胶囊输入框 (上传图/推进剧情/模型快切/发送中断)
    │   ├── drawer/
    │   │   └── WorkspaceDrawer.tsx # 右侧文件树 + Markdown 预览/编辑器 (含防剧透隔离)
    │   ├── settings/
    │   │   ├── GlobalSettingsModal.tsx   # 全局设置 (供应商/模型/全局槽位/默认策略/外观)
    │   │   ├── CardSettingsDrawer.tsx    # 单卡设置 (继承+覆写槽位/导演/心跳/做梦/压缩)
    │   │   └── ModelSlotSelector.tsx     # 可复用的"跟随全局默认 + 覆写"模型选择器
    │   ├── views/
    │   │   ├── MediaGalleryView.tsx      # 左侧快捷入口：媒体库
    │   │   ├── SchedulerView.tsx         # 左侧快捷入口：任务与心跳总览
    │   │   └── CapabilitiesView.tsx      # 左侧快捷入口：Skills 与 MCP 中心
    │   └── common/
    │       ├── ImageLightbox.tsx         # 大图灯箱预览
    │       └── ConfirmDialog.tsx         # Git 回退等高危操作二次确认
```

---

## 3. 视觉规范、双主题色板与移动端响应式布局

整体布局参照 Gemini Web 的现代极简逻辑：可折叠左侧栏 + 居中高留白文档流 + 底部悬浮大胶囊输入框。

### 3.1 内置双主题色彩令牌（`globals.css`）

| 语义用途 | 浅色主题（默认 · 仿 Gemini 暖白） | 深色主题（深灰护眼） |
| :--- | :--- | :--- |
| **侧边栏底色** | `#F0F4F9` | `#1E1F20` |
| **主画布底色** | `#FFFFFF` | `#131314` |
| **悬浮输入框 / 卡片底色** | `#FFFFFF`（轻投影） / `#F8FAFD` | `#1E1F20` / `#282A2C` |
| **用户消息气泡底色** | `#F0F4F9` | `#282A2C` |
| **思考块 / 工具卡片底色** | `#F8FAFD`（`1px solid #E3E7ED`） | `#1B1C1E`（`1px solid #333537`） |
| **主文字 / 次要文字** | `#1F1F1F` / `#5F6368` | `#E3E3E3` / `#9AA0A6` |
| **强调色（发送钮 / 激活态）** | `#1A73E8`（浅底 `#D3E3FD`） | `#8AB4F8`（浅底 `#004A77`） |
| **导演调试视角警示色** | `#B45309`（浅底 `#FEF3C7`） | `#FBBF24`（浅底 `#451A03`） |

### 3.2 桌面端与手机浏览器响应式约束

* **动态视口高度：** 根容器强制使用 `h-[100dvh] overflow-hidden`（禁用 `100vh`），避免手机浏览器地址栏伸缩和软键盘弹出导致底部输入框被遮挡或页面错位。
* **桌面端（`>= 768px`）：**
  * 左侧边栏宽 `264px` 可折叠；主对话阅读区居中 `max-w-[820px]`；右侧工作区文件抽屉宽 `400px`。
  * 输入框 `Enter` 发送、`Shift+Enter` 换行。
* **手机浏览器端（`< 768px`）：**
  * 左侧边栏默认收起，通过顶部栏左上角菜单图标以\*\*左侧滑出抽屉（带遮罩）\*\*打开；选中角色卡后自动关闭。
  * 右侧工作区抽屉、单卡设置与全局设置切换为**全屏抽屉/弹窗**，适配窄屏表单。
  * 底部输入框预留 `pb-[env(safe-area-inset-bottom)]`，软键盘回车键固定为**换行**（仅点击发送按钮提交）；内联快捷控件自动紧凑化不溢出屏幕。
  * 触控设备（`@media (hover: none)`）上，消息操作栏改为常驻低透明度或点击消息展开，确保手机端可方便触发重生成与回退。

---

## 4. 核心功能模块详细规格

### 4.1 左侧边栏与角色卡列表

1. **顶部工具栏：** 应用标题 `Traveler` + 角色卡搜索框切换 + 侧边栏折叠按钮。
2. **快捷功能入口：**
   * **媒体库：** 集中浏览各角色卡生成图与上传附件，支持按角色筛选与灯箱放大。
   * **任务与心跳：** 展示各角色卡的下一次主动消息倒计时、做梦开关状态与时间表，支持一键手动触发。
   * **能力中心：** 展示共享及单卡 Skills（查看 `SKILL.md` L1 元数据）与 MCP Server 连接状态，提供「重载 MCP」按钮。
3. **角色卡列表：**
   * 顶部提供「扫描新卡 (`POST /cards/rescan`)」刷新按钮。
   * 每个角色卡条目包含：圆形头像 + 角色名称 + 主动消息未读徽标 + **单卡设置按钮（⚙️）**（点击直接打开该卡设置抽屉，不强制切换当前对话）。
4. **底部固定栏：** 左侧连接状态胶囊（`🟢 直连已就绪` / `🟡 重连同步中` / `🔴 已断开`，点击可重连或改 Token）；右侧深浅主题切换图标 + **全局设置按钮（⚙️）**。

### 4.2 主对话区与流式富文本引擎

1. **顶部状态栏：** 当前角色名 + 当前生效 `main` 模型小徽章；右侧提供 **导演调试视角开关**（默认关闭，开启后显示轻微琥珀色警示提示）与 **右侧工作区抽屉开关**。
2. **历史分页与智能滚动：** 初始拉取最新 `50` 条轮次，上滑触顶自动加载更早历史并保持滚动锚点；流式生成时仅在距底 `< 80px` 时自动跟随，上翻历史时停止抢滚动条并浮现「↓ 回到底部」按钮。
3. **主动消息标识：** 对 `origin === 'proactive'` 的轮次，在回复上方显示柔和时间戳标签（如 `14:32 · 角色主动发来消息`），无用户气泡。
4. **角色回复（`AssistantTurn`）渲染顺序：**
   * **阶段指示器（`phase`）：** 收到 `director_thinking` 显示极轻呼吸态（如 `✦ 剧情酝酿中…`）；进入 `main_streaming` 吐字后自动消隐。
   * **可折叠流式思考块（`ThinkingBlock`）：** 流式展示 `thinking_delta` 与耗时；正文开始输出时默认自动折叠（尊重用户手动展开操作）。
   * **工具调用与异步生图（`ToolCallCard`）：** 普通 Skill/MCP 工具以紧凑卡片展示名称与运行态，点击展开入参 JSON 与返回值摘要；应景生图 `media_pending` 直接渲染骨架屏卡片，收到 `media_ready` 平滑替换为实图并支持灯箱放大。
   * **高性能富文本正文（`MarkdownBlock`）：** 必须采用 `requestAnimationFrame` 合并高频 `*_delta` 帧，按 Markdown 顶层块切分并用 `React.memo` 缓存已稳定块，仅重渲染末尾活跃块，杜绝长回复掉帧与代码块闪烁；集成 GFM 表格（移动端可横滑）、KaTeX 公式与 Shiki 自适应主题代码高亮（带一键复制）。
   * **消息操作栏：**
     * `复制正文`。
     * `重生成`（仅最新一轮）：主按钮执行 `main_only`；下拉菜单支持 **「连同导演重生成 (`full_turn`)」** 并附带可选临时引导输入框（`hint`）。
     * `回退到此轮`：二次确认弹窗明确提示将同步通过 Git 回档该角色的工作区记忆与世界书，确认后调用 `POST /cards/{id}/rewind`。
     * `导演详情`（仅开启导演调试视角可见）：折叠展示本轮 `director_tier`、`<director_note>` 原文与 Token / 缓存命中统计。
5. **底部悬浮胶囊输入框（`Composer`）：**
   * 左侧 `+` 支持点击上传、粘贴板贴图、拖拽图片（先调 `POST /media/upload` 并在输入区上方显示缩略图）。
   * 右侧内联控件：**「推进剧情」单轮切换开关**（置 `force_director=true`，发送后自动复位）+ **快捷模型下拉胶囊**（随时切换当前卡 `main` 模型或恢复全局默认）+ 发送 / 中断（`POST /cards/{id}/turns/abort`）按钮。

### 4.3 右侧工作区文件抽屉（防剧透隔离）

* 调用 `GET /api/v1/cards/{id}/files` 展示角色卡文件树。
* **默认防剧透规则：** 普通模式下**仅显示 `MainAgentWorkSpace/`**，完全隐藏 `BackAgentWorkSpace/`；仅在顶部开启「导演调试视角」后才展示 `BackAgentWorkSpace/`。
* 点击任意 `.md` 文件支持「渲染预览 / 纯文本编辑」双模式切换；保存时调用 `PUT /api/v1/cards/{id}/files/{path}` 并提示已自动写入 Git 版本。

### 4.4 全局设置与单卡设置的继承模型

* **全局设置（弹窗，左侧分 Tab / 移动端顶栏横滑 Tab）：**
  1. **供应商与模型：** 增删改供应商（4 种 `api_type`、Base URL、API Key 掩码、自定义请求头、OpenAI `compat_json` 高级开关）与各供应商下的模型清单。
  2. **全局默认模型槽位：** 为 `main / back / memory / compact / heartbeat` 5 个槽位配置全局默认模型、温度与思考档位。
  3. **全局默认运行策略：** 全局默认每日做梦时间（可视化时间选择转 Cron，默认 `02:00`）、全局默认上下文压缩比例（默认 `90%`）。
  4. **外观与连接：** 浅色 / 深色 / 跟随系统切换；查看直连地址与管理访问 Token。
* **单卡设置（右侧抽屉，从左侧角色卡条目齿轮进入）：**
  1. **模型槽位覆写（`ModelSlotSelector`）：** 5 个槽位下拉首项均为 **`跟随全局默认（当前：xxx）`**，其余列出全局已配置的所有模型；已覆写槽位显示轻标签与「恢复跟随全局」按钮，保存即下一轮热生效。
  2. **导演触发策略：** 固定/随机轮次配置、关键词与正则标签输入、`retain_director_notes` 开关。
  3. **主动消息心跳：** 启用开关、随机空闲区间（分钟）、勿扰时段、连续未读熔断上限、允许附带生图开关。
  4. **做梦与上下文压缩：** **单卡做梦启用开关（`dream_config.enabled`）**、可选单卡做梦时间覆写（留空则继承全局）、压缩比例与可选绝对 Token 上限，以及 **「立即做梦」** 和 **「立即压缩」** 快捷按钮。

---

## 5. 同机直连、离线同步与开发代理配置

1. **直连与增量同步闭环：**
   * 页面首次访问若后端启用鉴权且本地无 Token，弹出极简「输入访问 Token」卡片（服务地址默认同源 `window.location.origin`）。
   * WebSocket 自动推导同源地址（`/ws?token=...`），断线执行指数退避重连（`1s -> 2s -> 4s -> 最大 15s`）。
   * 客户端维护 `last_seq_id`：每次 **WS 重连成功** 或 **浏览器切回前台（`visibilitychange`）**，自动调用 `GET /api/v1/sync?after_seq={last_seq_id}` 增量拉取离线期间到达的主动消息、异步生图完成事件与回退事件，精确刷新缓存与未读红点。
2. **`Traveler-web/vite.config.ts` 开发代理配置：**

   ```ts
   import { defineConfig } from 'vite';
   import react from '@vitejs/plugin-react';
   import tailwindcss from '@tailwindcss/vite';
   
   export default defineConfig({
     plugins: [react(), tailwindcss()],
     server: {
       host: '0.0.0.0', // 允许同局域网手机浏览器直接访问调试
       port: 5173,
       proxy: {
         '/api': { target: 'http://127.0.0.1:8000', changeOrigin: true },
         '/ws':  { target: 'ws://127.0.0.1:8000', ws: true },
       },
     },
   });
   ```

---

## 6. 分阶段开发与验收里程碑

1. **W1 — 后端小补丁 + 前端骨架**
   * 在 `Traveler-backend/` 补齐单卡 `dream_config.enabled` 配置与 `Traveler-web/dist` 静态托管回退路由。
   * 初始化 `Traveler-web/` 工程，完成仿 Gemini 的响应式三栏布局、浅/深双主题、Token 鉴权页与左侧角色卡列表加载。
2. **W2 — 流式对话、工具渲染与时空回溯**
   * 接通 WebSocket 与 `useStreamStore`，跑通 `phase` 提示、可折叠流式 `ThinkingBlock`、块级 Memo 富文本引擎（Markdown + Shiki + KaTeX）与 `Composer`（图片上传、推进剧情开关、模型快切、中断）。
   * 跑通 `ToolCallCard`（含应景生图 `media_pending -> media_ready` 占位替换与灯箱）、双模式重生成及二次确认 Git 回退。
3. **W3 — 配置继承体系与右侧工作区抽屉**
   * 实现全局设置弹窗与单卡设置抽屉（完整打通“跟随全局默认 / 单卡覆写”与单卡做梦开关）。
   * 完成右侧 `WorkspaceDrawer` 的 Markdown 预览/编辑保存及默认防剧透隔离逻辑。
4. **W4 — 辅助视图、离线补拉与手机浏览器实机验收**
   * 完成媒体库、任务与心跳总览、Skills & MCP 能力中心视图。
   * 验证切后台唤醒后的 `/api/v1/sync?after_seq=` 补拉与未读红点同步，完成手机浏览器局域网直连实测与 `npm run build` 单端口同机部署验收。