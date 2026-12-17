# `earendil-works/pi-ai` 源码深度调研与 Python 后端 `app/llm/` 设计规格笔记

> 调研对象：`references/pi/packages/ai`（`@earendil-works/pi-ai` v1.10.0）
> 对齐规格：`多工作区多agent-rp-智能体后端工程规格书.md` 第 3.2、4、5 节
> 目标模块：`app/llm/`（Python 3.12+ / `asyncio` / Pydantic v2）

---

## 1. 整体目录结构与核心抽象接口

### 1.1 `pi-ai` 包目录结构与分层职责

`references/pi/packages/ai` 采用**无副作用核心层 + 懒加载协议驱动层 + 供应商工厂层**的三层解耦结构（`src/index.ts` 声明核心导出不含目录与全局注册副作用，`src/compat.ts` 仅保留旧版全局入口兼容）：

```text
references/pi/packages/ai/src/
├── types.ts                        # 全量领域类型：Api/Model/Context/TranscriptContext/Message/ContentBlock/Tool/Usage/StreamEvent
├── models.ts                       # Provider 接口、Models 注册表、createProvider()、calculateCost()、thinking level 裁剪
├── index.ts                        # 纯核心入口（无全局副作用）
├── compat.ts                       # 旧版全局注册与便捷 stream()/complete() 兼容层
├── api/                            # 底层协议驱动实现（与具体供应商彻底解耦）
│   ├── lazy.ts                     # lazyStream() 与 lazyApi()：同步返回流对象，异步拉起并统一收口启动异常
│   ├── simple-options.ts           # buildBaseOptions()、clampMaxTokensToContext()、thinking budget 计算
│   ├── transform-messages.ts       # 跨模型/跨供应商通用消息清洗管线（核心！）
│   ├── openai-completions.ts       # OpenAI Chat Completions 驱动 + compat 自动探测矩阵
│   ├── openai-completions-reasoning.ts  # reasoning_content/reasoning_details/reasoning_opaque 编解码
│   ├── openai-prompt-cache.ts      # prompt_cache_key 64 字符截断工具
│   ├── openai-responses.ts         # OpenAI Responses 驱动入口
│   ├── openai-responses-shared.ts  # Responses 消息/工具转换与流式状态机（复用于 OpenAI/Azure/Codex）
│   ├── anthropic-messages.ts       # Anthropic Messages 驱动（cache_control / adaptive & budget thinking / SSE / threads）
│   ├── google-generative-ai.ts     # Google Gemini GenAI 驱动入口
│   └── google-shared.ts            # Gemini/Vertex 共用转换、thoughtSignature 校验、thinkingLevel/Budget 映射
├── providers/                      # 供应商工厂与静态模型目录（仅绑定 baseUrl、auth、models 与 api 驱动映射）
│   ├── compat-schema.ts            # 各协议 compat 配置 Schema（单一事实源）
│   ├── model-schema.ts             # ThinkingLevel / CacheRetention / ModelCost / ModelInputLimits Schema
│   ├── openai.ts / deepseek.ts / anthropic.ts / google.ts / openrouter.ts ...
└── utils/                          # 零耦合底层工具
    ├── event-stream.ts             # 双栈 FIFO 队列 EventStream 与 AssistantMessageEventStream（含单调时钟耗时统计）
    ├── sse.ts                      # 线性时间复杂度的 UTF-8 SSE 解码器 SseDecoder
    ├── streaming-json.ts           # 线性时间复杂度流式 JSON 解析器 StreamingJsonParser 与 ToolCallArgumentsStream
    ├── json-parse.ts               # repairJson()、parseJsonWithRepair()、parseToolCallArguments()
    ├── transcript.ts               # normalizeContext()、SystemMessage 折叠与动态工具差量解析
    ├── sanitize-unicode.ts         # sanitizeSurrogates()：清除孤立 UTF-16 代理项
    ├── hash.ts                     # shortHash()：确定性双 32 位哈希转 base36（用于缩短过长 ID）
    ├── provider-retry.ts           # retryProviderRequest()：支持 AbortSignal 中断的 408/409/429/5xx 指数退避重试
    └── overflow.ts                 # 跨供应商上下文溢出错误正则与静默溢出检测
```

**最核心的架构解耦模式（`src/models.ts` + `src/providers/*.ts`）：**
- **协议驱动（`ProviderStreams`）**只认 `api` 协议（如 `openai-completions`、`anthropic-messages`），不关心它由谁托管；
- **供应商（`Provider`）**只负责身份元信息（`id`、`name`、`baseUrl`、`headers`）、鉴权（`auth`）、模型列表（`models`）以及将模型路由到对应的一个或多个 `ProviderStreams`（例如 `deepseekProvider()` 单一绑定 `openAICompletionsApi()`，而 `openrouterProvider()` 按 `model.api` 同时路由到 `anthropicMessagesApi()` 与 `openAICompletionsApi()`）；
- **运行时容器（`Models`）**持有所有 `Provider`，对外提供统一 `stream()` / `complete()` / `streamSimple()` / `completeSimple()`，并在派发前完成 `normalizeContext()` 与 `applyAuth()`（合并 provider 默认头、model 静态头、请求覆盖头，支持 `null` 显式抹除默认头）。

---

### 1.2 核心抽象接口逐项拆解

#### (1) `Provider` 与 `ProviderStreams`（`src/types.ts` L337-L350、`src/models.ts` L158-L273）

- `ProviderStreams` 是每个底层协议驱动模块导出的统一契约：
  - `stream(model, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream`（底层完整参数流）
  - `streamSimple(model, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream`（统一简化参数流，自动把 `reasoning: ThinkingLevel` 映射为各协议专属参数）
  - 可选：`fetchDeferred?` / `cancelDeferred?`（异步批处理/延迟响应句柄）。
- `Provider<TApi>` 在 `ProviderStreams` 之上封装 `id`、`name`、`baseUrl`、`headers`、`auth`、`getModels()`、`refreshModels?()`。
- **错误契约（`src/types.ts` L419-L423、`src/api/lazy.ts` L65-L93）**：调用 `Models.stream()` 后一旦返回 `AssistantMessageEventStream`，所有后续鉴权失败、网络失败、协议错误、Abort 中断都不应抛出未捕获的异步拒绝，而是统一收口为流内一条 `type: "error"` 事件（其 `error` 为带 `stopReason: "error" | "aborted"` 与 `errorMessage` 的 `AssistantMessage`）。

#### (2) `Model<TApi>`（`src/types.ts` L879-L936、`src/providers/model-schema.ts`）

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `id` / `name` | `string` | 上游模型标识与展示名 |
| `api` | `KnownApi \| string` | 协议驱动标识，如 `"openai-completions"`、`"openai-responses"`、`"anthropic-messages"`、`"google-generative-ai"` |
| `provider` | `ProviderId` | 所属供应商 ID |
| `baseUrl` | `string` | 请求基础 URL |
| `input` | `("text" \| "image")[]` | 输入模态列表（决定是否降级历史图片） |
| `reasoning` | `boolean` | 是否支持推理/思考模式 |
| `thinkingLevelMap` | `Partial<Record<ModelThinkingLevel, string \| null>>` | 统一档位 `off\|minimal\|low\|medium\|high\|xhigh\|max` 到上游原生值的映射，`null` 表示屏蔽该档位 |
| `promptCache` | `{ short?: number; long?: number }` | 短期/长期缓存生命周期（秒） |
| `contextWindow` / `maxTokens` | `number` | 上下文窗口上限与最大输出上限 |
| `cost` | `ModelCost` | 每百万 Token 单价：`input`、`output`、`cacheRead`、`cacheWrite`，可选分段阶梯 `tiers: [{ inputTokensAbove, ... }]` |
| `headers` | `Record<string, string>` | 模型级附加请求头 |
| `samplingParams` / `samplingParamsByThinkingLevel` | `Record<string, unknown>` | 自定义采样参数（合并到 OpenAI 兼容请求体尾部覆盖） |
| `compat` | 按 `TApi` 条件类型分发 | 协议专属兼容开关（如 `OpenAICompletionsCompat`、`AnthropicMessagesCompat` 等） |

#### (3) `Context` 与 `TranscriptContext`（`src/types.ts` L825-L842、`src/utils/transcript.ts` L30-L34）

- 调用方传入 `Context = { systemPrompt?: string; messages: Message[]; tools?: Tool[] }`。
- `normalizeContext(context)` 将 `systemPrompt` 与 `tools` 折叠为一条位于首位的 `SystemMessage`（`timestamp: 0`），并打上 TypeScript 私有符号品牌 `TranscriptContext`，防止未经规范化的原始 `Context` 进入底层协议驱动。
- 对不支持对话中途 `system` 消息的模型（`!compat.supportsMidConvoSystemMessages`），`resolveTranscript()` / `collapseSystemMessages()` 会重放所有 `SystemMessage`（合并 `content`、按名 patch `sections`、重算当前工具集 `getCurrentTools()`）归并回首位。

#### (4) `Message` 与 `ContentBlock`（`src/types.ts` L442-L691）

`Message` 为四角色可辨识联合类型：
1. **`SystemMessage`**（`role: "system"`）：`content: string | TextContent[]`、可选 `sections`、`toolsAdded`、`toolsRemoved`、`timestamp`。
2. **`UserMessage`**（`role: "user"`）：`content: string | (TextContent | ImageContent)[]`、`timestamp`。
3. **`AssistantMessage`**（`role: "assistant"`）：
   - `content: (TextContent | ThinkingContent | ToolCall)[]`
   - 溯源三元组（跨供应商切换判定的核心依据）：`api`、`provider`、`model`（另有 `responseModel?`、`responseId?`）
   - 思考档位记录：`providerThinkingLevel?`、`thinkingLevel?`
   - 计量与终止状态：`usage: Usage`、`stopReason: StopReason`、`rawStopReason?`、`errorMessage?`、`timestamp`、`durationMs?`。
4. **`ToolResultMessage`**（`role: "toolResult"`）：`toolCallId`、`toolName`、`content: (TextContent | ImageContent)[]`、`isError: boolean`、`timestamp`、`details?`、`durationMs?`。

四种 `ContentBlock` 及其跨轮次签名字段：
- **`TextContent`**：`{ type: "text", text: string, textSignature?: string }`。`textSignature` 在 OpenAI Responses 中存储 `TextSignatureV1` JSON（`{ v: 1, id, phase?: "commentary" | "final_answer" }`），在 Google GenAI 中存储附着于文本 part 的 `thoughtSignature`。
- **`ThinkingContent`**：`{ type: "thinking", thinking: string, thinkingSignature?: string, redacted?: boolean }`。`thinkingSignature` 是供应商不透明/序列化回放载体：
  - OpenAI Completions：推理字段名（`"reasoning_content"` 等）、OpenRouter `reasoning_details` JSON 数组、或 Copilot `{ field?, reasoning_opaque }` JSON；
  - OpenAI Responses：完整 `ResponseReasoningItem` JSON（含 `encrypted_content`）；
  - Anthropic Messages：签名字符串（普通 thinking）或密文 `data`（当 `redacted: true` 时对应 `redacted_thinking`）；
  - Google GenAI：base64 编码的 `thoughtSignature`。
