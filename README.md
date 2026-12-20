<div align="center">
  <img src="Traveler-web/public/icon.png" alt="Traveler 应用图标" width="96" height="96" />
  <h1>Traveler</h1>
  <p><strong>面向深度叙事与长期陪伴的双 Agent 常驻型 Role Play 智能体系统</strong></p>
  <p>本地独立工作区 · 演导分离双智能体 · 强约束状态引擎 · 主动心跳与定时做梦 · 零信任端到端加密跨端同步</p>
</div>

---

## 项目简介

**Traveler** 是一套面向单用户、多角色长期演进场景设计的全栈常驻型 Role Play 智能体平台。

与传统无状态聊天窗口不同，Traveler 为每一张角色卡建立了独立的本地文件系统工作区与 Git 版本历史，将**幕后导演（BackAgent）**与**前台演员（MainAgent）**彻底解耦，并结合结构化状态引擎、定时记忆整理（做梦）以及主动消息心跳，让角色不仅拥有稳定的文风与人设，更能持续记住经历、随剧情真实演化状态，并在恰当的时刻主动联系你。

系统同时提供**同源托管的 Web 桌面端**、**原生体验的 Android 移动端**与**零信任加密中转服务（Traveler-relay）**，无论在家庭局域网还是外出公网环境，均可安全、实时地同步全部对话、状态与角色工作区。

---

## 核心特点

- **双 Agent 演导分离架构**：前台 `MainAgent` 专注角色扮演、细腻文风与多模态表达；幕后 `BackAgent` 负责查阅世界书与长期记忆、推演剧情节点并按规则结算状态。支持每轮按需开启「推进剧情」强制唤醒导演，或打开「导演视角」实时查看幕后工具调用轨迹与隐藏属性。
- **每卡独立 Git 化工作区与时空回退**：每张角色卡隔离存放于独立目录，划分为前台区（`MainAgentWorkSpace`，含 `Memories`、`Worldbook`、`Skills`、`SOUL.md` 等）、导演区（`BackAgentWorkSpace`）与状态区（`State`），配合 SQLite WAL + FTS5 全文检索和自动 Git 快照，支持回退至任意历史轮次或第 0 轮重新开局，历史对话、记忆文件与数值状态原子同步回档。
- **强约束结构化状态引擎**：支持时间地点、数值、进度条、文本、列表、心声以及带防剧透保护的隐藏状态（如心防值），内置范围约束、单轮变动限幅与变动理由记录。前台状态胶囊实时展示最新动态，状态变动卡片逐轮可追溯。
- **常驻生命感：主动心跳与夜间做梦**：内置异步后台调度引擎，支持按单卡覆盖或全局继承配置「主动消息心跳（支持勿扰时段与连续未读上限熔断）」与「定时记忆做梦 / 对话压缩」。Android 端配合前台保活与本地通知，可第一时间收到角色主动发来的消息并点击直达会话。
- **四阶段角色卡构建师工作台**：内建 SQLite 虚拟草稿沙盒，支持「导入 SillyTavern 角色卡（PNG / JSON / CharX）自动剥离旧正则与残留状态栏」「从零灵感四阶段共创」「二次无损改造现有角色卡」三种模式，经红绿 Diff 人工审核确认后再原子写入磁盘，确保现有角色数据零污染。
- **全栈可扩展能力体系**：统一管理全局共享与单卡私有 `Skills` 技能包（支持安全校验与 Zip 一键导入）及外部 `MCP Server` 连接，支持多模型槽位分流（主对话、导演、思考、视觉、生图、记忆整理各自独立配置模型）。
- **无公网 IP 零信任远程接入**：Android 移动端原生支持「局域网高速直连」与「Relay 中转」双模式无缝切换。通过单二进制 Go 中转节点，客户端与本地后端建立基于 **Noise_NK（X25519 + ChaCha20-Poly1305 + SHA-256）** 的端到端加密隧道，支持扫码秒速配对与大文件分块加密传输，中转节点全程无法解密任何明文，敏感凭据由 Android Keystore 硬件加密托管。

