# Traveler — Android 移动端开发手册 (v1.0)

> **给 AI 编程助手的执行指引（必读）：**
>
> 1. **先读现有契约与配套手册再编码：** 移动端工程位于 `Traveler/Traveler-android/`。在编写任何网络层、类型定义与业务界面前，**必须先完整阅读 `Traveler-backend/app/transport/rest_api.py`、`Traveler-web/src/api/types.ts`、`Traveler-web/src/api/endpoints.ts` 以及配套的 `docs/traveler-relay-中转服务与传输层开发手册.md`**，确保所有接口路径、请求载荷、WebSocket 事件帧及 `Noise_NK` 端到端加密隧道协议 100% 精确对齐。
> 2. **双模式传输对业务层 100% 透明：** 移动端必须支持用户自由配置并随时切换 **「直接通信后端（Direct 模式）」** 与 **「使用 Relay 中转（Relay 模式）」**。两种模式的差异必须被严格封闭在 `src/transport/` 抽象层内；所有上层 TanStack Query Hooks、Zustand Store 与 UI 组件**严禁**硬编码 `fetch('/api/...')` 或编写 `if (mode === 'relay')` 业务分支。
> 3. **功能与 Web 端 100% 对齐，视觉简洁明亮：** 完整覆盖 `Traveler-web` 现有的全部核心与进阶功能（流式双 Agent 对话、`StateAgent` 三视角状态引擎、防剧透工作区文件浏览与编辑、角色卡构建师四阶段工作台、媒体库、任务与心跳中心、Skills & MCP 能力中心、全局与单卡继承式设置），界面设计融合 `getpaseo/paseo` 与 `stablyai/orca` 的明亮极简现代工具美学。
> 4. **本地局域网真机联调环境说明：** 本地局域网已部署开启了接入密钥（`x-relay-secret` / `relaySecret`）的 `Traveler-relay` 容器实例，且连接地址与密钥已写入本地受 `.gitignore` 保护的 `Traveler-backend/.env` 中。开发移动端联调时，直接启动本地 `Traveler-backend` 即可自动连入局域网中转服务并通过 `/api/v1/relay/pairing-offer` 获取完整配对链接，**严禁将 `.env` 内的真实密钥硬编码进受 Git 跟踪的移动端源码或测试文件**。

---

## 1. 技术栈选型与工程目录规划

### 1.1 核心技术栈矩阵

| 层级 | 选型 | 选型依据与移动端工程优势 |
| :--- | :--- | :--- |
| **核心运行时与路由** | **Expo SDK 53+ (React Native 新架构 Fabric / Hermes) + Expo Router v4 + TypeScript 5** | 对齐参考仓 `getpaseo/paseo` 工程底座，原生支持 `traveler://` 深度链接路由与高帧率并发渲染 |
| **样式与设计系统** | **`react-native-unistyles` v3 + `lucide-react-native` + `react-native-svg`** | 借鉴 `getpaseo/paseo`，基于 C++ JSI 注入语义化设计令牌与安全区尺寸，明暗切换零桥接延迟、零闪烁 |
| **状态管理与数据缓存** | **Zustand v5**（高频流式缓冲 / 连接运行态）+ **TanStack Query v5**（REST 资源缓存） | 与 `Traveler-web` 状态分层模型 1:1 映射，隔离高频 `text_delta` 吐字与静态列表重渲染 |
| **端到端加密原语** | **`@noble/curves` + `@noble/ciphers` + `@noble/hashes` + `expo-crypto`** | 纯 TypeScript 零第三方 C++ 编译风险，在 Hermes 上高速执行 `Noise_NK_25519_ChaChaPoly_SHA256` 握手与分块加解密 |
| **列表、键盘与手势** | **`@shopify/flash-list` + `react-native-keyboard-controller` + `@gorhom/bottom-sheet`** | 彻底解决 Android 长对话掉帧、软键盘顶飞布局以及原生跟手抽屉交互三大移动端核心痛点 |
| **持久化与安全存储** | **`expo-secure-store`**（Token 与私钥凭据）+ **`react-native-mmkv`**（同步游标 `last_seq_id` 与设置缓存） | 敏感凭证进 Android Keystore 硬件级保护；高频离线同步游标读写达微秒级 |
| **多媒体、扫码与文件** | **`expo-image` + `expo-camera` + `expo-image-picker` + `expo-document-picker` + `expo-file-system`** | 受鉴权或经 Relay 解密的媒体文件落入应用私有缓存目录后交由 `expo-image` 磁盘缓存渲染，零内存泄漏 |
| **后台通知与可选保活** | **`expo-notifications` + `@notifee/react-native` (Foreground Service)** | 默认退后台省电离线同步；开启可选开关后通过合规 Android 前台服务维持连接并即时推送角色主动消息 |

### 1.2 `Traveler-android/` 源码目录规划