- **`ImageContent`**：`{ type: "image", data: string, mimeType: string }`（纯 base64 数据，不含 `data:...;base64,` 前缀）。
- **`ToolCall`**：`{ type: "toolCall", id: string, name: string, arguments: JsonObject, thoughtSignature?: string, namespace?: string, argumentsError?: string }`。其中 `argumentsError` 在流式结束 JSON 严格解析失败时填充，`arguments` 置 `{}` 供校验层反馈模型重试。

#### (5) `Tool`、`Usage`、`StopReason` 与 `AssistantMessageEvent`（`src/types.ts` L485-L521, L808-L876）

- **`Tool`**：`{ name, description, parameters: JsonSchemaObject, constrainedSampling?: false | { type: "json_schema", strict: "prefer" | "require" } | { type: "grammar", variants } }`。
- **`Usage`**：
  ```ts
  {
    input: number;          // 不含缓存命中的纯非缓存输入 Token
    output: number;         // 包含 reasoning/thinking 在内的总输出 Token
    cacheRead: number;      // Prompt Cache 命中读取 Token
    cacheWrite: number;     // Prompt Cache 写入创建 Token
    cacheWrite1h?: number;  // 仅 Anthropic：1h TTL 写入子集（按 2x input 计费）
    reasoning?: number;     // output 的子集，推理 Token 数
    imageOutput?: number;   // output 的子集，生图输出 Token 数
    totalTokens: number;
    cost: { input, output, cacheRead, cacheWrite, total, totalFromProvider? };
  }
  ```
- **`StopReason`**：`"pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred"`。
- **`AssistantMessageEvent`**（12 种事件，构成严格生命周期状态机）：
  - 流起止：`start`、`done(reason, message)`、`error(reason, error)`
  - 文本块：`text_start`、`text_delta(contentIndex, delta)`、`text_end(contentIndex, content)`
  - 思考块：`thinking_start`、`thinking_delta(contentIndex, delta)`、`thinking_end(contentIndex, content)`
  - 工具调用块：`toolcall_start`、`toolcall_delta(contentIndex, delta)`、`toolcall_end(contentIndex, toolCall)`。

---

## 2. 四种底层 API 驱动的真实协议细节

### 2.1 `openai-completions`（`src/api/openai-completions.ts`、`src/api/openai-completions-reasoning.ts`）

#### 请求构造
- **基础体**：`{ model: model.id, messages, stream: true }`。
- **指令角色**：仅当 `model.reasoning && compat.supportsDeveloperRole` 时发 `role: "developer"`，其余均发 `role: "system"`（`L1153`）。
- **Assistant 消息格式陷阱（`L1245-L1272`）**：标准情况下 `assistant.content` **必须发纯字符串**而非 `[{ type: "text", text }]` 数组（源码注释指出部分兼容引擎如 DeepSeek V3.2 via NVIDIA NIM 会字面模仿内容块数组导致递归嵌套）；仅当 `requiresThinkingAsText` 触发拼接思考文本时才用数组。无文本且仅有 `tool_calls` 时，默认 `content: null`，若 `requiresAssistantAfterToolResult || requiresNonNullAssistantContent` 则发 `content: ""`（`L1217`）。
- **Tool Result 与多模态图片（`L1322-L1390`）**：
  - 连续多条 `toolResult` 逐条转为 `role: "tool"` 消息（`content` 为纯文本，空文本兜底 `"(see attached image)"` 或 `"(no tool output)"`），`compat.requiresToolResultName` 为真时附带 `name`。
  - 若 `toolResult` 包含图片且模型支持视觉，将所有图片聚合到这批 `tool` 消息之后，作为一条**额外的 `role: "user"` 消息**发送（若 `compat.requiresAssistantAfterToolResult` 为真，还先插一条 `{ role: "assistant", content: "I have processed the tool results." }` 桥接）。
- **Token 上限、存储与流式计量**：
  - `maxTokensField === "max_tokens"` 发 `max_tokens`，否则发 `max_completion_tokens`；
  - `compat.supportsStore` 为真时发 `store: false`；
  - `compat.supportsUsageInStreaming !== false` 时发 `stream_options: { include_usage: true }`。
- **Prompt Cache 与 Session Affinity**：
  - `prompt_cache_key`：在 `cacheRetention !== "none"` 且满足 `promptCacheKeyMode` 策略时，取 `options.sessionId` 经 `clampOpenAIPromptCacheKey()` 截断至最多 64 字符（`src/api/openai-prompt-cache.ts`）；
  - `prompt_cache_retention`：当 `cacheRetention === "long" && compat.supportsLongCacheRetention` 时置 `"24h"`；
  - 当 `compat.cacheControlFormat === "anthropic"`（自动探测条件：`provider === "openrouter" && model.id.startsWith("anthropic/")`）且 `cacheRetention !== "none"` 时，在以下 3 处注入 `{ type: "ephemeral", ...(ttl: "1h") }`：`system/developer` 首条指令消息、最后一个 tool 定义、以及倒数第一条含文本块的 `user/assistant/tool` 对话消息（`L1007-L1109`）。
- **Thinking / Reasoning 请求参数（`L803-L903`）**：支持 10 种 `thinkingFormat`（详见第 3 节）及独立顶层 `thinkingTokenBudgetField`（vLLM `thinking_token_budget` / Qwen & SGLang `thinking_budget` / llama.cpp `thinking_budget_tokens`），且预算会经 `clampThinkingBudgetToAnswerRoom(budget, ceiling)` 预留至少 `MIN_ANSWER_TOKENS = 1024` 给正文回答。
- **自定义采样参数（`L922-L925`）**：在所有命名字段构造完成后最后 `Object.assign(params, samplingParams)`，确保用户自定义采样键（如 `top_p`、`min_p`、`repetition_penalty`）可覆写默认字段。

#### 流式解析与思考回放
- **解析顺序强制先 reasoning 后 content（`L502-L568`）**：应对 LiteLLM 等代理把思考与正文合并在同一 delta chunk 的场景，保证 `thinking` 块一定排在 `text` 块前。
- **多字段去重（`L510-L536`）**：按优先级数组 `OPENAI_COMPLETIONS_REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"]` 查找**第一个非空字符串字段**并立即 `break`，防止 chutes.ai 等同时返回 `reasoning_content` 与 `reasoning` 导致双份思考文本。
- **三种思考签名编码（`src/api/openai-completions-reasoning.ts`）**：
  1. `field`：直接存字段名字符串（如 `"reasoning_content"`），回放时把思考文本放回对应字段（DeepSeek/Kimi/Qwen 通用）；
  2. `details`：存 OpenRouter `reasoning_details` JSON 数组（支持 `reasoning.text` / `reasoning.summary` / `reasoning.encrypted` 增量合并），回放时作为 `assistantMsg.reasoning_details`；
  3. `opaque`：存 Copilot `{ field?, reasoning_opaque }` JSON，回放时附加 `assistantMsg.reasoning_opaque`。
  - 流式过程中 `reasoning_details` 与 `reasoning_opaque` 仅暂存内存变量，块结束（或异常退出）时一次性编码写入 `block.thinkingSignature`，绝不随 delta 反复序列化。
- **Tool Call 流式聚合（`L405-L460, L570-L599`）**：用 `toolCallBlocksByIndex` 与 `toolCallBlocksById` 双 Map 追踪并发工具调用，参数增量交给 `ToolCallArgumentsStream` 解析；流结束后统一对所有未关闭 block 调用 `finishBlock()`。
- **`finish_reason` 校验（`L613-L624`）**：若 `compat.supportsFinishReason === true` 但流结束未收到任何 `finish_reason`，判定为断流报错 `"Stream ended without finish_reason"`；若为 `false`，按是否含 `toolCall` 推断 `"toolUse"` 或 `"stop"`。

#### Usage 提取（`L472-L484, L1457-L1504`）
- 同时监听 `chunk.usage` 与回退 `choice.usage`（Moonshot 兼容）。
- 缓存读取三路回退：`prompt_tokens_details?.cached_tokens ?? prompt_cache_hit_tokens ?? cached_tokens ?? 0`（分别覆盖 OpenAI/OpenRouter、DeepSeek、Kimi）。
- 缓存写入：`prompt_tokens_details?.cache_write_tokens || 0`（OpenRouter 上游兼容）。
- 非缓存输入：`input = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens)`（遵循 OpenAI 规范：`prompt_tokens` 包含缓存部分，须扣减避免重复计费）。
- 输出与推理：`output = completion_tokens || 0`（已含 `reasoning_tokens`）；`reasoning = completion_tokens_details?.reasoning_tokens || reasoning_tokens || 0`；`totalTokens = input + output + cacheRead + cacheWrite`。

---

### 2.2 `openai-responses`（`src/api/openai-responses.ts`、`src/api/openai-responses-shared.ts`）

#### 请求构造
- **核心结构**：`{ model, input: ResponseInputItem[], stream: true, store: false }`。
- **`max_output_tokens` 下限保护（`L33, L370-L372`）**：OpenAI Responses 拒绝 `< 16` 的 `max_output_tokens`，强制 `Math.max(options.maxTokens, 16)`；ChatGPT OAuth 签名令牌（非 `sk-` 开头）下省略 `max_output_tokens`、`temperature`、`prompt_cache_retention`、`prompt_cache_options`。
- **扁平 `input` 项转换（`openai-responses-shared.ts` L315-L473）**：
  - `system`：`{ role: "developer" | "system", content: text }`；
  - `user`：`{ role: "user", content: [{ type: "input_text", text }, { type: "input_image", detail: "auto", image_url: "data:...;base64,..." }] }`；
  - `assistant` 按块拆成多个平级 item：
    - `thinking`：直接 `JSON.parse(block.thinkingSignature)` 回放原始 `ResponseReasoningItem`（包含 `encrypted_content`）；
    - `text`：转为 `{ type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }], status: "completed", id, phase }`。`id` 从 `TextSignatureV1` 解析，无则回退 `msg_pi_{msgIndex}`，长度超 64 字符则用 `msg_${shortHash(msgId)}` 缩短；
    - `toolCall`：拆 `toolCall.id.split("|")` 为 `[callId, itemId]`，转为 `{ type: "function_call", id: itemId, call_id: callId, name, arguments: JSON.stringify(args), status: "completed" }`。**关键细节**：必须携带 `status: "completed"` 否则重连全量重放会触发 GPT-6.2+ `prefix_mismatch`；跨模型或 `itemId` 不以 `fc_` 开头时置 `id: undefined` 以跳过 OpenAI 服务端与 `rs_xxx` 推理项的配对校验（`L401-L410`）。
  - `toolResult`：拆 `toolCallId.split("|")[0]` 为 `callId`，转为 `{ type: "function_call_output", call_id: callId, output }`。若含图片且模型支持视觉，`output` 直接是 `[{ type: "input_text" }, { type: "input_image" }]` 数组（原生支持多模态工具结果，无需像 Completions 那样外挂额外 `user` 消息）。