---

## 核心功能矩阵

| 功能模块 | 关键能力说明 |
| :--- | :--- |
| **沉浸式主对话** | 流式输出、可折叠思考过程、Markdown 与双主题代码语法高亮、LaTeX 数学公式渲染、多图发送与灯箱查看/保存、快捷模型切换、重生成（保留/重跑导演）、任意轮次时空回退 |
| **结构化状态与工作区** | 顶部置顶状态胶囊、逐轮状态变动明细与变动原因、独立工作区状态仪表盘与 VFS 文件浏览器、在线编辑与只读防误改保护、导演视角一键解锁隐藏状态与幕后区 |
| **角色卡构建师** | 兼容 SillyTavern V1/V2/V3 PNG、JSON、Lorebook 与 `.charx` 确定性解包；四阶段 AI 共创与世界书无损分目录转写；虚拟草稿箱红绿 Diff 审阅与原子落盘 |
| **任务调度与主动心跳** | 角色卡调度总览面板、主动消息心跳排期与手动触发、定时夜间做梦与记忆压缩、后台任务执行队列可视化追踪与单条立即重跑 |
| **能力中心（Skills & MCP）** | 全局共享技能与角色私有技能浏览、校验与导入导出；外部 MCP Server 接入管理、连通性测试与工具发现 |
| **媒体库与多模态** | 按角色归类的聊天图片与 AI 生成图片画廊、图片预览与系统相册原图保存、移动端受鉴权 LRU 本地磁盘缓存 |
| **多端互联与安全体系** | Web 单端口同源托管、Android 浅色/深色主题自适应、访问令牌鉴权（`RP_AUTH_TOKEN`）、服务端二维码配对、Relay 端到端加密隧道与 Android 14/15 前台服务保活 |

---

## 界面实景预览

### Web 桌面端

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/web-chat.png" alt="Web 端主对话界面（浅色）" />
      <br />
      <strong>沉浸式主对话与 MCP 场景插画（浅色主题）</strong>
      <br />
      <sub>单行横滑状态条、角色头像与楼层卡片、思考过程折叠以及异步生成的场景插画与参数面板</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/web-workspace-dark.png" alt="Web 端导演视角与状态面板（深色）" />
      <br />
      <strong>导演视角、状态变动明细与隐藏指标（深色主题）</strong>
      <br />
      <sub>可折叠状态变动卡片与变动理由、导演详情入口，以及右侧含隐藏终局标记与更新规则的分组状态面板</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/web-architect.png" alt="Web 端角色卡构建师工作台" />
      <br />
      <strong>角色卡构建师工作台</strong>
      <br />
      <sub>四阶段虚拟草稿沙盒：支持导入酒馆卡（PNG / JSON / CharX）、从零共创与无损 Diff 改造</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/web-scheduler.png" alt="Web 端任务与心跳调度中心" />
      <br />
      <strong>任务与心跳后台调度中心</strong>
      <br />
      <sub>集中管理各角色主动消息心跳、夜间记忆做梦排期、勿扰策略与后台异步任务队列</sub>
    </td>
  </tr>
</table>

### Android 移动端

<table>
  <tr>
    <td width="25%" align="center">
      <img src="docs/screenshots/android-chat.png" alt="Android 端主对话页" width="215" />
      <br />
      <strong>主对话与状态胶囊</strong>
      <br />
      <sub>流畅原生交互、状态条、思考过程与快捷模型切换</sub>
    </td>
    <td width="25%" align="center">
      <img src="docs/screenshots/android-drawer.png" alt="Android 端左侧导航抽屉" width="215" />
      <br />
      <strong>多角色导航抽屉</strong>
      <br />
      <sub>角色卡检索、媒体库 / 心跳 / 能力中心快捷入口</sub>
    </td>
    <td width="25%" align="center">
      <img src="docs/screenshots/android-workspace-dark.png" alt="Android 端深色角色工作区" width="215" />
      <br />
      <strong>深色工作区与导演视角</strong>
      <br />
      <sub>完整结构化状态面板、更新规则与文件树切换</sub>
    </td>
    <td width="25%" align="center">
      <img src="docs/screenshots/android-connect.png" alt="Android 端连接与加密中转配对页" width="215" />
      <br />
      <strong>扫码配对与加密中转</strong>
      <br />
      <sub>局域网直连 / Noise_NK 端到端加密隧道双模式</sub>
    </td>
  </tr>