```text
Traveler-android/
├── app.json                            # Expo 配置 (package: com.traveler.app, scheme: "traveler", edgeToEdgeEnabled: true)
├── eas.json                            # 本地 APK / 正式签名构建配置
├── package.json
├── tsconfig.json
└── src/
    ├── app/                            # Expo Router 文件路由层
    │   ├── _layout.tsx                 # 根级 Provider 树 (Unistyles / Gesture / Keyboard / Query / Transport / SystemBars)
    │   ├── connect.tsx                 # 首次连接向导、扫码配对与主机连接档案管理页
    │   └── (drawer)/                   # 主应用抽屉导航组
    │       ├── _layout.tsx             # 左侧滑出导航抽屉宿主
    │       ├── index.tsx               # 主对话视图 (ChatScreen)
    │       ├── workspace/[cardId].tsx  # 角色卡工作区全屏页 (「状态」只读页签 + 「文件」预览/编辑页签)
    │       ├── card-settings/[cardId].tsx # 单卡设置全屏页 (5 页签继承覆写配置)
    │       ├── architect.tsx           # 角色卡构建师移动端工作台 (4 阶段步进 + 对话/草稿/Diff 切换)
    │       ├── media.tsx               # 媒体库视图
    │       ├── scheduler.tsx           # 任务与心跳总览视图
    │       ├── capabilities.tsx        # Skills 与 MCP 能力中心视图
    │       └── settings.tsx            # 全局设置全屏页 (供应商/默认槽位/运行策略/外观连接与后台通知)
    ├── theme/
    │   ├── tokens.ts                   # 融合 Paseo Zinc 阶梯与 Orca 语义变量的明亮/深色色彩与排版令牌
    │   ├── unistyles.ts                # Unistyles 主题注册与自适应断点配置
    │   └── SystemBarsManager.tsx       # Android Edge-to-Edge 沉浸式透明状态栏与导航栏图标反色控制
    ├── transport/                      # <-- 双模式统一通信核心层（业务层唯一网络入口）
    │   ├── types.ts                    # HostProfile (direct | relay)、TransportClient 统一接口与连接状态枚举
    │   ├── TransportManager.ts         # 当前活跃主机连接生命周期、AppState/NetInfo 联动重连与离线 sync 协调器
    │   ├── DirectTransportClient.ts    # 直连实现：原生 Fetch/XHR + 直连 /ws?token=...
    │   ├── RelayTransportClient.ts     # 中转实现：Relay v2 客户端 WS + Noise_NK 安全通道 + HTTP-over-WS 分块隧道
    │   ├── pairing.ts                  # traveler://pair?... 配对 URI 解析器与表单互转校验
    │   └── crypto/
    │       ├── noiseNk.ts              # Noise_NK_25519_ChaChaPoly_SHA256 握手状态机 (对齐后端 noise_nk.py)
    │       └── protectedRecords.ts     # 6 字节认证分块记录编解码器与 "TR" 二进制流式分块帧封装
    ├── api/
    │   ├── types.ts                    # 100% 对齐 Traveler-web/src/api/types.ts 的领域契约
    │   ├── endpoints.ts                # 基于 TransportManager 封装的 45+ 个强类型接口函数与 Query Keys
    │   └── mediaCache.ts               # 受保护媒体与构建师候选头像本地文件缓存管理器 (供 AuthImage 零流量复用)
    ├── stores/
    │   ├── useHostStore.ts             # 多主机连接档案列表 (Direct/Relay)、当前选中档案与 SecureStore 凭证读写
    │   ├── useStreamStore.ts           # 主对话实时流阶段 (phase)、thinking/text 增量节流缓冲与工具执行态
    │   ├── useArchitectStreamStore.ts  # 构建师流式对话、工具胶囊事件与草稿变更通知缓冲
    │   ├── useStateHighlightStore.ts   # 状态胶囊变动微光动画与变动角标计时队列
    │   └── useUIStore.ts               # 主题偏好、当前活跃角色卡、导演调试视角开关、未读红点字典与后台常驻开关
    ├── background/
    │   ├── ForegroundKeepAlive.ts      # 可选 Android 前台服务连接保活控制器
    │   └── ProactiveNotifier.ts        # 监听 proactive 轮次完成事件、触发系统通知与点击深链跳转
    └── components/
        ├── ui/                         # 基础原子组件 (SurfaceCard, PillBadge, SegmentedTabs, BottomSheetModal, FormField, SwitchRow)
        ├── chat/                       # TopBar, StateBar, MessageList, UserBubble, AssistantTurn, ThinkingBlock, ToolCallCard, MarkdownBlock, Composer, TurnActionSheet
        ├── workspace/                  # StateReadOnlyTab, VfsFileTreeTab, MarkdownCodeEditor
        ├── architect/                  # ArchitectLauncher, StageStepper, ArchitectChatTab, ArchitectDraftTab, UnifiedDiffViewer, WorldbookSplitList, GreetingSelector
        ├── settings/                   # ProviderEditorSheet, ModelBatchPickerSheet, ModelSlotSelector, HostProfileEditor, QRScannerModal
        └── common/                     # AuthImage, ImageLightbox, ConfirmDialog, ConnectionStatusPill, ToastBanner
```

---

## 2. 简洁明亮的视觉规范与设计令牌系统

移动端默认采用**明亮模式（Light First）**，同时内置深色模式与跟随系统切换。视觉设计深度融合两个参考项目的核心精髓：

* **借鉴 `getpaseo/paseo`：** 采用极度干净的中性 **Zinc 灰阶表面阶梯**（`#FFFFFF -> #FAFAFA -> #F4F4F5 -> #E4E4E7`）、克制利落的**墨黑主操作按钮**（`#18181B`）、归一化等明度高辨识度**状态指示圆点（`6dp`）**，以及圆角分组的移动端设置卡片（`SettingsSection` + `SettingsCard`）。
* **借鉴 `stablyai/orca`：** 摒弃廉价的大面积弥散重阴影与花哨背景渐变，依靠**高对比度语义化平面与 `1dp`（或 `hairlineWidth`）精细边框**划分空间边界，辅以清爽克制的专业蓝高亮焦点色，使长文本阅读、代码块、状态面板与 Diff 审阅在手机屏幕上呈现出清爽通透的现代工具质感。

### 2.1 双主题语义色彩令牌表（`src/theme/tokens.ts`）