- **Thinking / Reasoning 与缓存控制（`openai-responses.ts` L356-L406）**：
  - 启用推理时发送 `reasoning: { effort, summary: options.reasoningSummary || "auto" }` 和 `include: ["reasoning.encrypted_content"]`（`store: false` 下无状态多轮回放推理所必需）；关闭推理时（非 Copilot 且 `thinkingLevelMap.off !== null`）发送 `reasoning: { effort: offValue ?? "none" }`。
  - 若启用 `compat.supportsMidConvoEffort`，顶层 `reasoning.effort` 固定为 `"medium"` 保活前缀缓存，实际每轮档位通过输入流中的 `{ type: "configuration_update", reasoning: { effort } }` 项动态注入。
  - 缓存：`prompt_cache_key`（截断 64 字符）；`supportsExplicitPromptCacheMode` 为 false 且 `cacheRetention === "long"` 发 `prompt_cache_retention: "24h"`；为 true 时 `"none"` 发 `prompt_cache_options: { mode: "explicit" }`、`"long"` 发 `prompt_cache_options: { ttl: "30m" }`。

#### 流式解析（`openai-responses-shared.ts` L545-L871）
- 以 `event.output_index` 为键维护 `outputSlots: Map<number, ResponsesOutputSlot>`，天然支持并发多输出项。
- **关键事件映射**：
  - `response.created`：记录 `output.responseId`。
  - `response.output_item.added`：按 `item.type`（`reasoning` / `message` / `function_call` / `custom_tool_call`）建槽并发出对应 `*_start`。注意 `function_call` 存入的统一 ID 为复合格式 **`${item.call_id}|${item.id}`**（`L604`）。
  - `response.reasoning_summary_text.delta` / `response.reasoning_text.delta` -> `thinking_delta`；`response.reasoning_summary_part.done` 补发 `"\n\n"` 作为 `thinking_delta`。
  - `response.output_text.delta` / `response.refusal.delta` -> `text_delta`。
  - `response.function_call_arguments.delta` -> `slot.input.arguments.append(delta)` + `toolcall_delta`；`response.function_call_arguments.done` -> `replace(event.arguments)` 补齐遗漏尾部。
  - `response.output_item.done`：
    - `reasoning`：将完整 `JSON.stringify(item)` 存入 `block.thinkingSignature`，发出 `thinking_end`；
    - `message`：用 `encodeTextSignatureV1(item.id, item.phase)` 存入 `block.textSignature`，发出 `text_end`；若 `phase === "final_answer"` 标记 `stopReason = "stop"`；
    - `function_call`：调用 `arguments.finish()`，移出 `unfinishedToolCalls`，发出 `toolcall_end`。
  - `response.completed` / `response.incomplete`：调用 `finalizeResponse()`；同时调用 `backfillReasoningSignatures()` 兼容 Azure OpenAI（仅在终态 `response.completed.response.output` 返回 `encrypted_content`）。
  - `error` / `response.failed`：抛出格式化错误。
- **完整性双护栏（`L858-L870`）**：流结束若 `!sawTerminalResponseEvent` 报错；若 `stopReason === "toolUse"` 但仍有未收到 `output_item.done` 的 `unfinishedToolCalls`，拒绝交付半截工具调用并报错。

#### Usage 提取（`openai-responses-shared.ts` L675-L698）
- `cachedTokens = usage.input_tokens_details?.cached_tokens || 0`
- `cacheWriteTokens = usage.input_tokens_details?.cache_write_tokens || 0`
- `input = Math.max(0, (usage.input_tokens || 0) - cachedTokens - cacheWriteTokens)`（同样扣减缓存避免重复）
- `output = usage.output_tokens || 0`
- `reasoning = usage.output_tokens_details?.reasoning_tokens || 0`
- `totalTokens = usage.total_tokens || 0`
- 支持 `service_tier` 倍率调价（`flex: 0.5x`、`priority/fast: 2x`）。

---

### 2.3 `anthropic-messages`（`src/api/anthropic-messages.ts`）

#### 请求构造
- **核心结构**：`{ model, messages, max_tokens, stream: true, system?, tools?, thinking?, output_config?, betas?, tool_choice?, metadata? }`。
- **Beta 头/字段自动组装（`L1282-L1324`）**：
  - 非自适应思考且开启 `interleavedThinking`（默认 true）-> `interleaved-thinking-2025-05-14`；
  - 有工具且 `!compat.supportsEagerToolInputStreaming` -> `fine-grained-tool-streaming-2025-05-14`（支持时改为工具对象上直接设 `eager_input_streaming: true`）；
  - 若用户在 `headers` 显式传入 `anthropic-beta` 则完全以用户为准（传 `null` 则清空）。
- **Thinking 双模式与 `temperature` 互斥（`L1431-L1489`）**：
  - 禁用（`thinkingEnabled === false && thinkingLevelMap?.off !== null`）：`params.thinking = { type: "disabled" }`；
  - 自适应思考（`compat.forceAdaptiveThinking === true`，如 Claude Opus 4.6/4.7）：`params.thinking = { type: "adaptive", display: "summarized" | "omitted" }` + `params.output_config = { effort: "low" | "medium" | "high" | "xhigh" | "max" }`；
  - 预算思考（旧 Claude 模型）：`params.thinking = { type: "enabled", budget_tokens: options.thinkingBudgetTokens || 1024, display }`（`streamSimple` 会通过 `adjustMaxTokensForThinking()` 自动扩张并限制 `max_tokens`，确保 `thinkingBudgetTokens <= maxTokens - 1024`）；
  - **`temperature` 互斥保护**：仅当 `!options.thinkingEnabled && !supportsMidConvoEffort && compat.supportsTemperature` 时才发送 `temperature`（Anthropic 拒绝 thinking 与 temperature 共存，且 Opus 4.7+ 拒绝非默认 temperature）。
- **消息与工具结果转换（`L1533-L1743`）**：
  - 仅文本的 `tool_result` 发字符串；含图片时转为 `[{ type: "text" }, { type: "image", source: { type: "base64", media_type, data } }]`，纯图自动补 `"(see attached image)"`；
  - 连续多条 `toolResult` **合并到同一条 `role: "user"` 消息**的 `content` 数组中；
  - **错误工具结果图片拆分（`splitErrorToolResultImages`）**：Anthropic 拒绝 `is_error: true` 的 `tool_result` 中出现图片块，因此将其中图片替换为文本占位符 `"(image attached after the tool results)"`，并把说明文字与图片追加到本条 `user` 消息的所有 `tool_result` 块之后；
  - **Thinking 回放与签名防护（`L1626-L1660`）**：
    - `block.redacted === true` -> `{ type: "redacted_thinking", data: block.thinkingSignature }`；
    - 存在非空 `thinkingSignature` -> `{ type: "thinking", thinking, signature: thinkingSignature }`；
    - 签名缺失/空白（如流式中断遗留或兼容代理不返回签名）：默认（`allowEmptySignature === false`）**降级为 `{ type: "text", text: block.thinking }`** 避免 400 签名校验失败；仅在 `allowEmptySignature === true` 时发送 `signature: ""`。
  - **工具 JSON Schema 清洗（`L1774-L1860`）**：非 strict 模式只保留 `type: "object"`, `properties`, `required`, `additionalProperties`, `$schema`, `$defs`, `definitions`，剔除顶层 `anyOf`/`oneOf`/`allOf`（Anthropic 会报 400）。

#### Anthropic `cache_control` 断点策略（核心亮点）
`pi-ai` 在 Anthropic 上精准放置 **3 个缓存断点**（Anthropic 协议硬上限为 4 个，留 1 个余量），实现最高性价比的 Prefix Cache 保活：
1. **TTL 策略（`L94-L108`）**：
   - `cacheRetention === "none"`：不放置任何 `cache_control`；
   - `cacheRetention === "short"`（默认）：`{ type: "ephemeral" }`（5 分钟）；
   - `cacheRetention === "long"` 且 `compat.supportsLongCacheRetention === true`：`{ type: "ephemeral", ttl: "1h" }`。
2. **断点 1 — System Prompt（`L1405-L1429`）**：将 `params.system` 构造为块数组，在系统提示词文本块上挂 `cache_control`。
3. **断点 2 — Tools 定义尾部（`L1441-L1453, L1857`）**：受 `compat.supportsCacheControlOnTools` 控制（默认 `true`，Fireworks 等不支持工具级缓存的设为 `false`），仅在 **`params.tools` 最后一个工具定义** 上挂 `cache_control`。
4. **断点 3 — 对话历史最新尾部（`L1715-L1740`）**：检查 `params.messages` 的**最后一条消息**，若其 `role` 为 `"user"` 或 `"system"`：
   - 若 `content` 为数组，在最后一个类型为 `text | image | tool_result | tool_addition | tool_removal` 的块上挂 `cache_control`；
   - 若 `content` 为字符串，自动转换为单元素 `[{ type: "text", text, cache_control }]`。
- **效果**：`system` + `tools` 形成稳定静态前缀；随着对话推进，断点 3 随每轮最新 `user` 消息向前滑动，上一轮缓存自动命中全部历史 `0 ~ N-1` 消息！

#### 流式 SSE 解析（`L627-L702, L842-L1048`）
- 绕过 SDK 内置高开销解析，直接读取 `response.body` 字节流经自研线性 `SseDecoder` + `parseJsonWithRepair()` 消费 6 类事件：`message_start`、`content_block_start`、`content_block_delta`、`content_block_stop`、`message_delta`、`message_stop`（遇到 `event: error` 立即抛错）。
- 通过 `openBlocks: Map<number, { contentIndex, arguments? }>` 映射 Anthropic 的 `event.index` 到内部 `output.content` 下标：
  - `content_block_start`：`text` / `thinking` / `redacted_thinking`（文本置 `"[Reasoning redacted]"`, `thinkingSignature = data`, `redacted = true`）/ `tool_use`；
  - `content_block_delta`：`text_delta`、`thinking_delta`、`input_json_delta`（进 `ToolCallArgumentsStream`）、`signature_delta`（追加到 `block.thinkingSignature`，不发流式事件）；
  - `content_block_stop`：触发 `text_end` / `thinking_end` / `toolcall_end`（执行 `arguments.finish()`）；
  - 断流防护：若 `sawMessageStart && !sawMessageEnd` 抛出 `"Anthropic stream ended before message_stop"`。

