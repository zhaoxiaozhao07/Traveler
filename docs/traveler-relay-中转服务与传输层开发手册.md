# Traveler — Relay 中转服务与后端传输层开发手册 (v1.0)

> **给 AI 编程助手的执行指引（必读）：**
>
> 1. **先读现有源码与本地参考仓再编码：** 动工前必须阅读当前仓库已落地的传输层代码（`Traveler-backend/app/transport/relay_adapter.py`、`ws_manager.py`、`rest_api.py`、`app/config.py`、`app/main.py`）以及本地参考仓库源码（`Traveler-backend/references/paseo-relay/` 与 `Traveler-backend/references/paseo/packages/relay/`），严禁脱离现有接口契约凭空捏造协议字段。
> 2. **100% 协议互换兼容红线：** `Traveler-relay/` 采用 Go 单二进制自研实现，其外部 `/ws` 路由查询参数、v2 控制/数据双通道生命周期、帧体积上限、关闭状态码以及 `e2ee_hello` 公钥规范校验逻辑，必须与官方 `getpaseo/paseo-relay` 保持 100% 线缆级兼容，确保后端与移动端无需修改一行代码即可在自建 `Traveler-relay` 与官方镜像 `ghcr.io/getpaseo/paseo-relay` 之间无缝切换。
> 3. **业务零侵入与单通道全协议复用：** `Traveler-relay` 是纯粹的零知识 WebSocket 盲转发服务，不提供反向 HTTP 代理路由。所有在 Relay 模式下发起的 REST API 请求（含 JSON 读写、受保护媒体图片拉取、角色卡 PNG/CharX 与 Skills 批量上传），统一在端到端加密（E2EE）解密后的 `ClientChannel` 内通过 **HTTP-over-WS 二进制分块隧道** 经 ASGI 内存传输直调现有 FastAPI 应用，严禁重写一套平行 RPC 业务逻辑。

---

## 1. 全局拓扑与分层传输架构

### 1.1 Monorepo 目录扩展结构

```text
Traveler/
├── docs/
│   ├── 多工作区多agent-rp-智能体后端工程规格书.md
│   ├── traveler-web-前端开发手册.md
│   ├── traveler-状态引擎与角色卡构建师全栈开发计划书.md
│   ├── traveler-relay-中转服务与传输层开发手册.md      # 本文档
│   └── traveler-android-移动端开发手册.md             # 移动端配套手册
├── Traveler-backend/                                   # Python 3.12 + FastAPI 守护进程（补全 Relay 接入层与 ASGI 隧道）
├── Traveler-web/                                       # React 19 Web 前端（补充 Relay 热配置与移动端扫码配对卡片）
├── Traveler-relay/                                     # [新增] Go 1.23+ 零信任单二进制 WebSocket 中转服务端
└── Traveler-android/                                   # [新增] Expo / React Native (TypeScript) 安卓移动端
```

### 1.2 双模式通信拓扑（直连模式 vs 中转模式）

```mermaid
flowchart LR
    subgraph Client["Traveler-android 移动端"]
        UI["业务视图与状态层\n(Zustand + TanStack Query)"]
        TC["统一传输客户端\n(TransportClient)"]
        UI --> TC
    end

    subgraph RelayNode["公网中转节点 (零知识盲转)"]
        TR["Traveler-relay (Go)\n兼容 paseo-relay v2 /ws"]
    end

    subgraph Backend["Traveler-backend 守护进程 (内网 / 本地主机)"]
        FAST["FastAPI 路由层\n(/api/v1/* & /ws)"]
        RA["RelayAdapter\n(Control WS + Data WS 池)"]
        E2EE["Noise_NK 安全准入层\n(EncryptedRelayChannel)"]
        CSH["ChannelSessionHandler\n(统一通道会话分发器)"]
        WSM["WSManager\n(transient / sync 广播)"]
        ASGI["ASGITunnelExecutor\n(进程内 httpx.ASGITransport)"]

        RA --> E2EE --> CSH
        CSH --> WSM
        CSH --> ASGI --> FAST
        FAST --> CSH
    end

    TC -- "模式 A：直连模式 (Direct)\nHTTP /api/v1/* + WS /ws" --> FAST
    TC -- "模式 B：中转模式 (Relay)\nWSS /ws?role=client&v=2\n(Noise_NK 密文帧)" --> TR
    RA -- "出站长连接\nWSS /ws?role=server&v=2" --> TR
```

### 1.3 四层传输解耦边界（借鉴 `getpaseo/paseo` 服务端管线）