| 语义令牌名称 | 明亮模式（默认主打 · 清透纯净） | 深色模式（夜间护眼 · 纯粹深灰） | 适用组件与界面层级 |
| :--- | :--- | :--- | :--- |
| `background` (`surface0`) | `#FFFFFF` | `#121214` | 主对话阅读画布、编辑器阅读底色、模态面板主底色 |
| `card` (`surface1`) | `#FAFAFA` | `#18181B` | 思考折叠块（`ThinkingBlock`）、工具调用卡（`ToolCallCard`）、设置分组卡片底色 |
| `sidebar` (`surface2`) | `#F4F4F5` | `#1F1F23` | 左侧导航抽屉底色、用户消息气泡（`UserBubble`）、分段控制器轨道底色、内嵌代码块底色 |
| `surfaceActive` (`surface3`) | `#E4E4E7` | `#27272A` | 列表行按压反馈态（Pressed）、侧边栏当前选中角色卡底色 |
| `border` | `#E4E4E7` | `#27272A` | 卡片外边框、顶部状态栏下分割线、输入框常态描边 |
| `borderSubtle` | `#F1F1F4` | `#202024` | 设置列表项内部分割细线、表格单元格内线 |
| `foreground` | `#18181B` | `#F4F4F5` | 正文主文字、角色名称、一级标题 |
| `foregroundMuted` | `#71717A` | `#A1A1AA` | 次要说明文字、思考块正文、工具参数摘要、未选中 Tab 标签 |
| `foregroundExtraMuted` | `#A1A1AA` | `#71717A` | 时间戳、字数统计、输入框占位提示文字 |
| `primary` / `primaryFg` | `#18181B` / `#FAFAFA` | `#F4F4F5` / `#18181B` | 主发送按钮、阶段确认推进按钮、核心 CTA 胶囊（高对比墨黑/纯白） |
| `accent` / `accentSoft` | `#2563EB` / `#EFF6FF` | `#60A5FA` / `#172554` | 品牌焦点色：「推进剧情」激活态、状态数值微光闪烁、链接、已选复选框与模型小徽标 |
| `statusDotOnline` | `#299F51`（浅底 `#DCFCE7`） | `#35C264`（浅底 `#14532D`） | 直连/Relay 已就绪圆点、`MCP connected`、文件「已确认」徽标 |
| `statusDotRunning` | `#268AE0`（浅底 `#DBEAFE`） | `#5CAAF6`（浅底 `#1E3A8A`） | 重连同步中、构建师「已转写」徽标、工具执行中指示点 |
| `directorWarn` / `warnSoft` | `#B45309` / `#FEF3C7` | `#FBBF24` / `#451A03` | **导演调试视角**顶栏警示条、隐藏状态字段琥珀徽标、构建师「AI 补充（待审）」徽标 |
| `danger` / `dangerSoft` | `#DC2626` / `#FEE2E2` | `#F87171` / `#450A0A` | 连接断开圆点、中断生成按钮、Git 时空回退与删除高危操作确认 |
| `diffAddFg` / `diffAddBg` | `#15803D` / `#F0FDF4` | `#4ADE80` / `#052E16` | 构建师红绿 Diff 视图新增行前景与淡绿底色 |
| `diffDelFg` / `diffDelBg` | `#B91C1C` / `#FEF2F2` | `#F87171` / `#450A0A` | 构建师红绿 Diff 视图删除行前景与淡红底色 |

### 2.2 排版尺度、圆角规范与 Android 原生触控准则

1. **排版与行高（适配中文长篇角色扮演沉浸阅读）：**
   * 对话正文：字号 `15.5sp`，行高 `26sp`（约 `1.68` 倍行距），段落间距 `10dp`，保障大段描写与对白呼吸感充足、长时间阅读不疲劳。
   * 思考块与工具摘要：字号 `13.5sp`，行高 `20sp`；代码与 JSON 统一使用等宽字体族 `monospace`（`13sp`）。
2. **克制统一的圆角阶梯：**
   * 全胶囊控件（底部悬浮输入外框、顶部状态胶囊、连接状态胶囊、模型快切标签）：`9999dp`（或多行展开时平滑过渡至 `24dp` 大圆角）；
   * 分组卡片、思考块、工具卡片、用户消息气泡：`14dp`（气泡发送方右下角收窄为 `4dp` 增强对话指向感）；
   * 底部跟手抽屉（`BottomSheet`）顶部圆角：`20dp`；内嵌小徽标：`6dp`。
3. **Android Edge-to-Edge 沉浸与触控规范：**
   * 全面启用 Android 边到边透明状态栏与透明三键/手势导航栏；明亮模式下强制设置深色状态栏图标（`statusBarStyle="dark"`）。
   * 底部悬浮输入区通过 `KeyboardStickyView` / `useReanimatedKeyboardAnimation` 实时绑定软键盘高度，键盘收起时底部垫高 `insets.bottom + 8dp`，键盘弹出时零间隙平滑贴合键盘上沿。
   * 所有可点击图标按钮（如单卡齿轮、菜单钮、展开箭头、复制按钮）命中热区最小为 **`44dp x 44dp`**（不足尺寸处使用 `hitSlop` 补齐）。
   * 在消息发送、切换「推进剧情」、状态胶囊加减分闪烁以及长按呼出消息菜单时，通过 `expo-haptics` 触发轻量的 `ImpactFeedbackStyle.Light` 或 `Selection` 触感反馈。

---

## 3. 双模式统一传输架构（直连 Direct vs 中转 Relay）

### 3.1 多主机连接档案数据模型（`src/stores/useHostStore.ts`）

允许用户配置并保存一个或多个后端档案（例如在家使用局域网 IP 直连以获得极速吞吐，外出在蜂窝网络下点击切换至 Relay 中转档案，或直接常驻使用 Relay 档案）：

```ts
export type ConnectionMode = 'direct' | 'relay';

export interface HostProfile {
  id: string;                       // 本地 UUID
  name: string;                     // 显示名称，如 "家用主机 (局域网)" 或 "家用主机 (公网中转)"
  mode: ConnectionMode;             // 'direct' | 'relay'
  // --- Direct 模式专用字段 ---
  directBaseUrl?: string;           // 如 "http://192.168.1.100:8000" 或 "https://rp.example.com"
  // --- Relay 模式专用字段 ---
  relayEndpoint?: string;           // 如 "wss://relay.example.com" 或 "ws://192.168.10.57:4000"
  relayServerId?: string;           // 如 "srv_9d81f03a7c2b4e19a650c812"
  daemonPublicKeyB64?: string;      // 32 字节 X25519 静态公钥 (标准 Base64)
  minimumSecurity?: 'protected' | 'legacy'; // 默认固定为 'protected' (Noise_NK)
  hasRelayAuthSecret?: boolean;     // 对应配对 URI 的 rsec 参数；敏感密钥本身存入 expo-secure-store
  // --- 共享元信息 (敏感 authToken 与 relayAuthSecret 单独按 profile.id 为键存入 expo-secure-store) ---
  hasAuthToken: boolean;
  lastConnectedAt?: number;
}
```

> **重要隔离要求：** 本地持久化同步游标 `last_seq_id`、同步纪元 `sync_epoch`、TanStack Query 内存缓存键前缀以及本地下载的媒体文件缓存目录，均须以 **`server_identity_key`**（直连取规范化 `directBaseUrl`，Relay 取 `relayServerId`）隔离命名空间，确保用户在多个不同后端实例间切换档案时数据绝不串台；而针对**同一台后端**在「局域网直连档案」与「Relay 中转档案」间切换时，若 `sync_epoch` 校验一致，可无缝复用已下载的图片缓存与对话状态。

### 3.2 `TransportClient` 统一接口契约（`src/transport/types.ts`）

