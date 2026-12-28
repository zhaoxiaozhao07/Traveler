"""多供应商 LLM 适配层的核心领域模型、配置 Schema 与增量流式事件定义。

本模块仅包含纯 Pydantic v2 数据结构，不涉及任何网络 I/O、数据库访问或协议拼装逻辑。
流式事件严格遵守无 O(n^2) 膨胀原则：所有 *_delta 事件仅携带增量文本片段，严禁附带 partial 全量文本。
"""

from __future__ import annotations

import asyncio
from typing import Annotated, Any, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field

ApiType = Literal[
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
    "google-genai",
]
SlotName = Literal["main", "back", "memory", "compact", "heartbeat", "state", "player", "architect"]
ALL_SLOT_NAMES: tuple[SlotName, ...] = (
    "main",
    "back",
    "memory",
    "compact",
    "heartbeat",
    "state",
    "player",
    "architect",
)
STANDARD_THINKING_LEVELS: tuple[str, ...] = (
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
)


def normalize_thinking_level(value: Any) -> str:
    """校验并规范化思考档位（兼容标准预设档位及用户手动输入的自定义思考档位）。"""
    if not isinstance(value, str):
        raise ValueError("思考档位必须为非空字符串")
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("思考档位不能为空")
    if len(cleaned) > 64 or any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("思考档位长度不得超过 64 且不能包含控制字符")
    lowered = cleaned.lower()
    if lowered in STANDARD_THINKING_LEVELS:
        return lowered
    return cleaned


def normalize_optional_thinking_level(value: Any) -> str | None:
    """规范化可选思考档位：None 或纯空白串归约为 None（继承模型默认档位）。"""
    if value is None:
        return None
    if isinstance(value, str) and not value.strip():
        return None
    return normalize_thinking_level(value)


ThinkingLevel = Annotated[str, BeforeValidator(normalize_thinking_level)]
OptionalThinkingLevel = Annotated[str | None, BeforeValidator(normalize_optional_thinking_level)]
CacheRetention = Literal["none", "short", "long", "auto"]
JsonOutputMode = Literal["auto", "json_schema", "json_object", "tool_forcing", "prompt"]
StopReason = Literal["pending", "stop", "length", "tool_use", "error", "aborted"]


# --- 内容块（ContentBlock）定义，支持持久化至 turns.user_content / turns.assistant_content ---


class TextBlock(BaseModel):
    """纯文本内容块，保留协议可选文本签名以便同模型续聊无损回放。"""

    type: Literal["text"] = "text"
    text: str
    text_signature: str | None = None  # OpenAI Responses TextSignatureV1 JSON 或 Gemini thoughtSignature


class ThinkingBlock(BaseModel):
    """思考/推理内容块，保留协议签名或密文载体及脱敏标记。"""

    type: Literal["thinking"] = "thinking"
    thinking: str
    thinking_signature: str | None = None  # 协议专属签名、加密推理载体或字段名标识
    redacted: bool = False  # Anthropic redacted_thinking 标记


class ImageBlock(BaseModel):
    """图片内容块，data 字段为纯 base64 字符串（不含 data URL 前缀）。"""

    type: Literal["image"] = "image"
    data: str
    mime_type: str


class ToolCallBlock(BaseModel):
    """工具调用内容块，在流式结束后完成一次性 JSON 参数解析。"""

    type: Literal["tool_call"] = "tool_call"
    id: str
    name: str
    arguments: dict[str, Any] = Field(default_factory=dict)
    thought_signature: str | None = None  # Google Gemini 专属思考签名
    arguments_error: str | None = None  # 流式结束 JSON 严格解析失败时的错误描述


UserContentBlock = Annotated[TextBlock | ImageBlock, Field(discriminator="type")]
AssistantContentBlock = Annotated[
    TextBlock | ThinkingBlock | ToolCallBlock,
    Field(discriminator="type"),
]


# --- 计量与费用 ---