</table>

---

## 仓库结构与技术栈

```text
Traveler/
├── Traveler-backend/           # Python 3.12 + FastAPI + SQLite WAL/FTS5 + uv + MCP 后端守护进程
├── Traveler-web/               # React 19 + TypeScript 5 + Vite 6 + Tailwind CSS v4 Web 前端
├── Traveler-relay/             # Go 1.23+ 单二进制零信任 WebSocket 中转节点（Noise_NK 隧道）
├── Traveler-android/           # Expo SDK 53 + React Native 0.79 + TypeScript 原生安卓客户端
└── docs/                       # 架构规格书、各端开发手册与实景截图资源
```

### 核心设计文档

- 后端工程规格书：[docs/多工作区多agent-rp-智能体后端工程规格书.md](docs/多工作区多agent-rp-智能体后端工程规格书.md)
- 状态引擎与角色卡构建师计划书：[docs/traveler-状态引擎与角色卡构建师全栈开发计划书.md](docs/traveler-状态引擎与角色卡构建师全栈开发计划书.md)
- Web 前端开发手册：[docs/traveler-web-前端开发手册.md](docs/traveler-web-前端开发手册.md)
- Relay 中转服务与传输层开发手册：[docs/traveler-relay-中转服务与传输层开发手册.md](docs/traveler-relay-中转服务与传输层开发手册.md)
- Android 移动端开发手册：[docs/traveler-android-移动端开发手册.md](docs/traveler-android-移动端开发手册.md)

---

## 快速开始

### 1. 启动后端守护进程

```powershell
Set-Location Traveler-backend
uv sync --python 3.12
uv run uvicorn app.main:app --host 0.0.0.0 --port 8000
```

> 若需要启用访问鉴权，可通过环境变量设置 `RP_AUTH_TOKEN`；生产构建 Web 前端后，直接访问 `http://127.0.0.1:8000` 即可单端口同源打开 Web 界面。

### 2. Web 前端开发与构建

```powershell
Set-Location Traveler-web
npm install

# 开发模式（热更新）
npm run dev

# 生产构建（产物输出至 Traveler-web/dist/，自动由后端同源托管）
npm run build
```

### 3. 部署 Relay 零信任中转节点（可选）

若希望在无公网 IP 环境下让 Android 客户端随时加密连接家中后端，可部署轻量化 Go 中转节点：

```bash
cd Traveler-relay
docker compose up -d --build
```

启动后，在 Web 端「全局设置 -> 远程中转」填入中转地址并开启服务，即可生成二维码供 Android 端一键扫码配对。

### 4. Android 移动端开发与打包

```powershell
Set-Location Traveler-android
npm install

# 启动 Metro 开发服务
npm run start

# 本地打包 Debug APK（自动映射短盘符，规避 Windows 路径上限）
npm run build:apk:debug

# 本地打包 arm64-v8a 正式签名 Release APK（签名配置方式见 Traveler-android/signing/README.md）
pwsh -NoProfile -ExecutionPolicy Bypass -File ./scripts/build-android-debug.ps1 -Prebuild -Release -Architectures arm64-v8a
```

正式签名密钥库与配置说明请参考 [Traveler-android/signing/README.md](Traveler-android/signing/README.md)（所有真实 `.keystore`、`signing.properties` 与打包产物均已配置 `.gitignore` 严格隔离，绝不入库）。

---

## 测试与质量验证

```powershell
# 后端代码检查与全量离线测试
Set-Location Traveler-backend
uv run ruff check app tests
uv run pytest

# Web 前端类型检查与生产构建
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