```ts
export interface MultipartFilePart {
  fieldName: string;                // 如 "file"、"avatar_file" 或 "files"
  fileUri: string;                  // 本地文件 URI (file:///... 或 content://...)
  fileName: string;
  mimeType: string;
}

export interface TransportClient {
  readonly mode: ConnectionMode;
  connect(): Promise<void>;
  disconnect(): void;
  reconnectNow(): void;
  getStatus(): WsConnectionStatus;  // 'connected' | 'connecting' | 'reconnecting' | 'disconnected'

  // 1. 标准 JSON / 文本 API 调用（覆盖全部 40+ 个常规 REST 路由）
  requestJson<T>(
    path: string,
    options?: {
      method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      signal?: AbortSignal;
    },
  ): Promise<T>;

  // 2. 二进制资源下载落盘（专用于 GET /api/v1/media/{id} 与 /api/v1/architect/avatar）
  downloadToFile(
    path: string,
    destFileUri: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ mimeType: string; sizeBytes: number }>;

  // 3. 流式表单文件上传（专用于聊天发图、构建师导入 PNG/JSON/CharX 与导入 Skills）
  uploadMultipart<T>(
    path: string,
    options: {
      method?: 'POST' | 'PATCH';
      fields?: Record<string, string>;
      files: MultipartFilePart[];
      onProgress?: (sentBytes: number, totalBytes: number) => void;
      signal?: AbortSignal;
    },
  ): Promise<T>;

  // 4. 实时流与在线状态通道
  sendPresence(cardId: string | null): void;
  subscribeStatus(cb: (status: WsConnectionStatus) => void): () => void;
  subscribeFrame(cb: (frame: WsServerFrame) => void): () => void;
  subscribeAuthenticatedOpen(cb: (info: { isReconnect: boolean }) => void): () => void;
}
```

### 3.3 双实现引擎内部机制对比

| 能力维度 | `DirectTransportClient`（直连引擎） | `RelayTransportClient`（中转引擎） |
| :--- | :--- | :--- |
| **物理连接建立** | REST 直接请求 `${directBaseUrl}${path}`（带 `Authorization: Bearer <token>` 头）；实时通道连 `ws(s)://${host}/ws?token=...` | 建立**唯一一条** WebSocket 至 `${relayEndpoint}/ws?serverId=${sid}&role=client&v=2`（若档案配置了私有节点 `relayAuthSecret`，自动附加 `&relaySecret=${encodeURIComponent(secret)}` 查询参数以通过中转节点 `401` 准入校验） |
| **加密与鉴权握手** | 依赖局域网受控环境或 HTTPS/WSS 传输层 TLS + Token 校验 | 1. 执行 `Noise_NK_25519_ChaChaPoly_SHA256` 双向密钥协商（校验服务端静态公钥防中间人）；<br>2. 派生 `CipherState` 开启 `ProtectedRecord` 认证分块收发；<br>3. 发送 `{"type": "auth", "token": "..."}` 等待 `auth_ok` 后正式进入 `connected` 态 |
| **`requestJson`** | 原生 `fetch()` 解析 JSON 与 `ApiError` | 生成唯一 `req_id` 发送 `http_request` 文本帧，在 `pendingRequests` Map 中挂起 Promise 等待匹配的 `http_response` 帧（超时默认 `60s`，对话/构建师提交设 `180s`） |
| **`downloadToFile`** | 调用 `FileSystem.createDownloadResumable` 携带 `Authorization` 头直接流式写入本地缓存文件 | 发送 `http_request`，接收 `http_response_start` 与连续 `"TR"` `0x02 RES_CHUNK` 二进制分块帧，增量追加写入临时文件后原子重命名至 `destFileUri` |
| **`uploadMultipart`** | 使用原生 `XMLHttpRequest` + `FormData` 上传文件 URI 并回调 `upload.onprogress` | 在客户端按标准 `multipart/form-data; boundary=...` 规范拼装头部并通过 `expo-file-system` 分块（每块 `256 KiB`）读取本地文件，发送 `http_request_start` + 连续 `"TR"` `0x01 REQ_CHUNK` 原生二进制帧（末帧置 `EOF`），实时回调字节进度；`signal` 取消时发送 `http_abort` 帧 |
| **心跳与断线探测** | 每 `25s` 发 `{"type": "ping"}`，`60s` 无 `pong` 判定僵死重连；连续 `1006` 触发 HTTP 鉴权探测 | 同左；当底层 WS 未就绪时挂起的 API 请求在重连窗口（`5s`）内自动等待通道恢复或明确抛出可读网络断开错误 |

### 3.4 移动端网络切换与 `Subscribe-Before-Read` 离线同步闭环

手机端在电梯、地铁、Wi-Fi 切蜂窝数据以及锁屏唤醒场景下极易发生连接闪断，`TransportManager` 必须实现比桌面浏览器更敏捷的恢复策略：

1. **三路唤醒源：**
   * `@react-native-community/netinfo`：监听到网络从离线恢复或网络类型切换（如 `wifi -> cellular`）时，**立即重置退避计时器执行 `reconnectNow()`**，绝不傻等 15 秒退避；
   * `AppState`：从 `background` 切回 `active` 时，若连接已断则立即重连，若连接仍存活则立即发一次 `ping` 探活并触发一次增量 `sync` 检查；
   * WebSocket `onAuthenticatedOpen({ isReconnect: true })`。
2. **零漏帧增量补拉（对齐 `ecosystem-protocol-notes.md` 3.4 节）：**
   * 通道 `connected` 瞬间开启内存缓冲队列暂存在线到达的 `kind === 'sync'` 帧；
   * 读取 `MMKV` 中持久化的 `{ lastSeqId, syncEpoch }`，循环请求 `GET /api/v1/sync?after_seq=${lastSeqId}&limit=200` 直至 `has_more === false`；
   * **纪元突变保护：** 若响应返回的 `epoch` 与本地 `syncEpoch` 不一致（例如后端重置了数据库），立即将本地 `lastSeqId` 归零并执行 `queryClient.invalidateQueries()` 全量重拉角色卡列表与当前打开的对话轮次；
   * 正常增量模式下，按序应用补拉事件（精确更新对应卡片轮次缓存、替换 `media_ready` 图片状态、刷新 `state_updated` 数值、处理 `rewound` 截断本地历史并重算未读红点），随后过滤掉内存缓冲中 `seq_id <= head_seq` 的重复帧并回放剩余新帧，最后更新 `MMKV` 中的 `lastSeqId = maxSeq`。