#### Usage 与 `cache_read` / `cache_write` 提取（`L864-L875, L996-L1036`）
- **两阶段更新**：
  1. `message_start` 立即记录初始 `input`、`output`、`cacheRead`、`cacheWrite`、`cacheWrite1h`，确保即便中途被用户 Abort 也能拿到准确的输入 Token 账单；
  2. `message_delta` 仅对 **非 `null` / 非 `undefined`** 的字段做覆写（防止部分代理在 `message_delta` 中省略 `input_tokens` 导致前面捕获的值被清零）。
- **计费语义（与 OpenAI 截然相反，移植时切勿混用）**：
  - `input = usage.input_tokens`（Anthropic 的 `input_tokens` **本身不包含**缓存读写，**严禁做减法**）；
  - `cacheRead = usage.cache_read_input_tokens`；
  - `cacheWrite = usage.cache_creation_input_tokens`；
  - `cacheWrite1h = usage.cache_creation?.ephemeral_1h_input_tokens || 0`（在 `calculateCost()` 中，5 分钟写入按 `rates.cacheWrite`，1 小时写入按 `rates.input * 2` 计算）；
  - `reasoning = usage.output_tokens_details?.thinking_tokens`（`output` 的子集）；
  - `totalTokens = input + output + cacheRead + cacheWrite`。

---

### 2.4 `google-genai`（在 `pi-ai` 中为 `google-generative-ai`：`src/api/google-generative-ai.ts`、`src/api/google-shared.ts`）

#### 请求构造
- **顶层结构**：`{ model: model.id, contents: Content[], config: GenerateContentConfig }`。
- **System Prompt**：Gemini 无对话中 system 角色，统一经 `collapseSystemMessages()` 合并后写入 `config.systemInstruction`（`L68, L400-L403`）。
- **消息与角色映射（`google-shared.ts` L246-L398）**：
  - `user` -> `role: "user"`，图片转 `{ inlineData: { mimeType, data } }`；
  - `assistant` -> `role: "model"`；
  - `toolResult` -> `role: "user"` 中的 `{ functionResponse: { name, response: isError ? { error: val } : { output: val }, ...(id), ...(parts) } }`：
    - 连续多个 `toolResult` **合并到同一个 `role: "user"` 的 `parts` 数组**；
    - 多模态工具结果分代处理：Gemini 3+（`supportsMultimodalFunctionResponse`）将图片直接嵌入 `functionResponse.parts`；Gemini < 3 在其后追加一条独立 `role: "user"` 图片消息；
    - 仅当 `requiresToolCallId(model.id)` 为真（Gemini 3+、Claude、gpt-oss）时在 `functionCall` 与 `functionResponse` 中携带 `id` 字段。
- **工具定义与 Schema 适配（`google-shared.ts` L458-L551）**：
  - 使用 `tools: [{ functionDeclarations: [...] }]`，默认把参数放到 `parametersJsonSchema`（支持完整 JSON Schema 如 `anyOf`/`oneOf`），并通过 `rewriteConstAsEnum()` 将字符串/数字 `const` 重写为单值 `enum`（Gemini 忽略 `const` 但遵守 `enum`）；
  - `toolConfig.functionCallingConfig.mode`：映射 `auto`/`none`/`any`；若存在 strict 工具且 `supportsGoogleStrictToolSampling`（Gemini 3+ 默认 true）时切为 `VALIDATED` 模式。
- **Thinking 双体制（`google-shared.ts` L77-L164, `google-generative-ai.ts` L415-L425）**：
  - **离散档位模式**（`usesGoogleThinkingLevel`：Gemini 3 Pro/Flash、Gemini 4+、`gemini-flash-latest`、Gemma 4）：`thinkingConfig: { includeThoughts: true, thinkingLevel: "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH" }`；
  - **Token 预算模式**（Gemini 2.5 Pro/Flash/Flash-Lite 等）：`thinkingConfig: { includeThoughts: true, thinkingBudget: number }`（`-1` 动态，`0` 关闭，内置 2.5 Pro/Flash 各档默认预算表）；
  - **关闭思考**：2.5 系列发 `{ thinkingBudget: 0 }`；3+ 系列若无法彻底关闭（`clampThinkingLevel(model, "off") !== "off"`），则回退至最低可用 `thinkingLevel`。
- **禁止 SDK 自动续写**：显式设 `automaticContinuation: false`，将 `CONTINUATION` 终止原因映射为 `"length"`。

#### 流式解析与 `thoughtSignature` 协议（`google-generative-ai.ts` L112-L299、`google-shared.ts` L181-L332）
- **区分思考与正文**：**唯一判据是 `part.thought === true`**（`isThinkingPart()`）。`part.thoughtSignature` 可能附着在任意 part（`thinking`、`text` 或 `functionCall`）上，绝不能用存在 `thoughtSignature` 推断该 part 是 thinking。
- **签名保留（`retainThoughtSignature`）**：部分流式响应仅在块的首个 delta 带 `thoughtSignature`，后续 delta 省略，因此在同一块累加时只用非空新签名覆盖，绝不被 `undefined` 冲掉。
- **空块带签名必须回放（`google-shared.ts` L291-L312）**：Gemini 有时会把 `thoughtSignature` 挂在 `text: ""` 的空 part 上；回放时只要 `isSameProviderAndModel && isValidThoughtSignature(sig)`（校验 base64 字符集且 `length % 4 === 0`）成立，**即使文本为空也必须保留回放**，否则推理链断裂，模型会在任务中途无工具调用直接 STOP。
- **Function Call 一次性到达**：Gemini 流式响应中每个 `part.functionCall` 已含完整 `args` 对象（不拆 JSON 片段）。驱动自动补齐缺失或重复的 `id`（`${name}_${Date.now()}_${++counter}`），并连续发出 `toolcall_start -> toolcall_delta(JSON.stringify(args)) -> toolcall_end` 三连事件对齐统一流协议。
- **Prompt 审核拦截检测**：持续追踪 `chunk.promptFeedback?.blockReason`，若流结束无 `finishReason` 则优先抛出详细的 `formatGooglePromptBlockError()`。

#### Usage 提取（`google-generative-ai.ts` L242-L261）
- `input = (promptTokenCount || 0) - (cachedContentTokenCount || 0)`（Gemini 的 `promptTokenCount` 包含缓存）；
- **`output = (candidatesTokenCount || 0) + (thoughtsTokenCount || 0)`**（**关键差异**：Gemini 的 `candidatesTokenCount` **不包含**思考 Token，必须显式相加才能与其他三家 `output` 语义保持一致！）；
- `cacheRead = cachedContentTokenCount || 0`；
- `cacheWrite = 0`（隐式缓存不单列写入）；
- `reasoning = thoughtsTokenCount || 0`；
- `totalTokens = totalTokenCount || 0`。

---

### 2.5 四大协议核心差异对照速查表

| 维度 | `openai-completions` | `openai-responses` | `anthropic-messages` | `google-genai` |
| :--- | :--- | :--- | :--- | :--- |
| **System 位置** | `messages[0]` (`system`/`developer`) | `input` 首项 (`system`/`developer`) | 顶层 `system: TextBlock[]` | 顶层 `config.systemInstruction` |
| **ToolCall ID 格式** | 任意（OpenAI 上限 40） | 复合 `${call_id}\|${item_id}` (`fc_*`) | `^[a-zA-Z0-9_-]{1,64}$` | 仅 Gemini 3+ 发 `id`（上限 64） |
| **ToolResult 图片** | 不支持内嵌，外挂后续 `user` 消息 | 原生 `output: [input_text, input_image]` | 原生支持；但 `is_error=true` 需拆出附同条 `user` 尾部 | Gemini 3+ 嵌入 `functionResponse.parts`；< 3 外挂 `user` |
| **Thinking 携带方式** | `reasoning_content` / `reasoning` / `reasoning_details` / `reasoning_opaque` | 完整 `ResponseReasoningItem` JSON（含 `encrypted_content`） | `thinking(signature)` + `redacted_thinking(data)` | `part.thought=true` + 任意 part 上的 base64 `thoughtSignature` |
| **Prompt Cache 机制** | `prompt_cache_key` + `prompt_cache_retention` / OpenRouter Claude 显式 3 断点 | `prompt_cache_key` + `prompt_cache_retention` / `prompt_cache_options` | 显式 3 断点 `cache_control: {type:"ephemeral", ttl?}` | 隐式/Context Caching（返回 `cachedContentTokenCount`） |
| **`input` 计费扣减** | `prompt_tokens - cacheRead - cacheWrite` | `input_tokens - cacheRead - cacheWrite` | 直接取 `input_tokens`（**不减**） | `promptTokenCount - cachedContentTokenCount` |
| **`output` 含推理** | 直接取 `completion_tokens`（已含） | 直接取 `output_tokens`（已含） | 直接取 `output_tokens`（已含） | `candidatesTokenCount + thoughtsTokenCount`（**须相加**） |

---

## 3. OpenAI `compat` 兼容开关矩阵完整解析

源码位置：`references/pi/packages/ai/src/providers/compat-schema.ts`（L196-L374）与 `references/pi/packages/ai/src/api/openai-completions.ts`（`detectCompat()` L1537-L1636、`getCompat()` L1642-L1687）。

### 3.1 URL/供应商自动探测规则（`detectCompat`）

在 `model.compat` 未显式设置某个字段时，驱动先根据 `model.provider` 与 `model.baseUrl` 计算以下布尔探针，再派生全部默认值（显式配置的字段优先级高于探测值）：

- `isOpenAI`：`provider === "openai"` 或 `baseUrl` 含 `api.openai.com`
- `isDeepSeek`：`provider === "deepseek"` 或 `baseUrl`（小写）含 `deepseek.com`
- `isZai`：`provider` 为 `"zai"` / `"zai-coding-cn"`，或 `baseUrl` 含 `api.z.ai` / `open.bigmodel.cn`
- `isMoonshot`：`provider` 为 `"moonshotai"` / `"moonshotai-cn"`，或 `baseUrl` 含 `api.moonshot.`
- `isOpenRouter`：`provider === "openrouter"` 或 `baseUrl` 含 `openrouter.ai`
- `isTogether`：`provider === "together"` 或 `baseUrl` 含 `api.together.ai` / `api.together.xyz`
- `isGrok`：`provider === "xai"` 或 `baseUrl` 含 `api.x.ai`
- `isNvidia` / `isCerebras` / `isAntLing` / `isCloudflareWorkersAI` / `isCloudflareAiGateway`：分别匹配对应 provider ID 与官方域名
- `isNonStandard`：`isNvidia || isCerebras || isGrok || isTogether || chutes.ai || isDeepSeek || isZai || isMoonshot || opencode || isCloudflareWorkersAI || isCloudflareAiGateway || isAntLing`
- `useMaxTokens`：`chutes.ai || isDeepSeek || isMoonshot || isCloudflareAiGateway || isTogether || isNvidia || isAntLing || isZai`