| 层级 | 后端对应模块 | 核心职责 | 安全与性能边界 |
| :--- | :--- | :--- | :--- |
| **L1 物理中转层** | `Traveler-relay/` & `app/transport/relay_client.py` | 维护 Daemon 控制通道（Control WS）心跳与重连；收到客户端 `connected` 通知后按需拉起独立数据通道（Data WS） | Relay 节点不持有任何密钥、不落盘任何业务载荷，仅做路由键配对与背压控制 |
| **L2 安全准入与加密层** | `app/transport/noise_nk.py` & `secure_channel.py` | 在原始 Data WS 上执行 15 秒限时 `Noise_NK_25519_ChaChaPoly_SHA256` 握手与 `ProtectedRecord` 认证分块编解码 | 64-bit 单调递增计数器防重放、6 字节认证头防截断/拼接攻击；校验失败立即销毁会话密钥并断连 |
| **L3 通道认证与复用层** | `app/transport/ws_manager.py` (`ChannelSessionHandler`) | 校验通道级 `RP_AUTH_TOKEN`；多路复用分发 `ping`、`presence`、`http_request` 以及分块流帧 | 未通过 `auth` 门禁前拒绝一切业务与隧道帧，防止静态公钥外泄导致未授权访问 |
| **L4 业务执行与同步层** | `app/transport/asgi_tunnel.py` & `rest_api.py` | 将隧道 HTTP 请求零网络开销注入 FastAPI ASGI 应用，实时流与持久化同步事件原样复用 `WSManager` | 现有 45+ 个 REST 接口、VFS 路径监狱、单卡互斥锁与状态防剧透过滤规则 100% 原样生效 |

---

## 2. `Traveler-relay/` Go 单二进制服务端详细规格

### 2.1 技术栈与源码目录规划

* **编译与运行环境：** Go `1.23+`，启用 `CGO_ENABLED=0` 静态编译，产出零外部运行时依赖的单文件可执行程序（支持 Linux `amd64/arm64`、Windows `amd64`、macOS）。
* **核心依赖选型：**
  * WebSocket 引擎：`github.com/coder/websocket`（原生支持 `context.Context` 超时取消、精确到字节的 `SetReadLimit`、并发写安全控制与零额外反射开销）。
  * 标准库：`net/http`、`crypto/rand`、`math/big`、`encoding/base64`、`encoding/json`、`sync/atomic`、`log/slog`。

```text
Traveler-relay/
├── go.mod
├── go.sum
├── Dockerfile                          # 多阶段构建：golang:1.23-alpine -> scratch / distroless
├── docker-compose.yml                  # 生产一键部署模板（含反向代理 TLS 说明与健康检查）
├── Makefile                            # 跨平台静态编译、单测与镜像构建脚本
├── cmd/
│   └── traveler-relay/
│       └── main.go                     # CLI/环境变量解析、HTTP Server 装配与 SIGTERM 优雅排空
└── internal/
    ├── config/
    │   └── config.go                   # PASEO_RELAY_* 与 TRAVELER_RELAY_* 兼容配置加载器
    ├── protocol/
    │   ├── query.go                    # /ws 查询参数解析、256B 路由键校验与 conn_<16hex> 生成
    │   ├── control.go                  # v2 控制帧结构体定义 (sync / connected / disconnected / ping / pong)
    │   ├── handshake.go                # e2ee_hello / hello 帧无状态 X25519 规范公钥校验器
    │   └── limits.go                   # 帧尺寸常量 (32MiB-14B 数据上限、64KiB 控制上限) 与关闭码常量
    ├── hub/
    │   ├── manager.go                  # 全局 serverId -> SessionOwner 并发注册表与空闲回收
    │   ├── session.go                  # 单 serverId 会话状态机（Control WS 看门狗、待配对缓冲、Data WS 桥接）
    │   ├── pump.go                     # 双向零解析帧转发循环、有界写队列与慢消费者超时脱落
    │   └── budget.go                   # 节点级连接数上限与入站内存字节账本 (Capacity Ledger)
    └── server/
        ├── http.go                     # /ws、/health、/ready、/metrics 路由挂载与预升级超时保护
        └── metrics.go                  # 无第三方重依赖的 Prometheus Text Exposition 0.0.4 指标输出器
```

### 2.2 运行时配置契约（兼容 `PASEO_RELAY_*`）

配置加载器优先读取 `TRAVELER_RELAY_*`，未设置时自动回退读取同名 `PASEO_RELAY_*`，默认值与官方保持对齐：