---

## 4. 全功能模块移动端交互与界面详细规格（100% 对齐 Web 端）

### 4.1 连接向导、扫码配对与双模式档案切换（`connect.tsx` & `HostProfileEditor`）

1. **极简明亮的首屏连接向导：**
   * 顶部提供醒目的 **「扫码快速配对」**（调用 `expo-camera` 扫描 `Traveler-web` 全局设置中生成的二维码）与 **「从剪贴板粘贴配对链接」**（自动识别 `traveler://pair?...` 并一键填充所有参数）。
   * 下方提供双模式分段切换器（`SegmentedTabs`）：**`直连后端 (Direct)`** | **`Relay 中转 (Relay)`**：
     * **直连模式表单：** 连接名称、服务地址（`http://` 或 `https://`，自动校验 URL 格式并提示 Android 明文 HTTP 局域网支持）、访问令牌（密码掩码输入，支持显隐切换）。
     * **Relay 中转模式表单：** 连接名称、Relay 服务地址（`wss://` 或 `ws://`）、Server ID（`srv_...`）、后端静态公钥（Base64 校验 32 字节规范 X25519 公钥）、Relay 节点接入密钥（可选，对应配对链接 `rsec` 参数，密码掩码输入）、安全策略（默认锁定 `Noise_NK Protected` 防重放加密）、访问令牌。
   * 底部主按钮 **「测试连接并保存」**：点击后真实执行一次握手与 `/api/v1/cards` 鉴权探测，失败时以清晰中文提示具体环节（如 `Relay 服务器不可达`、`Relay 节点接入密钥错误 (401)`、`后端守护进程当前未在线 (1012)`、`静态公钥不匹配，握手失败` 或 `访问令牌错误 (401/1008)`），成功后直接进入主界面。
2. **应用内随时无缝切换：**
   * 左侧抽屉底部的 `ConnectionStatusPill` 实时显示当前模式与连接健康度（如 `直连已就绪` / `中转加密已就绪` / `重连同步中` / `连接已断开`）。
   * 点击该胶囊弹出底部面板：可一键手动重连、在不同已保存档案（如“局域网直连”与“外网 Relay 中转”）间毫秒级切换，或进入连接管理页新增/编辑档案。

### 4.2 左侧滑出导航抽屉与角色卡列表（`(drawer)/_layout.tsx`）

1. **顶部栏与建卡主入口：**
   * 应用标题 `Traveler` +「扫描新卡（`POST /api/v1/cards/rescan`）」图标按钮；
   * 即时角色搜索过滤输入框；
   * 明亮醒目的 **「+ 新建 / 导入角色卡」** 按钮（点击进入角色卡构建师；若 `GET /api/v1/architect/session` 检测到未提交草稿，按钮右侧展示 `继续草稿` 琥珀色轻标签）。
2. **三项快捷能力入口（紧凑卡片组）：**
   * `媒体库`、`任务与心跳`、`能力中心（Skills & MCP）`。
3. **角色卡虚拟列表（`FlashList`）：**
   * 每行包含：`40dp` 圆形角色头像（通过 `AuthImage` 加载并磁盘缓存）+ 角色名称 + 主动消息未读计数红点徽标（读取 `ui_unread_proactive_count`，点进聊天时乐观清零并异步调用 `POST /api/v1/cards/{id}/read`）+ 右侧独立的 **单卡设置图标按钮**（点击直接推入 `card-settings/[cardId]`，不强制打断当前正在聊的角色）。
4. **底部工具栏：**
   * 左侧 `ConnectionStatusPill`；右侧明暗主题快切图标 + 全局设置图标按钮。

### 4.3 主对话视图、高性能流式引擎与结构化状态条（`(drawer)/index.tsx`）

1. **顶部极简状态栏（`TopBar`）：**
   * 左侧抽屉呼出按钮 + 当前角色名称与生效 `main` 模型小徽标；
   * 右侧两个核心图标开关：
     * **导演调试视角开关**：开启后按钮呈琥珀色高亮，并在顶栏下沿展开一行 `22dp` 极细琥珀色状态提示条 `导演调试视角已开启 · 隐藏状态与幕后文件可见`；
     * **工作区入口按钮**：点击推入 `workspace/[cardId]` 查看结构化状态面板与角色工作区文件。
2. **顶部可折叠轻状态条（`StateBar`）：**
   * 仅当当前卡 `state_config.enabled === true` 且存在可见 `pinned: true` 字段（调试视角下含 `hidden: true` 的固定字段）时展示；
   * 支持横向轻滑浏览胶囊：`gauge` 渲染「字段名 + 当前值/上限 + 细进度条」，`number` / `text` / `tags` 渲染紧凑信息胶囊；
   * 收到 `state_updated` 同步事件时，变更字段触发 `1.4s` 蓝色微光呼吸边框、轻微触感反馈及 `+2` / `-1` 弹入角标；点击任意状态胶囊弹出轻量浮层显示本轮变动原因 `reason`；点击右侧展开箭头直接跳转工作区「状态」全量页签。