### 3.2 `OpenAICompletionsCompat` 全量 29 个字段矩阵

| 真实字段名（camelCase） | 类型 | 默认值 / 自动探测规则 | 请求构造与流式解析中的具体作用 |
| :--- | :--- | :--- | :--- |
| `supportsStore` | `boolean` | `!isNonStandard` | 为 `true` 时在请求体发 `store: false`（`L762`） |
| `supportsDeveloperRole` | `boolean` | 仅 `isOpenAI` 为 `true`，其余均为 `false` | 当 `model.reasoning && supportsDeveloperRole` 时，system 消息发 `role: "developer"`，否则发 `role: "system"`（`L1153`） |
| `supportsReasoningEffort` | `boolean` | `!isGrok && !isZai && !isMoonshot && !isTogether && !isCloudflareAiGateway && !isNvidia && !isAntLing` | 控制是否在请求中发 `reasoning_effort`（包括与 `zai`/`qwen`/`deepseek`/`together`/`baseten` 组合时，以及纯 `openai` 格式，见 `L809-L895`） |
| `supportsUsageInStreaming` | `boolean` | `true` | 不为 `false` 时发 `stream_options: { include_usage: true }`（`L758`） |
| `supportsFinishReason` | `boolean` | `true` | 为 `true` 时流结束未收到 `finish_reason` 抛错；为 `false` 时按是否含 toolCall 推断 `toolUse`/`stop`（`L613-L624`） |
| `maxTokensField` | `"max_completion_tokens" \| "max_tokens"` | `useMaxTokens ? "max_tokens" : "max_completion_tokens"` | 决定输出上限字段名写 `max_tokens` 还是 `max_completion_tokens`（`L766-L773`） |
| `requiresToolResultName` | `boolean` | `false` | 为 `true` 时在 `role: "tool"` 消息中附带 `name: toolMsg.toolName`（`L1345`） |
| `requiresAssistantAfterToolResult` | `boolean` | `false` | 为 `true` 时：(1) 若 `toolResult` 后紧跟 `user`（含工具图片拆出的 `user`），插入 `{ role: "assistant", content: "I have processed the tool results." }`（`L1162, L1367`）；(2) 无文本 assistant 设 `content: ""` 而非 `null`（`L1217`） |
| `requiresNonNullAssistantContent` | `boolean` | `false` | 为 `true` 时，无文本的 assistant 消息（如仅含 `tool_calls`）发 `content: ""` 而非 `null`（`L1217`） |
| `requiresToolsWithToolHistory` | `boolean` | `false` | 为 `true` 且本次未传工具但历史消息中含 `toolCall`/`toolResult` 时，显式发 `tools: []`（兼容旧版 LiteLLM 前置 Anthropic 代理，`L784`） |
| `requiresThinkingAsText` | `boolean` | `false` | 为 `true` 时，将同模型历史 `thinking` 块转为纯文本块前置到 `assistant.content` 数组中（**实测源码注释明确不包 `<thinking>` 标签以防模型模仿**，`L1238-L1243`） |
| `requiresReasoningContentOnAssistantMessages` | `boolean` | 仅 `isDeepSeek` 为 `true`，其余 `false` | 为 `true` 且 `model.reasoning` 时，所有回放的 assistant 消息若无 `reasoning_content` 字段，强制补 `reasoning_content: ""`（满足 DeepSeek R1/Reasoner 校验，`L1302-L1308`） |
| `thinkingFormat` | `"openai" \| "openrouter" \| "deepseek" \| "ant-ling" \| "together" \| "baseten" \| "zai" \| "qwen" \| "chat-template" \| "qwen-chat-template" \| "string-thinking"` | `isDeepSeek\|\|isAntLing -> "deepseek"`；`isZai -> "zai"`；`isTogether -> "together"`；`isOpenRouter -> "openrouter"`；其余 `"openai"`（`"ant-ling"` 归一化为 `"deepseek"`） | 控制推理开关与档位线格式：`openai` 发 `reasoning_effort`；`openrouter` 发 `reasoning: { effort }`；`deepseek` 发 `thinking: { type: "enabled"\|"disabled" }` + 可选 `reasoning_effort`；`zai` 发 `thinking: { type, clear_thinking: false }`；`together` 发 `reasoning: { enabled }`；`qwen` 发 `enable_thinking`；`qwen-chat-template` 发 `chat_template_kwargs: { enable_thinking, preserve_thinking: true }`；`chat-template` / `baseten` 按模板变量渲染 `chat_template_kwargs` / `chat_template_args`；`string-thinking` 发顶层字符串 `thinking`（`L803-L895`） |
| `chatTemplateKwargs` | `Record<string, ChatTemplateKwargValue>` | `{}` | `thinkingFormat === "chat-template"` 时的模板参数字典，支持 `{ $var: "thinking.enabled" \| "thinking.effort" \| "thinking.budget", omitWhenOff?: boolean }` 动态求值（`L829, L952-L993`） |
| `chatTemplateArgs` | `Record<string, ChatTemplateKwargValue>` | `{}` | `thinkingFormat === "baseten"` 时的 `chat_template_args` 参数字典，求值规则同上（`L839`） |
| `thinkingTokenBudgetField` | `"thinking_token_budget" \| "thinking_budget" \| "thinking_budget_tokens"` | `undefined`（关闭） | 独立于 `thinkingFormat` 的顶层推理预算上限字段（分别对应 vLLM、Qwen/DashScope/SGLang、llama.cpp），自动裁剪保证留出 `>= 1024` 回答空间（`L800, L901-L903`） |
| `supportsThinkingTokenBudget` | `boolean` | `false` | `thinkingTokenBudgetField: "thinking_token_budget"` 的历史别名（`L934`） |
| `zaiToolStream` | `boolean` | `false` | 有工具时发顶层 `tool_stream: true` 以启用智谱流式工具参数增量（`L781`） |
| `supportsStrictMode` | `boolean` | `false` | 不为 `false` 时在每个 function tool 中下发 `strict: true \| false`（`L1443-L1451`） |
| `supportsOpenAIGrammarTools` | `boolean` | `false` | 为 `true` 时支持 `type: "custom"` 语法约束工具，否则回退普通 function tool（`L1425`） |
| `supportsMidConvoSystemMessages` | `boolean` | `false` | 为 `false` 时将对话中所有后续 `SystemMessage` 折叠进首位系统提示词（`L219, L1117`） |
| `supportsMidConvoToolAdditions` | `boolean` | `false` | 与 `supportsMidConvoSystemMessages` 同为 `true` 时允许中途通过 `{ role: "system", tools }` 增量加工具（Kimi 专属，`L732, L1172`） |
| `cacheControlFormat` | `"anthropic" \| undefined` | `provider === "openrouter" && id.startsWith("anthropic/") ? "anthropic" : undefined` | 为 `"anthropic"` 时按 Anthropic 3 断点规则向 system、末 tool、末对话消息文本块注入 `cache_control`（`L788, L995-L1109`） |
| `promptCacheKeyMode` | `"auto" \| "enabled" \| "disabled"` | `undefined`（等价 `"auto"`） | 控制请求体 `prompt_cache_key`：`auto` 仅对 `api.openai.com` 或长期缓存生效；`enabled` 只要开缓存即发；`disabled` 永不发（`L740-L754`） |
| `supportsLongCacheRetention` | `boolean` | `!(isTogether \|\| isCloudflareWorkersAI \|\| isCloudflareAiGateway \|\| isNvidia \|\| isAntLing)` | 决定 `cacheRetention === "long"` 时是否发送 `prompt_cache_retention: "24h"` 或 `cache_control.ttl: "1h"`（`L755, L1003`） |
| `sendSessionAffinityHeaders` | `boolean` | `isOpenRouter` | 为 `true` 且存在 `sessionId` 且开缓存时，在 HTTP 头附带会话亲和头（`L693`） |
| `sessionAffinityFormat` | `"openai" \| "openai-nosession" \| "openrouter"` | `isOpenRouter ? "openrouter" : "openai"` | `openrouter` 发 `x-session-id`；`openai` 发 `session_id` + `x-client-request-id` + `x-session-affinity`；`openai-nosession` 省掉 `session_id`（`L694-L702`） |
| `openRouterRouting` | `OpenRouterRouting` | `{}` | 透传为 OpenRouter 顶层 `provider` 路由偏好字段（`L906`） |
| `vercelGatewayRouting` | `VercelGatewayRouting` | `{}` | 透传为 Vercel AI Gateway 的 `providerOptions.gateway`（`L911`） |
| `vllmPriority` | `number \| undefined` | `undefined` | 透传为 vLLM 调度器顶层 `priority` 字段（`L796`） |

> **与其他协议的 `compat` 对比**：`pi-ai` 在 `compat-schema.ts` 中同样为 `openai-responses`（12 个字段）、`anthropic-messages`（14 个字段，重点包括 `supportsCacheControlOnTools`、`supportsTemperature`、`forceAdaptiveThinking`、`allowEmptySignature`、`supportsLongCacheRetention`、`supportsEagerToolInputStreaming`）、`google-genai`（1 个字段：`supportsStrictMode`）定义了协议级兼容开关。我们在 Python 的 `providers.compat_json` 中可直接沿用按 `api_type` 解析对应 Pydantic compat 模型的设计。

---

## 4. 流式事件设计（彻底消除 $O(n^2)$ 膨胀）

### 4.1 `pi-ai` 在四个层次消除 $O(n^2)$ 复杂度

1. **进程内共享引用 vs 跨进程/网络传输的严格区分（`src/types.ts` L853-L876）**
   - 在 `pi-ai` 源码中，`AssistantMessageEvent` 的 `*_delta` 事件虽然带有 `partial: AssistantMessage` 字段，但其注释明确指出：*“`partial` is the shared live response-so-far helper, not an event-time snapshot.”* —— 它只是同进程内存中指向同一个 `output` 对象的指针，**不发生字符串拷贝或序列化**。
   - **致命陷阱**：如果在前后端分离架构（如我们的 FastAPI + WebSocket 后端）中直接把带 `partial` 的事件 JSON 序列化推送给客户端，或者每来一个 chunk 就 `model_copy(deep=True)` 一次 `partial`，传输字节数与内存拷贝就会立刻退化为 $\sum_{i=1}^{n} i = O(n^2)$！
   - 这也是工程规格书第 5.3 节做出硬性规定的根源：**`*_delta` 事件只传递增量片段 `delta`，严禁附带整段已拼接的 `partial` 文本；完整聚合后的 `AssistantMessage` 仅在终态 `done` 事件中交付一次。**