class Usage(BaseModel):
    """跨供应商统一 Token 计量与费用统计结构。

    语义约定：
    - input：纯非缓存输入 Token（不含 cache_read 与 cache_write）；
    - output：包含 reasoning/thinking 在内的总输出 Token；
    - reasoning：output 的子集，仅记录思考/推理消耗；
    - cache_write_1h：仅 Anthropic 使用，记录 1 小时 TTL 缓存写入子集（按 2x input 计费）。
    """

    input: int = 0
    output: int = 0
    cache_read: int = 0
    cache_write: int = 0
    cache_write_1h: int = 0
    reasoning: int = 0
    total_tokens: int = 0
    cost: float = 0.0


# --- 消息（Message）定义 ---


class UserMessage(BaseModel):
    """用户消息，支持纯文本字符串或多模态内容块列表。"""

    role: Literal["user"] = "user"
    content: str | list[UserContentBlock]


class AssistantMessage(BaseModel):
    """助手消息，携带完整溯源三元组（provider_id / api_type / model_name）供跨供应商切换判定。"""

    role: Literal["assistant"] = "assistant"
    content: list[AssistantContentBlock] = Field(default_factory=list)
    provider_id: str = ""
    api_type: ApiType = "openai-completions"
    model_name: str = ""
    response_id: str | None = None
    usage: Usage = Field(default_factory=Usage)
    stop_reason: StopReason = "pending"
    raw_stop_reason: str | None = None
    error_message: str | None = None
    duration_ms: int | None = None


class ToolResultMessage(BaseModel):
    """工具执行结果消息，支持文本与多模态图片块。"""

    role: Literal["tool_result"] = "tool_result"
    tool_call_id: str
    tool_name: str
    content: list[UserContentBlock] = Field(default_factory=list)
    is_error: bool = False


Message = Annotated[
    UserMessage | AssistantMessage | ToolResultMessage,
    Field(discriminator="role"),
]


# --- 工具定义与对话上下文 ---


class ToolDef(BaseModel):
    """统一函数工具定义。"""

    name: str
    description: str
    parameters: dict[str, Any] = Field(default_factory=lambda: {"type": "object", "properties": {}})
    strict: bool = False


class LLMContext(BaseModel):
    """单次 LLM 调用所需的完整上下文。"""

    system_prompt: str = ""
    messages: list[Message] = Field(default_factory=list)
    tools: list[ToolDef] = Field(default_factory=list)


# --- 协议兼容配置 Schema（对应 providers.compat_json） ---


class OpenAICompletionsCompat(BaseModel):
    """OpenAI Chat Completions 兼容开关配置，None 字段由自动探测逻辑补全。"""

    model_config = ConfigDict(extra="ignore")

    # 规格书第 5.2 节核心 6 项开关
    supports_developer_role: bool | None = None
    supports_reasoning_effort: bool | None = None
    supports_stream_usage: bool = True
    max_tokens_field: Literal["max_completion_tokens", "max_tokens"] | None = None
    tool_call_id_format: Literal["default", "openai_40", "alnum_64"] = "default"
    reasoning_content_field: str | None = None

    # 对齐 pi-ai 真实源码的高价值扩展开关
    supports_store: bool | None = None
    supports_finish_reason: bool = True
    thinking_format: (
        Literal[
            "openai",
            "openrouter",
            "deepseek",
            "zai",
            "qwen",
            "qwen-chat-template",
            "together",
            "chat-template",
            "string-thinking",
        ]
        | None
    ) = None
    thinking_token_budget_field: (
        Literal["thinking_token_budget", "thinking_budget", "thinking_budget_tokens"] | None
    ) = None
    chat_template_kwargs: dict[str, Any] | None = None
    requires_tool_result_name: bool = False
    requires_assistant_after_tool_result: bool = False
    requires_non_null_assistant_content: bool = False
    requires_tools_with_tool_history: bool = False
    requires_thinking_as_text: bool = False
    requires_reasoning_content_on_assistant: bool | None = None
    cache_control_format: Literal["anthropic"] | None = None
    prompt_cache_key_mode: Literal["auto", "enabled", "disabled"] = "auto"
    supports_long_cache_retention: bool | None = None
    send_session_affinity_headers: bool | None = None
    session_affinity_format: Literal["openai", "openai-nosession", "openrouter"] | None = None
    supports_strict_mode: bool = False
    zai_tool_stream: bool = False
    prefer_long_cache: bool = False
    cache_read_price_per_m: float | None = None
    cache_write_price_per_m: float | None = None
    openrouter_routing: dict[str, Any] | None = None
    vllm_priority: int | None = None
    extra_body: dict[str, Any] | None = None