3. **高性能对话列表（`MessageList`）与回复渲染（`AssistantTurn`）：**
   * 初始加载最新 `50` 条轮次，上滑触顶自动加载历史分页并锁定视觉阅读位置不跳动；流式生成期间仅当列表距底部 `< 80dp` 时自动平滑贴底，用户上翻查阅上文时立即停止抢夺滚动条并浮现右下角「回到底部」悬浮圆钮。
   * 主动消息轮次（`origin === 'proactive'`）不渲染用户气泡，在角色回复顶部居中渲染柔和胶囊标签 `14:32 · 角色主动发来消息`。
   * `AssistantTurn` 严格按序渲染：
     1. **阶段指示器（`phase`）**：`director_thinking` 渲染柔和呼吸文字 `剧情酝酿中...`，进入 `main_streaming` 吐字后平滑消隐；
     2. **可折叠思考面板（`ThinkingBlock`）**：流式展示 `thinking_delta` 与思考秒数，正文吐字开始时自动折叠（若用户已手动点开则尊重用户保持展开）；
     3. **工具调用与异步生图卡（`ToolCallCard`）**：Skill / MCP 工具调用渲染为 `surface1` 圆角细框卡片，点击展开格式化入参 JSON 与返回摘要；应景生图处于 `media_pending` 时渲染固定比例微光骨架屏，收到 `media_ready` 后由 `AuthImage` 下载至本地缓存并平滑淡入实图，点击进入支持双指捏合缩放与「保存原图到相册」的 `ImageLightbox`；
     4. **块级缓存流式富文本（`MarkdownBlock`）**：使用 `32ms` 节流帧合并高频 `text_delta`，将 Markdown 按空行/闭合围栏切分为已闭合历史块与末尾活跃块——历史块通过 `React.memo` 完全冻结不重绘，仅重解析最后一个活跃段落；原生渲染标题、引用块、列表、可横向滑动的 GFM 表格、自适应明暗主题语法高亮代码块（右上角带一键复制）及行内/块级数学公式；
     5. **本轮状态变动微标**：当本轮可见 `state_patches` 非空时，在回复正文下方渲染一行极轻摘要（如 `状态变动：好感度 +2（雨中替她撑伞） · 获得「热可可」`，调试视角下隐藏字段变动带琥珀色 `[隐藏]` 标记）；
     6. **触控友好的消息操作交互**：最新一轮底部常驻轻量半透明快捷按钮（`复制`、`重生成`、`更多`），且任意历史轮次均支持**点击操作图标或长按消息**呼出 `TurnActionSheet` 底部抽屉：
        * `复制全文` / `自由选择局部文本`；
        * `仅重生成角色回复 (main_only)`（仅最新轮可用）；
        * `连同导演重生成 (full_turn)`（仅最新轮可用，底部抽屉内直接提供可选的临时引导词 `hint` 输入框）；
        * `回退到此轮 (Rewind)`（弹出 `ConfirmDialog` 明确提示将通过 Git 同步回档世界书、记忆与结构化状态数值；支持在对话顶栏菜单触发「回退至第 0 轮重新开局」，自动保留 `initial_greeting` 默认开场白）；
        * `查看导演干预与 Token 详情`（仅开启导演调试视角时展示：完整显示 `director_tier`、`<director_note>` 原文以及 `main / back / state` 分项 Token 与 Prefix Cache 缓存命中统计）。
4. **底部悬浮胶囊输入区（`Composer`）：**
   * 顶部内联紧凑控制条（单手拇指易触达）：
     * **「推进剧情」单轮切换胶囊**（激活时置 `force_director = true` 并呈蓝色高亮，消息发出后自动复位）；
     * **当前卡 `main` 模型快捷切换胶囊**（点击弹出底部模型选择列表，支持秒切模型或一键恢复跟随全局默认）。
   * 主胶囊栏：左侧 `+` 附件按钮（支持从手机相册选图或直接调用相机拍照，调用 `uploadMultipart('/api/v1/media/upload')` 上传并在胶囊上方横向展示带进度与删除叉号的缩略图）+ 中央自适应多行输入框（最大高度 `140dp`）+ 右侧墨黑圆形「发送」按钮（流式生成期间自动变为红色「停止中断」按钮，点击调用 `POST /api/v1/cards/{id}/turns/abort`）。

### 4.4 角色工作区页面：只读状态面板与防剧透文件树（`workspace/[cardId].tsx`）

采用独立全屏推入页面，给状态卡片与 Markdown 代码编辑留足完整手机屏幕宽度：

1. **顶部双页签分段器：** `状态` | `文件`（若卡片未配置有效 `State/schema.json` 则默认进入 `文件` 页签）。
2. **`状态` 页签（全链路严格只读）：**
   * 按 `schema.groups` 渲染明亮分组卡片：`gauge` 渲染带上下界与单轮限幅提示的进度条，`number` 渲染数值卡，`text` 渲染文本状态行，`tags` 渲染标签胶囊流；
   * 严格联动 `directorDebugMode`：普通模式下仅请求并展示公开字段；顶栏切换开启「导演调试视角」时自动携带 `?debug=1` 重拉全量状态，隐藏字段以琥珀色虚线框与 `隐藏指标` 徽标清晰区分。
3. **`文件` 页签（防剧透隔离 + 双模预览编辑）：**
   * 面包屑路径导航 + 目录/文件列表：普通模式下后端与前端双重隐藏 `BackAgentWorkSpace/` 与 `State/`，仅允许浏览编辑 `MainAgentWorkSpace/`；开启「导演调试视角」后展示完整工作区（其中共享 `Skills/` 与 `State/current.json` 明确标为 `只读` 锁标，隐藏编辑按钮）；
   * 点击任意 `.md` / `.yaml` / `.json` 文件进入阅读器，顶部切换 **「渲染预览」** 与 **「源码编辑」**；编辑修改后返回时触发未保存改动拦截确认，点击右上角「保存」调用 `PUT /api/v1/cards/{id}/files/{path}` 并提示已生成 Git 快照。

### 4.5 角色卡构建师移动端工作台（`architect.tsx`）

针对手机竖屏重新编排布局，**零删减保留 Web 端角色卡构建师全部四阶段能力**：

1. **启动面板（无活跃草稿或新建时）：**
   * 三张简洁明亮的功能卡片：
     * **导入酒馆角色卡**：调用 `expo-document-picker` 选择手机本地下载的 `.png`（V2/V3）、`.json` 或 `.charx` 文件（最大 `30MB`，Relay 模式下自动走二进制分块流并展示实时百分比进度条）；
     * **从零灵感建卡**：输入初始设定构想直接开启阶段 1；
     * **改造已有角色卡**：选择现有角色卡载入虚拟草稿（`Memories/*` 默认加锁保护）；
   * 若后端已存在未落盘脏草稿（返回 `409 dirty_draft_exists`），弹出清晰选项：「恢复继续现有草稿」或「放弃旧草稿并覆盖新建」。
2. **工作台紧凑顶栏与阶段步进条：**
   * 顶栏：返回按钮 + 构建师当前选用模型快切胶囊 + 右上角菜单（手工上传/替换候选头像预览、放弃并清空当前草稿）。
   * 四阶段步进器（`StageStepper`）：直观展示 `1.蓝图 -> 2.核心与状态 -> 3.世界书 -> 4.审核落盘`，支持点击回退阶段。