2. **工具调用参数流式解析消除 $O(n^2)$：`StreamingJsonParser` + `ToolCallArgumentsStream`（`src/utils/streaming-json.ts`）**
   - 朴素做法每来一个 `arguments` delta 就拼接全串再调 `partial_json.parse(full_text)`，面对大参数（如写文件/长脚本）会产生 $O(n^2)$ CPU 飙升。
   - `pi-ai` 的 `StreamingJsonParser` 采用单遍状态机增量扫描每个新 chunk，并用 **Copy-Credit 令牌桶**（`CREDIT_PER_APPEND = 256`，`CREDIT_PER_CHARACTER = 8`）衡量拷贝开容器路径的开销，保证总工作量严格线性 $O(n)$。
   - 更关键的是：`ToolCallArgumentsStream` 作为外部私有状态存在驱动局部变量中（`toolCallStates` / `openBlocks` / `outputSlots`），**原始 JSON 文本绝不挂在 `ToolCall` 块上**，避免污染流式状态或持久化历史；仅在 `toolcall_end` 时执行一次权威 `parseToolCallArguments()`（内含 `repairJson()` 修复非法转义与原始控制字符）。

3. **SSE 字节流线性解码：`SseDecoder`（`src/utils/sse.ts`）**
   - 维护 `pendingLine` 仅缓存未遇到换行的末尾残片，每次 `push(bytes)` 仅扫描新到文本，兼容 LF / CRLF / CR（含跨 chunk 的 `\r` + `\n` 拆分），不重复扫描整个历史缓冲，确保大型单事件分片到达时仍保持 $O(n)$。

4. **双栈 FIFO 异步流队列：`EventStream` & `AssistantMessageEventStream`（`src/utils/event-stream.ts`）**
   - 内部队列用 `incoming` + `outgoing` 双栈实现摊还 $O(1)$ 入队/出队（规避数组 `shift()` 的 $O(n)$）；
   - 同时支持消费者按 `for await (const ev of stream)` 实时消费，以及调用方 `await stream.result()` 获取最终 `AssistantMessage`；
   - `AssistantMessageEventStream` 构造时记录单调时钟 `performance.now()`，在 `done`/`error` 时自动填充 `durationMs`。

### 4.2 Python 端实现要点（防止隐性 $O(n^2)$）

- Python 中字符串不可变，驱动层聚合每个块的正文/思考/工具参数时，应使用 `list[str]` 收集分片，仅在 `*_end` 阶段一次性 `"".join(chunks)`，避免高频 `text += delta` 在大段输出下触发重分配。
- 后端内部 `StreamEvent` 结构体不携带 `partial`（流式阶段前端只需 `content_index` + `delta` 增量渲染）；对于不需要实时预览半截工具 JSON 的场景（如我们的 RP 后端），驱动只需在 `toolcall_delta` 透传原始 JSON 增量片段，在 `toolcall_end` 做一次 `json.loads`（失败时走容错修复并记录 `arguments_error`），彻底做到零冗余解析、严格 $O(n)$。

---

## 5. 跨供应商切换（Cross-Provider Handoff / `transformMessages`）真实清洗逻辑

源码位置：`references/pi/packages/ai/src/api/transform-messages.ts`（L1-L256）及 4 个协议驱动各自的 `convertMessages()`。

### 5.1 `pi-ai` 实际源码清洗管线（两遍扫描 + 驱动侧转换）

`transformMessages(messages, targetModel, normalizeToolCallId)` 执行以下严格顺序的处理：

1. **空 content 兜底与非视觉模型图片降级（`L100-L101`）**：
   - 将 `msg.content == null` 规范化为 `[]`；
   - 若 `!model.input.includes("image")`，`downgradeUnsupportedImages()` 将 `user` 与 `toolResult` 中的图片块替换为占位文本（`"(image omitted: model does not support images)"` / `"(tool image omitted: model does not support images)"`），连续多张图片自动折叠为单条占位符避免刷屏。

2. **第一遍扫描：同源判断、Thinking 清洗、签名剥离、ToolCall ID 映射（`L104-L177`）**：
   - **同源判定三元组（`L122-L125`）**：
     ```ts
     isSameModel = (msg.provider === model.provider && msg.api === model.api && msg.model === model.id)
     ```
   - **`ThinkingBlock` 处理（`L128-L138`）**：
     - **跨模型/跨供应商（`!isSameModel`）**：**直接丢弃（`return []`）**！源码明确指出两个原因：(a) 签名与加密推理仅对产生它的原模型有效；(b) 若把可读 thinking 转成普通 `text` 发给新模型，新模型会误将其当作自己曾经对用户说出的可见回复（参见测试 `test/transform-messages-cross-model-thinking.test.ts`）。
     - **同模型（`isSameModel`）**：若 `block.redacted || block.thinkingSignature` 成立，**即使 `thinking` 文本为空也保留**（OpenAI 加密推理、Anthropic `redacted_thinking`、Gemini 空文本带签名都需要原样回放）；否则若 `thinking.trim() === ""` 则丢弃。
   - **`TextBlock` 签名剥离（`L140-L146`）**：`!isSameModel` 时剥离 `textSignature`，只保留 `{ type: "text", text }`，防止 OpenAI Responses `msg_id/phase` 或 Gemini `thoughtSignature` 污染目标协议。
   - **`ToolCall` 清洗与 ID 重写（`L148-L166`）**：
     - `!isSameModel` 时删除 `thoughtSignature`；
     - `!isSameModel && normalizeToolCallId` 时调用目标驱动提供的规范化函数，将 `oldId -> newId` 存入 `toolCallIdMap`；后续遍历到 `role === "toolResult"` 时自动查 `toolCallIdMap` 同步改写 `toolCallId`（`L111-L117`）。

3. **第二遍扫描：跳过失败/中断消息 + 合成孤儿工具调用结果（`L179-L255`）**：
   - **跳过不完整响应（`L222-L224`）**：若 `assistant` 消息的 `stopReason === "error" || stopReason === "aborted"`，整条丢弃，避免不完整推理项（如 OpenAI `"reasoning without following item"`）或半截 `toolCall` 破坏上下文。
   - **孤儿 Tool Call 补全（`pendingToolCalls` 状态机）**：
     - 记录每条有效 `assistant` 消息发出的所有 `toolCall`；
     - 每遇到 `toolResult` 将其 `toolCallId` 记入 `existingToolResultIds`；
     - 当遇到下一条 `assistant`、下一条 `user` 或历史末尾时，对所有未被回答的挂起 `toolCall` 自动插入合成错误结果：
       `{ role: "toolResult", toolCallId: tc.id, toolName: tc.name, content: [{ type: "text", text: "No result provided" }], isError: true }`；
     - 夹在 `toolCall` 与 `toolResult` 之间的 `system` 消息会先暂存到 `heldSystemMessages`，待该批工具结果（含合成结果）闭合后再输出，保证工具调用流连续不断裂。

### 5.2 各协议驱动的 `tool_call_id` 规范化与二次防护明细

| 目标驱动 | `normalizeToolCallId` 真实规则 | 驱动内额外清洗 / 防护 |
| :--- | :--- | :--- |
| `openai-completions` | 含 `\|`（来自 Responses API 的 `{call_id}\|{item_id}`，常超 450 字符含 `+/=`）时，两段字符集替换为 `[a-zA-Z0-9_-]`，合并后 `<= 40` 直接用，否则 `${callId截断}_${shortHash(id).slice(0,8)}` 控长 `<= 40` 且保唯一性；OpenAI 官方无 `\|` 也截断至 40 | (1) 丢弃无文本且无 `tool_calls` 的空 assistant；(2) 丢弃过滤后无块的空 user；(3) `requiresAssistantAfterToolResult` 桥接；(4) `requiresReasoningContentOnAssistantMessages` 补空 `reasoning_content: ""`；(5) `sanitizeSurrogates()` 清除孤立 UTF-16 代理项 |
| `openai-responses` | 非白名单 provider 清洗字符集至 `[a-zA-Z0-9_-]`、上限 64、去尾 `_`；白名单内含 `\|` 时，若外来来源则把 `itemId` 映射为 `fc_${shortHash(itemId)}` 保证 `fc_` 前缀与 64 字符上限 | (1) 跨模型或前缀不符时置 `function_call.id = undefined` 避开与 `rs_xxx` 配对校验；(2) `msgId > 64` 缩短为 `msg_${shortHash}`；(3) 丢弃转换后空 `output` 的 assistant |
| `anthropic-messages` | `id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)` | (1) 缺签名的同模型 thinking 默认降级为 `text`（防 400 invalid signature）；(2) 连续 `toolResult` 合并进单条 `user`；(3) `is_error=true` 的工具图片通过 `splitErrorToolResultImages` 拆到同条 `user` 尾部；(4) 丢弃空白 text 块与空 user/assistant 消息 |
| `google-genai` | 仅 `requiresToolCallId(model.id)`（Gemini 3+ 等）时执行同 Anthropic 的 `[^a-zA-Z0-9_-] -> _`，上限 64 | (1) `isValidThoughtSignature`（base64 + 长度 4 倍数）且同源才回放签名；(2) 保留空文本但带有效签名的 part；(3) 连续 `toolResult` 合并进单条 `user`；(4) 丢弃无有效 parts 的空 model/user 消息 |

### 5.3 源码实查发现的两处边界缺口（Python 移植版必须补齐！）

直接通读源码后发现，`pi-ai` 自身存在两处未在 `transformMessages` / `anthropic-messages.ts` 兜底、但**我们的 RP 后端高频会踩坑**的边界：

1. **反向孤儿 Tool Result（Orphan Tool Result：有 `toolResult` 但前置无对应 `toolCall`）**
   - 触发场景：某轮 `assistant` 因 `stopReason="aborted"` 或 `"error"` 被第二遍跳过，但数据库/轨迹中残留了已执行的 `toolResult`；或者上下文压缩（Compactor）截断边界恰好落在 `assistant(toolCall)` 与 `toolResult` 之间。
   - `pi-ai` 源码仅补了“有 `toolCall` 无 `toolResult`”，并未过滤反向“无主 `toolResult`”，若直接发给 Anthropic/OpenAI 会触发 `unexpected tool_use_id / tool_call_id` 400 错误。
   - **Python `handoff.py` 补齐方案**：维护紧邻上一条有效 `assistant` 消息声明的 `active_tool_call_ids: set[str]`，任何不在该集合中的 `toolResult` 一律剥离（或仅在有文本价值时降级为附带 `[Historical tool output]` 前缀的普通 `user` 文本块），绝不作为悬空 `tool_result` 发送。