class OpenAIResponsesCompat(BaseModel):
    """OpenAI Responses 协议兼容开关配置。"""

    model_config = ConfigDict(extra="ignore")

    supports_store: bool = True
    supports_developer_role: bool = True
    supports_long_cache_retention: bool = True
    supports_explicit_prompt_cache_mode: bool = False
    supports_mid_convo_effort: bool = False
    send_reasoning_effort_none: bool = False
    prefer_long_cache: bool = False
    cache_read_price_per_m: float | None = None
    cache_write_price_per_m: float | None = None
    extra_body: dict[str, Any] | None = None


class AnthropicCompat(BaseModel):
    """Anthropic Messages 协议兼容开关配置。"""

    model_config = ConfigDict(extra="ignore")

    supports_cache_control_on_tools: bool = True
    supports_long_cache_retention: bool = True
    supports_temperature: bool = True
    force_adaptive_thinking: bool = False
    send_thinking_disabled: bool = False
    allow_empty_signature: bool = False
    supports_eager_tool_input_streaming: bool = False
    interleaved_thinking: bool = True
    supports_native_json_schema: bool = False
    prefer_long_cache: bool = False
    anthropic_version: str = "2023-06-01"
    cache_read_price_per_m: float | None = None
    cache_write_price_per_m: float | None = None
    extra_body: dict[str, Any] | None = None


class GoogleGenAICompat(BaseModel):
    """Google GenAI (Gemini) 协议兼容开关配置。"""

    model_config = ConfigDict(extra="ignore")

    supports_strict_mode: bool = False
    supports_thinking_level: bool | None = None
    supports_multimodal_function_response: bool | None = None
    requires_tool_call_id: bool | None = None
    prefer_long_cache: bool = False
    cache_read_price_per_m: float | None = None
    cache_write_price_per_m: float | None = None
    extra_body: dict[str, Any] | None = None


# --- 供应商、模型与槽位配置（与 SQLite 表解耦映射） ---


class ProviderConfig(BaseModel):
    """LLM 供应商运行配置，与 providers 表字段一一对齐。"""

    model_config = ConfigDict(extra="ignore")

    id: str
    display_name: str = ""
    api_type: ApiType
    base_url: str
    api_key_enc: str = ""
    api_key: str | None = None  # 运行态解析后的明文密钥，不落库
    extra_headers: dict[str, str | None] = Field(default_factory=dict)
    compat_json: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True


class ModelConfig(BaseModel):
    """模型配置，与 models 表字段一一对齐。"""

    model_config = ConfigDict(extra="ignore")

    id: str  # 格式 "provider_id/model_name"
    provider_id: str
    model_name: str
    context_window: int = Field(default=128000, gt=0)
    max_output_tokens: int = Field(default=8192, gt=0)
    supports_vision: bool = False
    supports_reasoning: bool = False
    default_thinking_level: ThinkingLevel = "high"
    cache_retention: CacheRetention = "auto"
    json_output_mode: JsonOutputMode = "auto"
    input_price_per_m: float = 0.0
    output_price_per_m: float = 0.0


class ModelSlotConfig(BaseModel):
    """模型槽位配置，与 model_slots 表字段一一对齐。"""

    model_config = ConfigDict(extra="ignore")

    scope_id: str  # "__global__" 或具体 card_id
    slot_name: SlotName
    model_id: str
    temperature: float = 0.8
    thinking_level: OptionalThinkingLevel = None  # None 时继承模型默认档位


class ResolvedSlot(BaseModel):
    """槽位解析结果，包含完整供应商、模型以及继承后的最终思考档位与温度。"""

    scope_id: str
    slot_name: SlotName
    provider: ProviderConfig
    model: ModelConfig
    temperature: float
    thinking_level: ThinkingLevel