| 环境变量（兼容 `PASEO_RELAY_*`） | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PASEO_RELAY_HOST` | `0.0.0.0` | HTTP / WebSocket 监听网卡地址 |
| `PASEO_RELAY_PORT` | `4000` | 监听端口 |
| `PASEO_RELAY_DRAIN` | `false` | 置为 `true` 时 `/ready` 返回 `503` 并拒绝新建会话，供滚动重启优雅排空 |
| `PASEO_RELAY_MAX_CONNECTIONS` | `10000` | 单节点允许同时打开的最大 WebSocket 连接总数 |
| `PASEO_RELAY_HTTP_IDLE_TIMEOUT_MS` | `15000` | WebSocket Upgrade 完成前的 HTTP 握手读超时（升级后豁免空闲断开） |
| `PASEO_RELAY_INGRESS_BUDGET_BYTES` | `536870912` | 节点级在途转发缓冲总预算（默认 `512 MiB`） |
| `PASEO_RELAY_DELIVERY_TIMEOUT_MS` | `30000` | 单帧写入对端 Socket 的最大阻塞等待阈值，超时按慢消费者断开 |
| `PASEO_RELAY_CONTROL_QUEUE_BYTES` | `1048576` | 单条 Daemon 控制通道待发通知队列上限（默认 `1 MiB`） |
| `PASEO_RELAY_DATA_ATTACH_TIMEOUT_MS` | `15000` | 客户端接入后等待 Daemon 打开对应 Data WS 的最大超时（默认 `15s`） |
| `TRAVELER_RELAY_AUTH_SECRET` | `""`（空） | **可选私有扩展**：若非空，要求 Daemon 与 Client 连接 `/ws` 时额外匹配 `x-relay-secret` 头或 `relaySecret` 参数（为空时 100% 保持官方开放协议） |

### 2.3 HTTP 与 WebSocket 端点精确规范

#### 1. `GET /ws` 升级参数校验（严格对齐 `PaseoRelay.Connection`）

在执行 WebSocket `Accept` 升级**之前**校验 URL Query 参数，任何不合法参数直接返回 HTTP `400 Bad Request`（禁止先升级再关闭，防止恶意长键消耗会话内存）：

* `role`（必填）：仅允许 `"server"` 或 `"client"`，其余返回 `400 Missing or invalid role parameter`。
* `serverId`（必填）：UTF-8 字节长度必须在 `[1, 256]` 区间内；缺失返回 `400 Missing serverId parameter`，超过 256 字节返回 `400 serverId is too long`。
* `v`（选填）：去除首尾空白后允许 `""`、`"1"`、`"2"`（空或缺省按 `"1"` 处理，本项目后端与移动端固定传 `v=2`）；其余返回 `400 Invalid v parameter (expected 1 or 2)`。
* `connectionId`（`v=2` 时生效）：
  * 字节长度上限 `256` 字节，超限返回 `400 connectionId is too long`；
  * 当 `role=server` 且 `connectionId` 为空字符串或未传：识别为 **Daemon 控制通道（Control WS）**；
  * 当 `role=server` 且 `connectionId` 非空：识别为 **Daemon 数据通道（Data WS）**；
  * 当 `role=client`：若未传或为空，服务端使用 `crypto/rand` 生成 8 字节随机数，编码为 `"conn_" + 16位小写十六进制`（如 `conn_4f9a2c1e8b70d351`）。

#### 2. 运维探针端点

* `GET /health`：固定返回 `200 OK`，JSON `{"status": "ok"}`。
* `GET /ready`：当处于非排空态、当前连接数 `< MAX_CONNECTIONS` 且内存预算未耗尽时返回 `200 OK` `{"status": "ready"}`；否则返回 `503 Service Unavailable` `{"status": "unready"}`。
* `GET /metrics`：返回 `Content-Type: text/plain; version=0.0.4; charset=utf-8`，输出指标包括：`paseo_relay_ready`、`paseo_relay_active_websockets`、`paseo_relay_active_sessions`、`paseo_relay_forwarded_frames_total`、`paseo_relay_forwarded_bytes_total`、`paseo_relay_handshake_rejections_total`、`paseo_relay_slow_consumer_closes_total`。

### 2.4 v2 双通道状态机、帧上限与看门狗机制

```mermaid
sequenceDiagram
    participant D as Traveler-backend (Daemon)
    participant R as Traveler-relay (Go)
    participant C as Traveler-android (Client)

    D->>R: 1. WS /ws?serverId=S&role=server&v=2 (Control WS)
    R-->>D: {"type":"sync","connectionIds":[]}

    C->>R: 2. WS /ws?serverId=S&role=client&v=2
    Note over R: 分配 connectionId = "conn_a1b2..."
    R-->>D: {"type":"connected","connectionId":"conn_a1b2..."}

    C->>R: 3. 发送 e2ee_hello 文本帧
    Note over R: HandshakeValidator 校验 X25519 公钥合法<br/>因 Data WS 尚未就绪，暂存至 PendingBuffer

    D->>R: 4. WS /ws?serverId=S&role=server&v=2&connectionId=conn_a1b2... (Data WS)
    Note over R: 配对成功，按序冲刷 PendingBuffer 至 Daemon Data WS
    R->>D: 投递已缓冲的 e2ee_hello

    D->>R: 5. 回复 e2ee_ready 文本帧
    R->>C: 透传 e2ee_ready

    D<<->>C: 6. 双向零解析透传 Noise_NK 认证密文二进制帧 (上限 32MiB - 14B)

    C->>R: 7. 客户端主动断开 / 网络中断
    R-->>D: Control WS 推送 {"type":"disconnected","connectionId":"conn_a1b2..."}
    R-->>D: 关闭对应 Daemon Data WS (1001 Client disconnected)