2. **`user / assistant` 严格交替（Anthropic / Gemini 强约束）**
   - 触发场景：用户连续发两条消息、某轮 `assistant` 因流式中断（`status="aborted"`）或内容被洗空而被剔除导致 `user -> user`、或 `toolResult`（在 Anthropic 中映射为 `role: "user"`）后紧跟新的用户发言导致 `user(tool_result) -> user(text)`、或主动消息（`origin="proactive"`）连发导致 `assistant -> assistant`。
   - `pi-ai` 的 `anthropic-messages.ts` 合并了连续 `toolResult`，但未合并相邻的 `user + user` 或 `assistant + assistant`。
   - **Python `handoff.py` 补齐方案**：在协议格式映射前的最后一步（或针对 `anthropic-messages` / `google-genai` 强制开启）执行**相邻同角色归并**：
     - 连续两条 `user`（包括 `toolResult` 映射后的 `user` 后紧跟普通 `user`）：按块顺序合并到同一条 `user` 消息的 `content` 列表（保持 `tool_result` 块在普通 `text/image` 块之前，严格满足 Anthropic 约束）；
     - 连续两条 `assistant`：合并其 `content` 块列表（若跨模型且前条有 `toolCall` 则保持结构合法）；
     - 若首条非 system 消息为 `assistant`（例如某些主动消息或极端压缩边界），前置一条轻量占位 `user` 消息（如 `"[Session resumed]"`）满足 Anthropic 首条必须为 `user` 的校验。

---

## 6. Python 移植版 `app/llm/` 模块边界与数据结构设计建议

结合工程规格书第 3.2、4、5 节要求，建议将 `app/llm/` 设计为一个**与业务层（`engine/`、`db/`）解耦的独立子包**，仅依赖 `pydantic`、`httpx`（推荐直连原生 HTTP/SSE，下文详述）和标准库。

### 6.1 推荐目录与模块边界

```text
app/llm/
├── __init__.py                     # 统一对外导出类型、LLMRegistry、StreamEvent 等
├── types.py                        # Pydantic v2 领域模型：ProviderConfig, ModelConfig, CompatConfig, Context, Message, ContentBlock, Tool, Usage, StreamEvent
├── registry.py                     # Provider / Model 注册表、从 SQLite 热加载与 model_slots 解析（__global__ + card_id 覆写）
├── handoff.py                      # 跨供应商清洗管线：Thinking/签名剥离、ID 映射、孤儿 Call/Result 双向修复、空消息过滤、严格交替归并
├── utils.py                        # 线性 SSE 解码器、sanitize_surrogates、short_hash、容错 JSON 解析、可中断重试、上下文溢出检测
└── providers/
    ├── __init__.py                 # 协议驱动分发表 API_DRIVERS: dict[ApiType, BaseDriver]
    ├── base.py                     # 抽象协议驱动基类 BaseDriver + 公共请求头/Abort/计费逻辑
    ├── openai_completions.py       # openai-completions 驱动 + compat 自动探测与 29 项开关子集落地
    ├── openai_responses.py         # openai-responses 驱动
    ├── anthropic_messages.py       # anthropic-messages 驱动（3 断点 cache_control + 2 阶段 usage + adaptive/budget thinking）
    └── google_genai.py             # google-genai 驱动（双思考体制 + thoughtSignature 校验 + output 含 thoughts 求和）
```

> **传输层技术选型建议（`httpx.AsyncClient` 直连 vs 引入 3 家官方 SDK）：**
> `pi-ai` 用 TypeScript 引入了 `@anthropic-ai/sdk`、`openai`、`@google/genai`，但在源码中反而为了绕开 SDK 不可中断的重试计时器（`maxRetries: 0` + 自研 `retryProviderRequest`）、SDK 自动加载环境变量凭据（`PiAnthropic` 覆写）、SDK 缺少新字段类型（频繁 `as any`）和 SSE 解析性能问题（`anthropic-messages.ts` 自写 `SseDecoder`）写了大量对抗代码。
> 在 Python 后端中，**强烈建议 4 个驱动统一基于 `httpx.AsyncClient`（共享连接池）+ 公共 `utils.py` 线性 SSE 解码器 + 可被 `asyncio.CancelledError` / `asyncio.Event` 立即打断的重试器实现**。这样具备 4 大工程收益：零重型 SDK 版本冲突、完美支持任意中转站非标字段与自定义 `base_url`、Abort 取消毫秒级中断网络读与重试休眠、4 个驱动的超时/代理/头合并/错误体透传行为 100% 一致。

### 6.2 与规格书第 4 节 SQLite DDL 的精准对齐要点

对照第 4 节 `providers`、`models`、`model_slots`、`cards`、`turns` 五张核心表，有以下 5 个必须在编码前锁定的映射约定：

1. **`api_type` 枚举对齐**：
   - DDL 与规格书第 5.1 节使用 `"google-genai"`，对应 `pi-ai` 内部的 `"google-generative-ai"`；Python 端统一使用 DDL 定义的 4 个字面量：`Literal["openai-completions", "openai-responses", "anthropic-messages", "google-genai"]`。
2. **`providers.api_key_enc` 与 `extra_headers` 解析**：
   - `registry.py` 负责解析 `api_key_enc`（支持 `"env:OPENAI_API_KEY"` 环境变量引用与本地加密解密）和 `extra_headers` JSON；
   - 请求头合并遵循 `pi-ai` 大小写不敏感覆盖顺序：`默认头 -> provider.extra_headers -> 单次请求 headers`，且值为 `None` 时显式删除对应默认头。
3. **`models.cache_retention` 的 `"auto"` 语义**：
   - DDL 第 164 行定义了 `'none' | 'short' | 'long' | 'auto'`，而 `pi-ai` 只有 `'none' | 'short' | 'long'`（默认 `'short'`）。
   - 建议约定：`auto` 在 `anthropic-messages` / `openai-responses` / OpenRouter Claude 上默认解析为 `"short"`（5 分钟短缓存，零额外 2x 写入溢价），若 `compat_json` 中显式开启 `prefer_long_cache: true` 或调用方传入 `cache_retention="long"` 则升级为 `"long"`（Anthropic 1h / OpenAI 24h）。
4. **`models` 表计费字段与缓存折扣**：
   - DDL 仅有 `input_price_per_m` 与 `output_price_per_m`；`Usage` 仍需完整提取 `cache_read`、`cache_write`、`cache_write_1h`、`reasoning` 存入 `turns.usage_json`。
   - 成本估算时，若 `compat_json` 未额外提供 `cache_read_price_per_m` / `cache_write_price_per_m`，可按行业默认比率估算（如 Anthropic 读 0.1x / 5m 写 1.25x / 1h 写 2.0x；OpenAI 读 0.5x 或 0.1x，具体可在 `compat_json` 覆写），并保持 `turns.usage_json` 结构为 `{input, output, cache_read, cache_write, reasoning, total_tokens, cost}`。
5. **`turns.assistant_content` 必须落库溯源元数据（最易遗漏！）**：
   - 为了让 `handoff.py` 在下一轮准确判断 `is_same_model`（以及在同模型续聊时正确回放 `thinkingSignature` / `redacted` / `textSignature` / `thoughtSignature`），`turns` 表除了已有 `model_used_main`（格式 `provider_id/model_name`）外，在反序列化为 `AssistantMessage` 时应还原其 `provider_id`、`api_type`、`model_name`；且 `turns.assistant_content` 中的每个 `ContentBlock` JSON 必须完整保留 `thinking_signature`、`redacted`、`text_signature`、`thought_signature` 字段（前端展示层只需忽略这些内部字段即可）。
   - **联动 `cards.prefix_dirty = 1`（规格书第 5.4 节）**：当槽位解析出的当前 `model_id` 与该卡上一轮已完成轮次的 `model_used_main` 所属 `provider_id`（或 `api_type`）不同时，由编排层/`registry` 触发将 `cards.prefix_dirty` 置为 `1`，提醒后续压缩/做梦刷新前缀缓存。

### 6.3 关键数据结构建议（`app/llm/types.py`）

```python
from typing import Annotated, Any, Literal
from pydantic import BaseModel, Field

ApiType = Literal[
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
    "google-genai",
]
ThinkingLevel = Literal["off", "minimal", "low", "medium", "high", "xhigh", "max"]
CacheRetention = Literal["none", "short", "long", "auto"]
StopReason = Literal["pending", "stop", "length", "tool_use", "error", "aborted"]

# --- ContentBlock（持久化进 turns.user_content / turns.assistant_content） ---

class TextBlock(BaseModel):
    type: Literal["text"] = "text"
    text: str
    text_signature: str | None = None  # OpenAI Responses TextSignatureV1 JSON 或 Gemini thoughtSignature

class ThinkingBlock(BaseModel):
    type: Literal["thinking"] = "thinking"
    thinking: str
    thinking_signature: str | None = None  # 协议专属签名/加密载体/字段名
    redacted: bool = False                 # Anthropic redacted_thinking 标记

class ImageBlock(BaseModel):
    type: Literal["image"] = "image"
    data: str       # 纯 base64，不含 data URL 前缀
    mime_type: str  # 如 "image/png"

class ToolCallBlock(BaseModel):
    type: Literal["tool_call"] = "tool_call"
    id: str
    name: str
    arguments: dict[str, Any] = Field(default_factory=dict)
    thought_signature: str | None = None  # Google Gemini 专属
    arguments_error: str | None = None    # 流式结束 JSON 解析失败时记录原始错误

UserContentBlock = Annotated[TextBlock | ImageBlock, Field(discriminator="type")]
AssistantContentBlock = Annotated[TextBlock | ThinkingBlock | ToolCallBlock, Field(discriminator="type")]

# --- Message ---

class UserMessage(BaseModel):
    role: Literal["user"] = "user"
    content: str | list[UserContentBlock]

class AssistantMessage(BaseModel):
    role: Literal["assistant"] = "assistant"
    content: list[AssistantContentBlock] = Field(default_factory=list)
    provider_id: str
    api_type: ApiType
    model_name: str
    response_id: str | None = None
    usage: "Usage" = Field(default_factory=lambda: Usage())
    stop_reason: StopReason = "pending"
    raw_stop_reason: str | None = None
    error_message: str | None = None
    duration_ms: int | None = None

class ToolResultMessage(BaseModel):
    role: Literal["tool_result"] = "tool_result"
    tool_call_id: str
    tool_name: str
    content: list[UserContentBlock]
    is_error: bool = False

Message = Annotated[UserMessage | AssistantMessage | ToolResultMessage, Field(discriminator="role")]

# --- Tool / Usage / Context ---

class ToolDef(BaseModel):
    name: str
    description: str
    parameters: dict[str, Any]
    strict: bool = False

class Usage(BaseModel):
    input: int = 0             # 纯非缓存输入 Token
    output: int = 0            # 包含 reasoning 在内的总输出 Token
    cache_read: int = 0
    cache_write: int = 0
    cache_write_1h: int = 0    # Anthropic 1h 缓存写入子集
    reasoning: int = 0         # output 子集
    total_tokens: int = 0
    cost: float = 0.0

class LLMContext(BaseModel):
    system_prompt: str = ""
    messages: list[Message] = Field(default_factory=list)
    tools: list[ToolDef] = Field(default_factory=list)

# --- 严格无 O(n^2) 膨胀的增量流式事件（绝不附带 partial） ---

class StreamStartEvent(BaseModel):
    type: Literal["start"] = "start"

class ThinkingStartEvent(BaseModel):
    type: Literal["thinking_start"] = "thinking_start"
    content_index: int

class ThinkingDeltaEvent(BaseModel):
    type: Literal["thinking_delta"] = "thinking_delta"
    content_index: int
    delta: str

class ThinkingEndEvent(BaseModel):
    type: Literal["thinking_end"] = "thinking_end"
    content_index: int

class TextStartEvent(BaseModel):
    type: Literal["text_start"] = "text_start"
    content_index: int

class TextDeltaEvent(BaseModel):
    type: Literal["text_delta"] = "text_delta"
    content_index: int
    delta: str

class TextEndEvent(BaseModel):
    type: Literal["text_end"] = "text_end"
    content_index: int

class ToolCallStartEvent(BaseModel):
    type: Literal["toolcall_start"] = "toolcall_start"
    content_index: int
    id: str
    name: str

class ToolCallDeltaEvent(BaseModel):
    type: Literal["toolcall_delta"] = "toolcall_delta"
    content_index: int
    delta: str  # 原始 JSON 参数片段增量

class ToolCallEndEvent(BaseModel):
    type: Literal["toolcall_end"] = "toolcall_end"
    content_index: int
    tool_call: ToolCallBlock

class StreamDoneEvent(BaseModel):
    type: Literal["done"] = "done"
    stop_reason: Literal["stop", "length", "tool_use"]
    message: AssistantMessage
    usage: Usage

class StreamErrorEvent(BaseModel):
    type: Literal["error"] = "error"
    stop_reason: Literal["error", "aborted"]
    error_message: str
    message: AssistantMessage  # 保留中断前已产出的内容块，供 status='aborted' 落库

StreamEvent = Annotated[
    StreamStartEvent
    | ThinkingStartEvent | ThinkingDeltaEvent | ThinkingEndEvent
    | TextStartEvent | TextDeltaEvent | TextEndEvent
    | ToolCallStartEvent | ToolCallDeltaEvent | ToolCallEndEvent
    | StreamDoneEvent | StreamErrorEvent,
    Field(discriminator="type"),
]
```