3. **竖屏双主视图切换器（`构建对话` | `草稿审核 (N)`）：**
   * **`构建对话` 视图：** 复用流式 `MarkdownBlock` 与 `ThinkingBlock`；当构建师在流式响应中调用 `upsert_draft_file`、`patch_draft_file`、`classify_worldbook_entries` 或 `update_greetings` 时，消息流内渲染精致的可点击动作胶囊（如 `已撰写 MainAgentWorkSpace/SOUL.md`），**点击胶囊立即自动切至 `草稿审核` 视图并定位打开该文件**。
   * **`草稿审核` 视图：**
     * 展示按目录分组的虚拟草稿清单，每项带清晰状态色标：`AI 补充（待审）`（琥珀色）、`已转写`（蓝色）、`已编辑`（紫色）、`已确认`（绿色）、`已锁定`（锁图标，点击支持二次确认解锁）；
     * **阶段 3 专属「世界书双端解封开关列表」**：一键勾选切换各世界书词条开局是否放入 `MainAgentWorkSpace/Worldbook/` 解封，实时展示字数、`constant` 常驻标记与摘要预览；
     * **阶段 4 专属「开场白与状态追踪确认卡」**：切换候选开场白、对比清洗剥离旧 HTML 状态栏前后的文本、手工微调开场白或设为无开场白，以及开关该卡 `state_enabled`；
     * **移动端全屏单列行内 Diff 审阅器（`UnifiedDiffViewer`）**：点开任一草稿文件后，顶部支持切换 **「预览 / 编辑 / 红绿 Diff」**——针对手机窄屏采用**单列行内 Unified Diff（红底 `-` 删除行与绿底 `+` 新增行上下紧凑对照，支持代码长行横滑）**，右上角提供一键「标记为已确认」按钮（用户手工保存编辑后自动置为 `manual + approved`，后端下一轮自动向构建师注入 `<user_manual_edits>` 防覆盖提示）。
4. **底部固定阶段行动栏：**
   * 阶段 1~3 显示「确认并进入下一阶段」；阶段 4 高亮提醒剩余未确认的 `AI 补充` 文件数，主按钮显示「正式创建角色卡 / 应用改造更新」（完整处理二次改造时的 `409` 乐观锁冲突文件列表弹窗与「保留已聊出的当前状态数值 / 重置为初始默认值」选项；落盘成功后提供「立即前往与该角色对话」与「留在此处继续微调」按钮）。

### 4.6 三大辅助中心视图（媒体库 / 任务与心跳 / 能力中心）

1. **媒体库（`media.tsx`）：**
   * 顶部角色卡筛选胶囊条 + 来源/状态过滤（全部 / AI 生图 / 用户上传）；
   * 双列等宽圆角网格缩略图（`FlashList numColumns={2}`），触底自动分页拉取 `listMediaPage`，点击打开全屏 `ImageLightbox` 查看生图 Prompt 元信息并支持一键保存至手机系统相册。
2. **任务与心跳总览（`scheduler.tsx`）：**
   * 上半区展示各角色卡心跳与做梦运行态卡片（下一次主动消息触发倒计时、勿扰状态、未读熔断水位），提供「立即触发心跳」快捷按钮；
   * 下半区展示持久化 `scheduled_jobs` 任务流水（支持按 `heartbeat / dream / memory_extract / compact` 与 `pending / running / failed / done` 筛选），失败任务展示 `last_error` 诊断并提供单条「立即重试」与顶部「批量重试全部失败任务」按钮。
3. **能力中心（`capabilities.tsx`）：**
   * 顶部 `Skills 技能库` | `MCP 服务` 双页签：
     * **`Skills` 页签：** 切换查看全局共享技能与单卡专属技能（展示 `SKILL.md` L1 名称、描述、兼容性要求及 `skills-ref` 校验告警），支持一键「刷新技能目录」，**并提供移动端适配的「导入技能包」功能**：支持通过系统文件选择器选取 `.zip` 技能压缩包（移动端在内存中使用轻量 `fflate` 解压提取各文件与相对路径）或多选技能文件，拼装 `relative_paths` 调用 `uploadMultipart('/api/v1/skills/import')` 导入至全局或指定角色卡！
     * **`MCP` 页签：** 卡片式列出全部已配置 MCP Server 的连接状态点（`connected / connecting / degraded / failed / stopped`）、传输类型（`stdio` / `streamable_http`）、暴露对象（`main / back / media_worker`）、错误详情与已发现工具 Schema 抽屉；完整支持新增、编辑、删除 MCP Server、单节点重连与全局「重载全部 MCP」。

### 4.7 全局设置与单卡设置的继承覆写体系

1. **全局设置（`settings.tsx`，顶部横滑 4 个胶囊页签）：**
   * **`供应商与模型`**：增删改 4 类协议（`openai-completions` / `openai-responses` / `anthropic-messages` / `google-genai`）供应商配置（Base URL、API Key 加密录入、自定义请求头、`compat_json` 可视化开关与高级 JSON 编辑）；支持 **「从上游拉取可用模型列表」** 批量搜索勾选导入、**「预检 JSON 结构化输出能力（`probe-json`）」**，以及妥善展示删除被引用模型/供应商时的 `409` 槽位冲突清单弹窗。
   * **`默认模型槽位`**：统一配置全局 7 个分工槽位（`main`、`back`、`memory`、`compact`、`heartbeat`、`state`、`architect`）的默认模型、温度滑块（`0.0 ~ 2.0`）与思考强度档位（`off` ~ `max`）。
   * **`运行策略`**：使用原生时间滚轮选择器设置全局每日默认做梦时间（自动双向转换 5 段 Cron）与默认上下文压缩比例滑块。
   * **`外观、连接与通知`**：浅色 / 深色 / 跟随系统主题卡片切换；主机连接档案列表（直连 / Relay 切换、扫码添加、查看/控制服务端 Relay 运行状态与配对二维码）；以及 **「后台常驻连接与角色主动消息通知」** 开关及系统通知权限引导。
2. **单卡设置（`card-settings/[cardId].tsx`，顶部横滑 5 个胶囊页签）：**
   * 顶栏附带快捷按钮 **「进入构建师改造此卡」**；
   * **`模型覆写`**：6 个单卡槽位均采用可复用 `ModelSlotSelector` 组件——首项固定为 `跟随全局默认（当前：xxx）`，已单独覆写的槽位显示蓝色 `已覆写` 轻标签与一键「恢复跟随全局」按钮；
   * **`状态追踪`**：单卡 `StateAgent` 启用开关及当前绑定的状态字段概览；
   * **`导演触发`**：固定轮次 / 随机区间模式切换、触发关键词胶囊输入、安全正则标签录入与 `retain_director_notes` 缓存保活开关；
   * **`主动心跳`**：心跳总开关、随机空闲分钟区间、勿扰起止时间选择器、连续未读熔断上限与允许附带生图开关；
   * **`做梦与压缩`**：单卡做梦开关、单卡独立做梦时间覆写（留空继承全局）、单卡压缩比例与绝对 Token 上限覆写，以及 **「立即做梦」** 和 **「立即压缩上下文」** 两个即时运维按钮。