```

**核心状态机边界约束：**

1. **帧尺寸硬上限：**
   * **Control WS 入站上限：** `65,536` 字节（`64 KiB`），仅接受 UTF-8 JSON 文本帧 `{"type": "ping"}`，立即回复 `{"type": "pong", "ts": <unix_ms>}`；收到非法控制指令或超长帧分别以 `1003` / `1009` 关闭。
   * **Data WS 双向帧上限：** `33,554,418` 字节（`32 * 1024 * 1024 - 14` 字节），调用 `conn.SetReadLimit(33554418)`，超限自动以 `1009 Message too big` 关闭。
   * **空闲保活：** 升级后的 WebSocket 严禁设置固定空闲读超时（对齐 `idle_timeout: :infinity`），底层通过每 `20s` 发送标准 WebSocket `Ping` 控制帧检测半开死连接（`30s` 无 `Pong` 视为断连清理）。
2. **控制通道顶替与看门狗（Watchdog）：**
   * 同一 `serverId` 接入新的 Control WS 时，立即以 `1008 Replaced by new connection` 关闭旧 Control WS，并向新 Control WS 发送当前仍存活等待或已连接的 `{"type": "sync", "connectionIds": [...]}`。
   * 当 Client Data WS 接入时：
     * 若当前该 `serverId` **无在线 Control WS**：允许 Client 最多等待 `data_attach_timeout`（`15s`，兼容 Daemon 瞬时闪断重连）；超时仍无 Daemon 认领则以 `1012 Server disconnected` 关闭客户端。
     * 若 Control WS 在线：下发 `connected` 事件后启动计时——满 **`10s`** 仍未收到对应 `connectionId` 的 Daemon Data WS 时，向 Control WS 重发一次全量 `sync` 催促；满 **`15s`** 仍未 attach 时，以 `1013 Delivery unavailable` 关闭该 Client，同时判定 Control WS 僵死，以 `1011 Control unresponsive` 强制关闭 Control WS 触发后端完整重连。
     * 在等待 Data WS attach 期间，单个 Client 最多允许暂存 **`16` 帧且累计不超过 `256 KiB`** 的预握手数据；超出缓冲上限直接以 `1013 Relay ingress capacity` 关闭该 Client，防止未配对连接恶意塞爆内存。

### 2.5 无状态握手公钥规范校验（`internal/protocol/handshake.go`）

严格复刻 `references/paseo-relay/lib/paseo_relay/handshake_validation.ex`：

* **触发范围：** 仅检查**由 Client 发往 Daemon** 的帧。尝试在不修改原字节切片的前提下快速判断首非空字节是否为 `'{'`；若可解析为 JSON 对象且 `"type"` 字段等于 `"hello"` 或 `"e2ee_hello"`，则执行公钥校验；**非 JSON 或其他 `type` 的帧直接跳过校验原样盲转**。
* **5 步严格校验规则（任一步失败即以 `1008 Invalid handshake key` 关闭 Client 且不转发）：**
  1. `"key"` 字段存在且为非空字符串 `encoded`；
  2. 使用标准带 `=` 填充的 `base64.StdEncoding.DecodeString(encoded)` 解码成功，且字节长度恰好等于 `32`；
  3. **规范编码反查：** `base64.StdEncoding.EncodeToString(rawKey) == encoded`（拒绝非零尾位、缺失填充或 URL-safe 变体）；
  4. **有限域规范坐标检查：** 将 32 字节按 **256-bit 小端无符号整数** 解析，必须严格小于素数 $p = 2^{255} - 19$；
  5. **低阶点黑名单拦截：** 32 字节不得命中以下 7 个 X25519 低阶/非规范公钥（十六进制精确值）：
     * `0000000000000000000000000000000000000000000000000000000000000000`
     * `0100000000000000000000000000000000000000000000000000000000000000`
     * `e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800`
     * `5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157`
     * `ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f`
     * `edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f`
     * `eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f`

### 2.6 标准 WebSocket 关闭码矩阵

| 关闭码 | 关闭原因字符串示例 | 触发场景 | 客户端 / Daemon 处理策略 |
| :--- | :--- | :--- | :--- |
| `1000` | `Normal closure` | 用户主动断开或切换连接模式 | 正常清理，不自动重连 |
| `1001` | `Client disconnected` | 客户端关闭连接，Relay 联动关闭对应 Daemon Data WS | Daemon 回收该会话协程与 ASGI 隧道上下文 |
| `1008` | `Invalid handshake key` / `Replaced by new connection` / `Unauthorized` | 公钥非法、控制通道被新实例顶替、或业务 Token 校验失败 | 停止盲目快重连；若为鉴权失败则提示用户重新配对或修正 Token |
| `1009` | `Message too big` | 单帧超过 `32 MiB - 14B`（数据）或 `64 KiB`（控制） | 拒绝发送超大单帧，媒体/文件必须走 `256 KiB` 分块流 |
| `1011` | `Control unresponsive` / `Internal error` | Daemon 15s 内未响应 Data WS 拉起或 E2EE 记录校验崩溃 | Daemon 销毁旧控制通道并按指数退避重建 |
| `1012` | `Server disconnected` | Daemon 离线、重启或会话归属迁移 | 客户端进入指数退避重连，恢复后执行增量 `sync` 补拉 |
| `1013` | `Slow consumer` / `Relay memory pressure` / `Delivery unavailable` | 对端写阻塞超 `30s` 或节点入站缓冲预算耗尽 | 可重试瞬态压力，客户端延迟退避后重连 |

---

## 3. `Traveler-backend/` 传输层扩展与 E2EE 隧道规格

### 3.1 后端新增与修改文件清单

在保持现有业务引擎零改动的前提下，仅在 `Traveler-backend/app/` 下扩展以下模块：

```text
Traveler-backend/app/
├── config.py                           # [扩展] 补充 relay_require_protected_mode 等配置项
├── main.py                             # [微调] 将 FastAPI app 引用与身份存储注入 RelayAdapter / ASGITunnel
└── transport/
    ├── relay_adapter.py                # [补全] 由预留空壳升级为完整 Control WS + Data WS 生命周期管理器
    ├── relay_identity.py               # [新增] 持久化 X25519 静态密钥对与 server_id 生成/Fernet 加密存储/轮换
    ├── noise_nk.py                     # [新增] 基于 cryptography 标准原语的 Noise_NK_25519_ChaChaPoly_SHA256 与 ProtectedRecord 实现
    ├── asgi_tunnel.py                  # [新增] HTTP-over-WS 单帧与二进制分块流 ASGI 内存桥接执行器
    ├── ws_manager.py                   # [扩展] ChannelSessionHandler 增加 auth 门禁与 http_request / 二进制分块分发
    └── rest_api.py                     # [扩展] 新增 /api/v1/relay/{status,config,rotate-identity,pairing-offer} 路由