> **说明**：规格书第 6.4 节要求流式中断（Abort）时“已输出部分以 `status='aborted'` 落库”，因此在 `StreamErrorEvent` 中携带最终聚合的 `message`（仅在流终止时发出 1 次，不造成 $O(n^2)$），可让 `MainAgent` 零额外拼接逻辑直接将已生成的文本/思考块安全落库。

### 6.4 `compat_json` Python 推荐 Schema（兼容规格书第 5.2 节并覆盖高价值开关）

在严格保留规格书第 5.2 节已定义的 6 个 snake_case 键的基础上，按 `pi-ai` 真实源码扩展最常遇到中转/本地引擎坑位的字段（均设为 `Optional`，`None` 时走 `detect_openai_compat(provider_id, base_url)` 自动探测）：

```python
class OpenAICompletionsCompat(BaseModel):
    # --- 规格书第 5.2 节显式定义 ---
    supports_developer_role: bool | None = None        # 默认仅 api.openai.com 为 True
    supports_reasoning_effort: bool | None = None      # 自动探测
    supports_stream_usage: bool = True                 # 对应 pi-ai supportsUsageInStreaming
    max_tokens_field: Literal["max_completion_tokens", "max_tokens"] | None = None
    tool_call_id_format: Literal["default", "openai_40", "alnum_64"] = "default"
    reasoning_content_field: str | None = None         # 显式指定回放字段名，默认跟随 thinking_signature

    # --- 依据 pi-ai 源码补充的高价值兼容开关（应对中转站/DeepSeek/vLLM/Ollama/OpenRouter） ---
    supports_store: bool | None = None                 # 自动探测：非标端点不发 store:false
    supports_finish_reason: bool = True                # false 时流末尾无 finish_reason 自动推断
    thinking_format: Literal[
        "openai", "openrouter", "deepseek", "zai", "qwen",
        "qwen-chat-template", "together", "chat-template", "string-thinking"
    ] | None = None
    thinking_token_budget_field: Literal[
        "thinking_token_budget", "thinking_budget", "thinking_budget_tokens"
    ] | None = None
    chat_template_kwargs: dict[str, Any] | None = None
    requires_tool_result_name: bool = False
    requires_assistant_after_tool_result: bool = False
    requires_non_null_assistant_content: bool = False
    requires_tools_with_tool_history: bool = False
    requires_thinking_as_text: bool = False
    requires_reasoning_content_on_assistant: bool | None = None  # DeepSeek 自动为 True
    cache_control_format: Literal["anthropic"] | None = None     # OpenRouter Claude 自动开启
    supports_long_cache_retention: bool | None = None
    supports_strict_mode: bool = False
    extra_body: dict[str, Any] | None = None           # 透传给本地引擎的自定义采样/路由参数
```

对于 `anthropic-messages`，对应的 `AnthropicCompat` 重点保留 5 个高价值字段：
`supports_cache_control_on_tools: bool = True`、`supports_long_cache_retention: bool = True`、`supports_temperature: bool = True`、`force_adaptive_thinking: bool = False`、`allow_empty_signature: bool = False`。

### 6.5 模块职责边界（供 M1 实施对照）

| 模块 | 核心职责 | 严禁越界做的事 |
| :--- | :--- | :--- |
| `app/llm/types.py` | 纯 Pydantic 数据结构、枚举、配置与流事件定义 | 不含网络 I/O、数据库访问、协议拼接逻辑 |
| `app/llm/registry.py` | 从 SQLite `providers`/`models`/`model_slots` 读取并缓存配置；提供热刷新接口；按 `(card_id, slot_name)` 查槽位（找不到回退 `__global__`）；解析 `api_key_enc` 与 `thinking_level` 继承；分发到对应驱动 | 不直接处理历史消息清洗、不操作 Git/VFS |
| `app/llm/handoff.py` | 纯函数管线 `prepare_messages_for_model(messages, target_model, compat)`：跨模型 Thinking 剥离、签名清理、图片降级、`tool_call_id` 规范化与结果同步映射、`error/aborted` 跳过、孤儿 ToolCall 合成错误结果、孤儿 ToolResult 过滤、空消息过滤、Anthropic/Gemini `user/assistant` 严格交替归并、孤立代理项清洗 | 不做 HTTP 请求、不修改持久化数据库中的原始 `turns` |
| `app/llm/providers/*.py` | 实现单一 `api_type` 的请求构造、缓存断点注入、流式 SSE/chunk 解析、Usage 与成本提取、统一 `AsyncIterator[StreamEvent]` 输出与错误收口 | 不跨驱动直接耦合、不读 SQLite、不关心 RP 业务标签（`<director_note>` 等） |
| `app/engine/*`（调用方） | 负责 `Frozen Prefix` 拼装、尾部 XML 注入、BackAgent Structured Output（可通过 `response_format` 或强制单工具调用兜底跨供应商兼容）、检测到跨供应商切换时置 `cards.prefix_dirty = 1`、消费 `StreamEvent` 转发 WebSocket 并落库 | 不感知具体供应商协议细节 |

> **给 `BackAgent` 4 档 Structured Output 的跨协议落地提示**：规格书第 6.2 节要求 `BackAgent` 输出严格符合 `{tier, note, state_changed}` JSON Schema。在四家驱动中，`openai-completions` / `openai-responses` 支持 `response_format: { type: "json_schema" }`，`google-genai` 支持 `responseMimeType: "application/json"` + `responseSchema`，而 `anthropic-messages` 及部分老旧中转站对 `response_format` 支持参差不齐；建议在 `app/llm/` 的请求选项 `StreamOptions` 中提供可选 `json_schema: dict[str, Any] | None`（优先走原生 Structured Output，对不支持的协议/模型自动降级为单强制工具调用 `submit_director_decision` 或 JSON 提示 + Pydantic 校验重试），做到 4 家驱动全兼容。

---

## 7. 参考源码阅读依据清单

以下为本次调研实际逐行阅读并核验的参考仓库相对路径（均位于 `references/pi/packages/ai/` 下）：

1. `references/pi/packages/ai/package.json`
2. `references/pi/packages/ai/src/index.ts`
3. `references/pi/packages/ai/src/types.ts`
4. `references/pi/packages/ai/src/models.ts`
5. `references/pi/packages/ai/src/compat.ts`
6. `references/pi/packages/ai/src/providers/compat-schema.ts`
7. `references/pi/packages/ai/src/providers/model-schema.ts`
8. `references/pi/packages/ai/src/providers/openai.ts`
9. `references/pi/packages/ai/src/providers/deepseek.ts`
10. `references/pi/packages/ai/src/providers/anthropic.ts`
11. `references/pi/packages/ai/src/providers/google.ts`
12. `references/pi/packages/ai/src/providers/openrouter.ts`
13. `references/pi/packages/ai/src/api/lazy.ts`
14. `references/pi/packages/ai/src/api/simple-options.ts`
15. `references/pi/packages/ai/src/api/transform-messages.ts`
16. `references/pi/packages/ai/src/api/openai-completions.ts`
17. `references/pi/packages/ai/src/api/openai-completions-reasoning.ts`
18. `references/pi/packages/ai/src/api/openai-prompt-cache.ts`
19. `references/pi/packages/ai/src/api/openai-responses.ts`
20. `references/pi/packages/ai/src/api/openai-responses-shared.ts`
21. `references/pi/packages/ai/src/api/anthropic-messages.ts`
22. `references/pi/packages/ai/src/api/google-generative-ai.ts`
23. `references/pi/packages/ai/src/api/google-shared.ts`
24. `references/pi/packages/ai/src/utils/event-stream.ts`
25. `references/pi/packages/ai/src/utils/sse.ts`
26. `references/pi/packages/ai/src/utils/streaming-json.ts`
27. `references/pi/packages/ai/src/utils/json-parse.ts`
28. `references/pi/packages/ai/src/utils/transcript.ts`
29. `references/pi/packages/ai/src/utils/sanitize-unicode.ts`
30. `references/pi/packages/ai/src/utils/hash.ts`
31. `references/pi/packages/ai/src/utils/provider-retry.ts`
32. `references/pi/packages/ai/src/utils/overflow.ts`
33. `references/pi/packages/ai/test/transform-messages-cross-model-thinking.test.ts`
34. `references/pi/packages/ai/test/tool-call-id-normalization.test.ts`
35. `references/pi/packages/ai/test/transform-messages-copilot-openai-to-anthropic.test.ts`