# --- 单次流式调用参数 ---


# LLM 单次流式/补全请求默认超时时间（秒），兼顾深度思考与慢速模型
DEFAULT_LLM_TIMEOUT_SECONDS = 300.0


class StreamOptions(BaseModel):
    """单次 LLM 流式调用的可选运行参数。"""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    temperature: float | None = None
    top_p: float | None = None
    frequency_penalty: float | None = None
    presence_penalty: float | None = None
    max_tokens: int | None = None
    thinking_level: OptionalThinkingLevel = None
    thinking_budget_tokens: int | None = None
    cache_retention: CacheRetention | None = None
    session_id: str | None = None
    headers: dict[str, str | None] = Field(default_factory=dict)
    json_schema: dict[str, Any] | None = None
    json_schema_name: str = "structured_output"
    json_output_mode_override: JsonOutputMode | None = None
    tool_choice: str | dict[str, Any] | None = None
    reasoning_summary: str | None = None
    prompt_agent: SlotName | None = None
    apply_pinned_prompt: bool | None = None
    abort_event: asyncio.Event | None = None
    timeout: float = DEFAULT_LLM_TIMEOUT_SECONDS
    max_retries: int = 2


# --- 严格无 O(n^2) 膨胀的增量流式事件（共 12 种，绝不附带 partial） ---


class StreamStartEvent(BaseModel):
    """流开始事件。"""

    type: Literal["start"] = "start"


class ThinkingStartEvent(BaseModel):
    """思考块开始事件。"""

    type: Literal["thinking_start"] = "thinking_start"
    content_index: int


class ThinkingDeltaEvent(BaseModel):
    """思考块增量文本事件，仅携带本次新增片段。"""

    type: Literal["thinking_delta"] = "thinking_delta"
    content_index: int
    delta: str


class ThinkingEndEvent(BaseModel):
    """思考块结束事件。"""

    type: Literal["thinking_end"] = "thinking_end"
    content_index: int


class TextStartEvent(BaseModel):
    """正文文本块开始事件。"""

    type: Literal["text_start"] = "text_start"
    content_index: int


class TextDeltaEvent(BaseModel):
    """正文文本块增量事件，仅携带本次新增片段。"""

    type: Literal["text_delta"] = "text_delta"
    content_index: int
    delta: str


class TextEndEvent(BaseModel):
    """正文文本块结束事件。"""

    type: Literal["text_end"] = "text_end"
    content_index: int


class ToolCallStartEvent(BaseModel):
    """工具调用块开始事件。"""

    type: Literal["toolcall_start"] = "toolcall_start"
    content_index: int
    id: str
    name: str


class ToolCallDeltaEvent(BaseModel):
    """工具调用参数增量事件，仅透传原始 JSON 字符串增量片段。"""

    type: Literal["toolcall_delta"] = "toolcall_delta"
    content_index: int
    delta: str


class ToolCallEndEvent(BaseModel):
    """工具调用块结束事件，携带一次权威解析完成的 ToolCallBlock。"""

    type: Literal["toolcall_end"] = "toolcall_end"
    content_index: int
    tool_call: ToolCallBlock


class StreamDoneEvent(BaseModel):
    """流正常完成终态事件，一次性交付完整聚合的 AssistantMessage 与 Usage。"""

    type: Literal["done"] = "done"
    stop_reason: Literal["stop", "length", "tool_use"]
    message: AssistantMessage
    usage: Usage


class StreamErrorEvent(BaseModel):
    """流异常或中断终态事件，message 保留中断前已生成的文本与思考块供落库。"""

    type: Literal["error"] = "error"
    stop_reason: Literal["error", "aborted"]
    error_message: str
    message: AssistantMessage


StreamEvent = Annotated[
    StreamStartEvent
    | ThinkingStartEvent
    | ThinkingDeltaEvent
    | ThinkingEndEvent
    | TextStartEvent
    | TextDeltaEvent
    | TextEndEvent
    | ToolCallStartEvent
    | ToolCallDeltaEvent
    | ToolCallEndEvent
    | StreamDoneEvent
    | StreamErrorEvent,
    Field(discriminator="type"),
]