```

> **依赖零膨胀优势：** `Traveler-backend/pyproject.toml` 已锁定 `cryptography>=43.0.0`、`httpx>=0.27.2` 与 `uvicorn[standard]>=0.32.0`（内含 `websockets`）。`cryptography` 原生提供基于 OpenSSL 的 `X25519PrivateKey`、`ChaCha20Poly1305`、`SHA256` 与 `HKDF`，可直接实现 100% 符合规范的 `Noise_NK_25519_ChaChaPoly_SHA256`，仅需在 `pyproject.toml` 显式声明直接依赖 `"websockets>=13.0"`（以及可选兼容 legacy 模式的 `"pynacl>=1.5.0"`）。

### 3.2 持久化静态身份与动态热配置（`relay_identity.py`）

1. **身份持久化文件（`MainWorkSpace/data/relay_identity.json`）：**
   * 首次启动时若不存在，自动生成：
     * `server_id`：若环境变量 `RP_RELAY_SERVER_ID` 非空则采用环境变量值，否则自动生成 `"srv_" + 24位随机小写十六进制`（如 `srv_9d81f03a7c2b4e19a650c812`）。
     * X25519 静态密钥对（32 字节私钥 `sk` + 32 字节公钥 `pk`）：私钥经 `settings.get_fernet()` 加密为 `secret_key_enc`，公钥保存为标准带填充 Base64 `public_key_b64`。
2. **环境变量与数据库热配置合并策略：**
   * 启动时先读取 `.env` 中的 `RP_RELAY_*` 作为初始基线，再读取 SQLite `app_settings` 表中的 `"relay_runtime_config"` JSON 覆写项（用户在 Web 端或移动端修改 Relay 开关与地址后持久化于此，重启服务不丢失，且无需手改 `.env`）。

### 3.3 `Noise_NK_25519_ChaChaPoly_SHA256` 字节级加密规范（`noise_nk.py`）

严格对齐 `references/paseo/packages/relay/src/noise/`、`secure-channel.ts` 与 `protected-records.ts`：

1. **协议初始化常量：**
   * 协议名（ASCII 32 字节，直接作为初始 `ck` 与 `h`）：`b"Noise_NK_25519_ChaChaPoly_SHA256"`
   * Prologue：`b"paseo-relay-e2ee/1"`（依次执行 `MixHash(prologue)` 与预消息 `MixHash(daemon_static_pubkey_32b)`）
   * 握手超时：`15.0` 秒（超时未完成握手直接关闭 Data WS）。
2. **两步握手报文交换（外层走 WebSocket UTF-8 Text Frame）：**
   * **Client -> Daemon (`e2ee_hello`)：**
     ```json
     {
       "type": "e2ee_hello",
       "key": "<32字节独立临时X25519公钥的标准Base64，供Relay过检>",
       "capabilities": { "binaryCiphertext": true },
       "protected": {
         "v": 1,
         "message": "<Base64(Noise Message 1: e(32B) || EncryptAndHash([0x01, 0x01])(2B+16B tag) = 共50字节)>"
       }
     }
     ```
     * 注：客户端在收到 `e2ee_ready` 前每 `1000ms` 重发一次完全相同的 `helloText`。Daemon 必须缓存首次成功握手的原始 `helloText` 与 `readyText`：若通道打开后再次收到字节完全一致的 `helloText`，幂等重发 `readyText`；若内容不一致，立即以 `1008 E2EE re-handshake transcript mismatch` 断开。
     * 若 `require_protected_mode == True`（默认开启）且客户端未携带 `protected` 字段，Daemon 以 `1008 protected endpoint security required` 拒绝；若携带了 `protected` 但解密校验失败，**绝不降级至 `legacy`**，直接关闭连接。
   * **Daemon -> Client (`e2ee_ready`)：**
     * Daemon 读取并校验客户端 2 字节协商参数 `[0x01, flags]`（`bit 0` 为 `binaryCiphertext`），生成自身临时密钥 `e`，构造 Noise Message 2（`<- e, ee`，载荷同样为 `[0x01, selected_flags]`，共 50 字节）：
     ```json
     {
       "type": "e2ee_ready",
       "protected": {
         "v": 1,
         "message": "<Base64(Noise Message 2)>"
       }
     }
     ```
   * **密钥派生（`Split`）：**
     * `temp_k1, temp_k2 = HKDF_SHA256(ck, b"", num_outputs=2)`：
     * `temp_k1` 为 **Client -> Daemon** 单向密钥（Client `send` / Daemon `receive`）；
     * `temp_k2` 为 **Daemon -> Client** 单向密钥（Daemon `send` / Client `receive`）；
     * Nonce 编码：`4` 字节全零前缀 `\x00\x00\x00\x00` + `8` 字节 **64-bit 小端无符号递增计数器 `n`**（共 12 字节）。发送前同步预留并自增 `n`；接收端仅在 ChaCha20-Poly1305 Tag 验证通过后自增 `n`。
3. **传输期认证分块记录格式（`ProtectedRecord`，走 WebSocket Binary Frame）：**
   * 单块最大业务明文长度：`MAX_CHUNK_DATA_BYTES = 65535 - 16(Poly1305 Tag) - 6(Header) = 65513` 字节。
   * 每个应用层消息（UTF-8 文本帧或原生二进制帧）切分为 `chunks = max(1, ceil(len(frame) / 65513))` 个顺序加密块，拼装进**同一个 WebSocket Binary Frame** 发送：
     ```text
     每块明文 (Chunk Plaintext) = kind(1B) || flags(1B) || totalLength(u32 BE, 4B) || chunkData(<=65513B)
       - kind : 0x00 = UTF-8 文本帧, 0x01 = 二进制帧
       - flags: bit0 (0x01) = FIRST, bit1 (0x02) = FINAL (单块消息时 flags = 0x03)
     线缆记录 (Wire Record)     = 连续拼接 [ ciphertextLength(u16 BE, 2B) || ChaCha20Poly1305(ad=b"", chunkPlaintext) ]
     ```
   * **防内存耗尽强校验：** 解密首块（`FIRST`）拿到 `totalLength` 后，**分配目标缓冲区前**必须先验算 `totalLength + max(1, ceil(totalLength / 65513)) * 24 == len(wire_record)`；若不相等，立即判定为伪造长度头并断开（Daemon 关 `1011`，客户端关 `4003`），擦除内存密钥。

### 3.4 通道内二次 Token 认证门禁（纵深防御）

由于配对二维码或 `serverId` + 公钥主要承担端到端机密性与防中间人职责，当后端配置了非空 `RP_AUTH_TOKEN` 时，Relay 解密通道建立后必须完成一次轻量业务鉴权：

1. E2EE 握手就绪后，通道初始处于 `authenticated = (settings.auth_token == "")` 状态。
2. 客户端立即在加密通道内发送首条 JSON 文本帧：
   ```json
   { "type": "auth", "token": "<用户配置的 RP_AUTH_TOKEN，免密时传空串>" }
   ```
3. `ChannelSessionHandler` 使用 `hmac.compare_digest` 常量时间比对：
   * **校验通过：** 置 `authenticated = True`，将该通道正式注册进 `WSManager`（开始接收实时广播），并回复：
     ```json
     { "kind": "control", "event_type": "auth_ok", "server_version": "0.1.0", "ts": 1765940000 }
     ```
   * **校验失败：** 回复 `{"kind": "control", "event_type": "auth_error", "detail": "鉴权令牌无效或缺失"}` 后立即以 `1008 Unauthorized` 关闭通道。
   * **未认证超时：** Data WS 完成 E2EE 握手后 `10s` 内未完成 `auth`，自动以 `1008 Auth timeout` 关闭；未认证期间收到的任何其他消息一律丢弃并断开。

### 3.5 HTTP-over-WS 单通道复用与二进制分块隧道协议（`asgi_tunnel.py`）

为使移动端在 Relay 模式下 100% 无损调用全部 45+ 个后端 REST API（含 20MB 媒体上传/下载与 30MB PNG/CharX 角色卡导入），在已通过鉴权的 `ClientChannel` 上定义如下多路复用协议：

#### 1. 模式一：紧凑单帧 HTTP 请求/响应（适用于常规 JSON 接口，请求/响应体 `<= 256 KiB`）

* **客户端发送（JSON Text Frame）：**
  ```json
  {
    "type": "http_request",
    "req_id": "req_0193df8a2c01",
    "method": "POST",
    "path": "/api/v1/cards/Card_Lyra/turns?debug=0",
    "headers": {
      "content-type": "application/json",
      "accept": "application/json"
    },
    "body_encoding": "utf8",
    "body": "{\"content\":\"晚上好\",\"force_director\":false}"
  }
  ```
  * `body_encoding` 支持 `"none"`（无请求体，如 `GET`/`DELETE`）、`"utf8"`（JSON/文本）、`"base64"`（极小二进制块）。
* **服务端响应（JSON Text Frame）：**
  * 若 FastAPI 返回的响应体 `<= 256 KiB` 且为文本/JSON，直接以单帧返回：
  ```json
  {
    "kind": "http_response",
    "req_id": "req_0193df8a2c01",
    "status": 200,
    "headers": {
      "content-type": "application/json"
    },
    "body_encoding": "utf8",
    "body": "{\"id\":\"0193...\",\"turn_index\":15,...}"
  }
  ```

#### 2. 模式二：零膨胀原生二进制流式分块（适用于 `GET /media/{id}` 图片拉取、`POST /media/upload`、`POST /architect/session/start`、`POST /skills/import`）

当请求体 `> 256 KiB`（如 `multipart/form-data` 上传角色卡或图片）或响应体为二进制流 / `> 256 KiB` 时，采用 **“JSON 元数据头帧 + 原生 Binary 分块帧”** 传输（在 `Noise_NK` 下走 `KIND_BINARY = 0x01`，**零 Base64 体积膨胀**）：

* **分块二进制帧线缆格式（Tunnel Binary Chunk）：**
  ```text
  Offset  Size    Field        Description
  0       2B      Magic        固定 ASCII 字节 0x54 0x52 ("TR")
  2       1B      StreamKind   0x01 = 客户端上传请求体分块 (REQ_CHUNK)
                               0x02 = 服务端下发响应体分块 (RES_CHUNK)
  3       1B      Flags        bit 0 (0x01) = EOF (最后一帧，数据长度可为 0)
                               bit 1 (0x02) = ABORT (流异常中止)
  4       1B      ReqIdLen     req_id 的 ASCII 字节长度 L (1 <= L <= 64)
  5       LB      ReqId        与头帧一致的 req_id ASCII 字符串
  5+L     NB      ChunkData    原始二进制载荷（推荐单块 N = 262,144 即 256 KiB）
  ```
* **大文件上传流程（Client -> Backend）：**
  1. 客户端先发送 JSON 文本帧：`{"type": "http_request_start", "req_id": "req_up01", "method": "POST", "path": "/api/v1/architect/session/start", "headers": {"content-type": "multipart/form-data; boundary=----TravelerBoundary..."}, "total_bytes": 8421500}`；
  2. 客户端按 `256 KiB` 切片连续发送 `StreamKind = 0x01` 的二进制帧，末帧置 `Flags = 0x01 (EOF)`；
  3. 后端通过有界 `asyncio.Queue(maxsize=16)` 将分块组装为异步字节流 `AsyncIterator[bytes]` 喂给 `httpx.ASGITransport`，边收边解析，峰值内存恒定 `< 4 MiB`（硬限制单请求累计入站上限 `35 MiB`，与构建师 `MAX_ST_UPLOAD_BYTES = 30MB` 对齐）。
* **多媒体/大响应下载流程（Backend -> Client）：**
  1. 后端在 ASGI 响应返回二进制 `image/*`、`application/octet-stream` 或体积 `> 256 KiB` 时，先发送 JSON 文本帧：`{"kind": "http_response_start", "req_id": "req_img01", "status": 200, "headers": {"content-type": "image/png", "content-length": "1482910"}}`；
  2. 随后迭代 `response.aiter_bytes(chunk_size=262144)` 连续发送 `StreamKind = 0x02` 的二进制帧，末帧置 `Flags = 0x01 (EOF)`。
* **在途请求中断（Abort）：**
  * 客户端取消请求（如用户划走图片或取消上传）时发送 `{"type": "http_abort", "req_id": "req_..."}`，后端立即 `task.cancel()` 对应 ASGI 子任务并停止后续分块下发。

#### 3. ASGI 隧道安全与并发护栏

1. **路径白名单隔离：** 隧道请求 `path` 仅允许访问 `/api/v1/*` 与 `/health`（自动拒绝 `..`、非 `/` 开头路径、或嵌套访问 `/ws` 导致死循环）。
2. **自动凭据继承：** 若后端启用了 `RP_AUTH_TOKEN` 且当前通道已通过 `3.4` 节 `auth` 校验，`ASGITunnelExecutor` 自动在转发给 ASGI 的请求头中补齐 `Authorization: Bearer <expected_token>`。
3. **单连接并发度限制：** 每条 `ClientChannel` 限制最多同时执行 `16` 个并发在途 HTTP 隧道请求（超出部分排队或快速返回 `429 Too Many Concurrent Tunnel Requests`），且所有请求在独立 `asyncio.Task` 中运行，**绝不阻塞**主通道对 `text_delta` 流式吐字的并发写出与 `ping/pong` 心跳响应。

### 3.6 新增后端 Relay 管理与配对 REST API（前缀 `/api/v1/relay`）

所有接口均受现有 `_verify_auth` 鉴权保护：

| 方法与路径 | 请求 / 响应契约 | 功能说明 |
| :--- | :--- | :--- |
| `GET /api/v1/relay/status` | 返回 `{ enabled, status, endpoint, use_tls, server_id, public_key_b64, require_protected_mode, has_auth_secret, active_relay_clients, last_error }` | 查询当前 Relay 控制通道实时连接状态（`disabled` / `connecting` / `connected` / `reconnecting` / `error`）、是否配置了节点接入密钥及当前在线设备数 |
| `PATCH /api/v1/relay/config` | 请求 `{ enabled?: bool, endpoint?: string, use_tls?: bool, server_id?: string, require_protected_mode?: bool, auth_secret?: string \| null }` | 动态修改 Relay 配置并持久化至 `app_settings`（其中 `auth_secret` 自动经 Fernet 加密存储，传空串表示清除），立即异步热启停或重连 `RelayAdapter` |
| `POST /api/v1/relay/rotate-identity` | 请求 `{ rotate_server_id?: bool, rotate_keypair?: bool }` | 轮换静态 X25519 密钥对与 `server_id`，主动踢下线旧 Relay 会话（用于配对二维码不慎泄露后的安全吊销） |
| `GET /api/v1/relay/pairing-offer` | 查询参数 `?mode=relay\|direct&include_token=0\|1&include_relay_secret=0\|1&direct_url=...` | 生成供移动端扫码或粘贴的一键配对 URI 及结构化参数 |

#### 标准一键配对 URI 规范（`traveler://pair`）

支持移动端系统相机/应用内扫码或一键复制粘贴解析：

* **Relay 中转配对链接示例（含可选私有节点接入密钥 `rsec` 与业务令牌 `token`）：**
  ```text
  traveler://pair?v=1&mode=relay&name=MyDesktop&relay=wss%3A%2F%2Frelay.example.com&sid=srv_9d81f03a7c2b4e19a650c812&pk=base64Encoded32ByteX25519PubKey%3D&sec=protected&rsec=optionalRelaySecret&token=optionalAuthToken
  ```
* **Direct 局域网/公网直连配对链接示例：**
  ```text
  traveler://pair?v=1&mode=direct&name=HomeLAN&url=http%3A%2F%2F192.168.1.100%3A8000&token=optionalAuthToken
  ```
* **安全默认原则：** `include_token` 默认为 `0`（由用户在生成二维码界面显式勾选控制）；若后端连接的是开启了 `TRAVELER_RELAY_AUTH_SECRET` 的私有中转节点，`include_relay_secret` 默认为 `1`（生成 `rsec` 参数供移动端通过 `/ws` 升级准入校验，前端预览自动掩码脱敏）。当未包含 `token` 且后端启用了 `RP_AUTH_TOKEN` 时，移动端扫码导入连接档案后自动弹出极简「请输入访问令牌」输入框完成最后一步认证。

---

## 4. `Traveler-web/` 远程中转与扫码配对增量补丁规格

无需新增顶级页面，直接在 `Traveler-web/src/components/settings/GlobalSettingsModal.tsx` 的第 4 个页签 **「外观与连接（`appearance`）」** 中新增 **「远程中转与移动设备配对」** 卡片：

1. **Relay 中转运行配置区：**
   * 状态徽标展示当前控制通道状态（`未启用` / `中转已就绪 · N 台设备在线` / `重连中` / `连接异常` + `last_error` 诊断提示）。
   * 表单项：启用开关（Switch）、Relay 服务地址输入框（如 `wss://relay.example.com` 或 `ws://127.0.0.1:4000`，自动识别 `ws://` / `wss://` 映射 `use_tls`）、只读展示 `Server ID` 与 `X25519 公钥指纹`、以及带二次确认弹窗的「重置配对密钥」按钮。
2. **移动设备一键配对区（双 Tab 切换：`Relay 中转配对` / `局域网直连配对`）：**
   * 引入轻量纯前端二维码 SVG 生成库（如 `qrcode`），在本地前端将 `/api/v1/relay/pairing-offer` 返回的 `traveler://pair?...` 渲染为清晰高对比度 SVG 二维码。
   * 提供「在配对码中附带当前访问令牌（仅在安全私密环境下勾选）」复选框与「复制配对链接」按钮，对齐参考仓 `getpaseo/paseo` 中 `PairDeviceSection` 的极简操作体验。

---

## 5. 分阶段开发与验收里程碑

1. **R1 — `Traveler-relay/` Go 单二进制服务端与协议合规测试**
   * 完成 Go 工程初始化、`/ws` 查询参数严格校验、v2 控制/数据双通道配对状态机、10s/15s 看门狗、有界写队列与慢消费者 `1013` 脱落。
   * 完成 `HandshakeValidator`（含全部 7 个 X25519 低阶点拦截单测）、`/health` + `/ready` + `/metrics` 探针与多阶段 `Dockerfile`，确保 Go 单测 `go test -race ./...` 100% 通过。
2. **R2 — `Traveler-backend/` `Noise_NK` 安全通道与 `RelayAdapter` 落地**
   * 实现 `relay_identity.py` 与 `noise_nk.py`（`Noise_NK_25519_ChaChaPoly_SHA256` 握手 + `ProtectedRecord` 6 字节认证分块编解码 + 长度预校验防爆内存）。
   * 编写跨语言标准测试向量单测，验证 Python `noise_nk.py` 与参考仓 `paseo` TypeScript `Noise_NK` 输出逐字节一致。
   * 补全 `RelayAdapter`（Control WS 自动指数退避重连、并发拉起 Data WS、接入 `ChannelSessionHandler` 与二次 `auth` 令牌门禁）。
3. **R3 — HTTP-over-WS 二进制分块 ASGI 隧道与配对管理接口**
   * 实现 `asgi_tunnel.py`（单帧 JSON 快捷通路 + `"TR"` 魔数二进制 `256 KiB` 流式分块上传/下载 + `http_abort` 取消 + `httpx.ASGITransport` 进程内调用）。
   * 编写端到端测试：客户端仅通过 `Traveler-relay` WebSocket 即可完整跑通角色卡列表查询、流式对话吐字、20MB 媒体原图上传与拉取、`.charx` 角色卡导入构建师及离线 `/api/v1/sync` 增量补拉。
   * 实现 `/api/v1/relay/*` 4 个管理与配对接口，并在 `Traveler-web` `GlobalSettingsModal` 完成 Relay 热配置与二维码配对面板。
4. **R4 — 官方 `paseo-relay` 互操作性与弱网压力验收**
   * 将后端与客户端的 Relay 地址切换至官方 `ghcr.io/getpaseo/paseo-relay` 容器实例，验证无需修改任何代码即可 100% 正常握手、聊天与传图。
   * 验证 Relay 进程重启、后端守护进程重启、弱网丢包与错误 Token 场景下的自动恢复及清晰错误反馈。