---

## 5. 后台策略与角色主动消息（Heartbeat）通知设计

为兼顾日常电池续航与角色扮演“角色主动发消息找你”的陪伴感，实现双档可控后台策略：

1. **默认档：零后台耗电 + 唤醒秒级离线同步（默认开启）**
   * 当 App 切入系统后台满 `15` 秒且当前无正在上传的文件任务时，`TransportManager` 主动优雅断开 WebSocket 连接，不占用任何后台 CPU 与唤醒锁。
   * 用户再次点开 App 的瞬间，立即触发建连与 `3.4` 节增量 `sync` 补拉，离线期间角色发来的主动消息与未读红点在 `300ms` 内完整刷出。
2. **增强档：可选后台常驻保活与即时系统通知（用户在设置中手动开启）**
   * 用户在「全局设置 -> 外观、连接与通知」开启 **「后台常驻接收主动消息通知」** 开关时，前端自动检查并请求 Android 13+ `POST_NOTIFICATIONS` 权限。
   * 开启后，当 App 退至后台时由 `ForegroundKeepAlive` 拉起合规的 Android `dataSync` / `remoteMessaging` 前台服务（常驻一条极简静默低优先级状态栏通知：`Traveler 正在后台保持加密连接`，附带「断开后台保活」快捷操作按钮），并将后台心跳间隔放宽至 `45` 秒以降低射频功耗，同时主动清空 `presence`（发送 `{"type": "presence", "card_id": ""}`）告知后端当前用户未在屏幕前盯看任何卡片，允许后端 `Heartbeat` 调度器正常触发主动问候。
   * **精准通知触发规则（`ProactiveNotifier`）：**
     * 后台连接收到 `kind === 'sync'` 且 `event_type === 'turn_completed'` 事件时，检查事件载荷（或增量拉取最新一条轮次）：若 `origin === 'proactive'`，立即提取对应角色卡名称、角色头像（本地缓存路径）与纯文本消息摘要（自动剥离代码块与内部标记，裁剪至 80 字以内），弹出高优通知渠道消息；
     * 用户点击系统通知时，通过深度链接 `traveler://(drawer)?cardId=<card_id>` 直接唤醒 App 切换至该角色聊天页并自动标记已读。

---

## 6. 分阶段开发与实机验收里程碑

建议在 `Traveler-relay` 与后端 `R1 ~ R3` 传输隧道就绪后，按以下 6 个里程碑有序推进移动端落地：

1. **A1 — 工程底座、双主题令牌与双模式统一传输层**
   * 初始化 `Traveler-android/` Expo + TypeScript 工程，配置 `Unistyles` 明亮/深色语义令牌、沉浸式 `SystemBarsManager`、`MMKV` 与 `SecureStore`。
   * 完整实现 `DirectTransportClient`、`RelayTransportClient`（含纯 TS `Noise_NK` 握手、`ProtectedRecord` 编解码、二次 `auth` 门禁、HTTP-over-WS 单帧与 `"TR"` 二进制分块隧道）、`pairing.ts` 配对 URI 解析器及连接向导/扫码配对页。
   * **阶段验收：** 在同一台安卓设备上，分别通过「局域网 IP 直连」和「经 `Traveler-relay` 端到端加密中转」成功鉴权拉取角色卡列表，且可在两个连接档案间一键无感切换。
2. **A2 — 抽屉导航、流式双 Agent 对话与多媒体缓存链路**
   * 实现左侧滑出导航抽屉、角色卡列表、未读徽标联动与 `AuthImage` 本地文件缓存加载器。
   * 实现 `ChatScreen`：`FlashList` 历史分页与智能贴底、`phase` 呼吸提示、可折叠 `ThinkingBlock`、32ms 节流块级 Memo `MarkdownBlock`、`ToolCallCard`（含 `media_pending -> media_ready` 原地平滑替换与手势缩放 `ImageLightbox`）、跟手软键盘 `Composer`（相册/拍照分块上传、推进剧情开关、模型快切、流式中断）及 `TurnActionSheet`（双模式重生成与二次确认 Git 回退）。
3. **A3 — `StateAgent` 结构化状态展示与防剧透工作区文件编辑器**
   * 实现主对话顶部 `StateBar`（变动微光闪烁、角标与原因浮层）及消息底部状态变动微标。
   * 实现全屏 `workspace/[cardId]` 页面（严格只读的分组「状态」面板、防剧透隔离的「文件」浏览与 Markdown 预览/编辑保存，以及与顶栏「导演调试视角」的即时 `?debug=1` 联动刷新）。
4. **A4 — 角色卡构建师移动端工作台**
   * 实现 `architect.tsx`：本地 `.png / .json / .charx` 选择与分块进度上传、从零建卡、二次改造入口、四阶段步进条、`构建对话 / 草稿审核` 双视图胶囊联动、世界书双端解封批量勾选列表、开场白净化对比选择器及手机端单列行内红绿 `UnifiedDiffViewer` 与最终原子落盘。
5. **A5 — 继承式设置体系与三大辅助中心视图**
   * 完成全局设置 4 页签（含上游拉取模型批量导入与 `probe-json` 预检）与单卡设置 5 页签（完整复用 `ModelSlotSelector` 继承+覆写体验及立即做梦/立即压缩动作）。
   * 完成媒体库双列网格、任务与心跳运维重试面板、以及 Skills（支持 `.zip` 解包导入）& MCP 能力中心。
6. **A6 — 离线重连补拉、后台主动消息通知与 Android 实机全链路验收**
   * 验证 Wi-Fi/5G 切换、飞行模式恢复、锁屏唤醒及 Relay/后端重启场景下的 `Subscribe-Before-Read` `/api/v1/sync` 补拉与纪元变更保护。
   * 验证可选前台服务开关开启后的后台低功耗保活、角色 `Heartbeat` 主动消息系统通知弹窗及点击深链直达，完成 Release APK 打包与实机流畅度验收。
