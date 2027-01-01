"""数据库领域模型与配置 Schema 定义。"""

from __future__ import annotations

import os
import re
import time
import uuid
from typing import Any, Literal

from croniter import croniter
from pydantic import BaseModel, Field, field_validator, model_validator

from app.llm.st_preset_parser import (
    CardStylePresetOverrides as CardStylePresetOverrides,
)
from app.llm.st_preset_parser import (
    StylePresetMode as StylePresetMode,
)
from app.llm.st_preset_parser import (
    StylePresetRecord as StylePresetRecord,
)
from app.llm.types import OptionalThinkingLevel as OptionalThinkingLevel
from app.llm.types import ThinkingLevel as ThinkingLevel
from app.narrative import NarrativeMode as NarrativeMode
from app.narrative import RoleContract, RoleSnapshot

_HH_MM_RE = re.compile(r"^(?:[01]\d|2[0-3]):[0-5]\d$")

ApiType = Literal[
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
    "google-genai",
]
SlotName = Literal["main", "back", "memory", "compact", "heartbeat", "state", "player", "architect"]
CacheRetention = Literal["none", "short", "long", "auto"]
JsonOutputMode = Literal["auto", "json_schema", "json_object", "tool_forcing", "prompt"]
TurnOrigin = Literal["user", "proactive"]
DirectorTier = Literal["PASS", "VIBE", "NUDGE", "STATE_SHIFT"]
TurnStatus = Literal["running", "completed", "aborted", "error"]
JobType = Literal["heartbeat", "dream", "memory_extract", "compact"]
JobStatus = Literal["pending", "running", "done", "cancelled", "failed"]
MediaStatus = Literal["pending", "ready", "failed"]
FtsScope = Literal["back_worldbook", "main_worldbook", "back_memory", "main_memory"]
ArchitectMode = Literal["import_st", "from_scratch", "refactor"]
ArchitectStage = Literal[1, 2, 3, 4]
ArchitectStatus = Literal["drafting", "committed"]
ArchitectSourceType = Literal["converted", "ai_supplemented", "manual", "existing"]
ArchitectReviewStatus = Literal["pending", "approved"]
SyncEventType = Literal[
    "turn_created",
    "turn_updated",
    "turn_completed",
    "rewound",
    "media_pending",
    "media_ready",
    "card_updated",
    "state_updated",
]


def now_ts() -> int:
    """返回当前 Unix 时间戳（整数秒）。"""
    return int(time.time())


def new_uuid7() -> str:
    """生成符合 RFC 9562 规范的 UUIDv7 字符串（按毫秒时间有序递增）。"""
    unix_ts_ms = int(time.time() * 1000) & 0xFFFFFFFFFFFF
    rand_bytes = os.urandom(10)
    rand_a = int.from_bytes(rand_bytes[:2], "big") & 0x0FFF
    rand_b = int.from_bytes(rand_bytes[2:], "big") & 0x3FFFFFFFFFFFFFFF

    uuid_int = (
        (unix_ts_ms << 80)
        | (0x7 << 76)
        | (rand_a << 64)
        | (0b10 << 62)
        | rand_b
    )
    return str(uuid.UUID(int=uuid_int))


# --- 角色卡嵌套配置模型 ---


PacingStyle = Literal["slice_of_life", "slow_burn", "balanced", "fast_paced"]
StateWatchOp = Literal["changed", "eq", "neq", "lte", "gte", "contains"]


class StateWatchRule(BaseModel):
    """状态驱动导演触发规则（零 LLM 成本、100% 确定性边沿触发）。"""

    field: str = Field(min_length=1, max_length=64)
    op: StateWatchOp = "changed"
    value: Any = None
    hint: str = Field(default="", max_length=240)

    @model_validator(mode="before")
    @classmethod
    def _accept_note_alias(cls, data: Any) -> Any:
        """兼容构建师或手写 YAML 中将 hint 写作 note 的常见习惯。"""
        if isinstance(data, dict) and not data.get("hint") and data.get("note"):
            copied = dict(data)
            copied["hint"] = str(copied["note"]).strip()[:240]
            return copied
        return data


class TriggerConfig(BaseModel):
    """BackAgent 强确定性触发器配置（支持状态变化触发、事件冷却门禁与节奏档位）。"""

    mode: Literal["fixed", "random"] = "fixed"
    min_turns: int = Field(default=3, ge=1)
    max_turns: int = Field(default=5, ge=1)
    pacing_style: PacingStyle = "balanced"
    min_event_cooldown: int = Field(default=2, ge=0, le=20)
    keywords: list[str] = Field(default_factory=list)
    regexes: list[str] = Field(default_factory=list)
    state_watch_fields: list[str] = Field(default_factory=list)
    watch_rules: list[StateWatchRule] = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate_turn_bounds(self) -> TriggerConfig:
        """确保随机模式下 min_turns <= max_turns。"""
        if self.mode == "random" and self.max_turns < self.min_turns:
            raise ValueError("随机触发模式下 max_turns 必须大于或等于 min_turns")
        return self


class HeartbeatConfig(BaseModel):
    """Heartbeat 主动消息配置（含勿扰时段与连续未读熔断）。"""

    enabled: bool = False
    min_idle_min: int = Field(default=60, ge=1)
    max_idle_min: int = Field(default=240, ge=1)
    quiet_start: str = Field(default="23:00", description="勿扰开始时间 HH:MM")
    quiet_end: str = Field(default="08:00", description="勿扰结束时间 HH:MM")
    max_unread: int = Field(default=2, ge=1, description="连续未读主动消息熔断阈值")
    allow_image: bool = False

    @field_validator("quiet_start", "quiet_end")
    @classmethod
    def _validate_hh_mm(cls, value: str) -> str:
        """严格校验勿扰时段为 24 小时制 HH:MM 格式。"""
        cleaned = value.strip()
        if not _HH_MM_RE.match(cleaned):
            raise ValueError(f"勿扰时间必须为 24 小时制 HH:MM 格式（00:00-23:59），收到: {value!r}")
        return cleaned

    @model_validator(mode="after")
    def _validate_idle_bounds(self) -> HeartbeatConfig:
        """确保最大空闲间隔不小于最小空闲间隔。"""
        if self.max_idle_min < self.min_idle_min:
            raise ValueError("max_idle_min 必须大于或等于 min_idle_min")
        return self


class DreamConfig(BaseModel):
    """单卡离线做梦（MemoryDreamer）调度配置。"""

    enabled: bool = True
    cron_expr: str | None = Field(default=None, description="单卡自定义 Cron 表达式，留空沿用全局默认")

    @field_validator("cron_expr")
    @classmethod
    def _validate_cron_expr(cls, value: str | None) -> str | None:
        """校验单卡自定义 Cron 表达式合法性，空白字符串归一化为 None。"""
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        if not croniter.is_valid(cleaned):
            raise ValueError(f"非法的 Cron 表达式: {value!r}")
        return cleaned


class StateConfig(BaseModel):
    """单卡状态引擎（StateAgent）启停配置。"""

    enabled: bool = True


ImageGenMode = Literal["off", "auto", "every_turn"]
ReferenceImageSource = Literal["none", "avatar", "media", "url"]


class ImageGenConfig(BaseModel):
    """单卡异步生图 MCP 自动化与画风持久化配置。"""

    mode: ImageGenMode = "auto"
    style_prompt: str = Field(default="", max_length=600)
    preferred_tool: str | None = Field(default=None, max_length=128)
    cooldown_turns: int | None = Field(default=None, ge=0, le=50)
    enforce_fallback: bool = True
    reference_image_source: ReferenceImageSource = "none"
    reference_media_id: str | None = Field(default=None, max_length=128)
    reference_image_url: str = Field(default="", max_length=2048)
    reference_image_param: str | None = Field(default=None, max_length=128)
    reference_strength: float | None = Field(default=None, ge=0.0, le=100.0)

    @field_validator("style_prompt")
    @classmethod
    def _clean_style_prompt(cls, value: str) -> str:
        """去除画风提示词首尾多余空白。"""
        return (value or "").strip()

    @field_validator("preferred_tool")
    @classmethod
    def _clean_preferred_tool(cls, value: str | None) -> str | None:
        """将空白字符串归一化为 None，表示自动选择在线生图工具。"""
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @field_validator("reference_media_id", "reference_image_param")
    @classmethod
    def _clean_optional_ref_fields(cls, value: str | None) -> str | None:
        """将参考图可选标识中的空白字符串归一化为 None。"""
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @field_validator("reference_image_url")
    @classmethod
    def _clean_reference_image_url(cls, value: str) -> str:
        """去除参考图外部链接首尾空白（安全协议与 SSRF 校验在入口边界与运行时执行）。"""
        return (value or "").strip()


def has_effective_reference_image(
    config: ImageGenConfig | None,
    *,
    avatar_media_id: str | None = None,
) -> bool:
    """判断单卡生图配置当前是否具备实际可用的固定参考图来源。"""
    if config is None:
        return False
    source = config.reference_image_source
    if source == "avatar":
        return bool((avatar_media_id or "").strip())
    if source == "media":
        return bool((config.reference_media_id or "").strip())
    if source == "url":
        return bool((config.reference_image_url or "").strip())
    return False


PlayerAssistLengthPreset = Literal["short", "medium", "long", "custom"]


class PlayerAssistConfig(BaseModel):
    """单卡玩家输入预测/代笔（输入框骰子按钮）配置。"""

    enabled: bool = False
    recent_turns_window: int = Field(default=6, ge=2, le=20)
    length_preset: PlayerAssistLengthPreset = "medium"
    min_chars: int = Field(default=120, ge=20, le=1500)
    max_chars: int = Field(default=260, ge=40, le=2000)
    style_hint: str = Field(default="", max_length=500)
    follow_player_length: bool = False

    @field_validator("style_hint")
    @classmethod
    def _clean_style_hint(cls, value: str) -> str:
        """去除帮写师风格提示首尾空白。"""
        return (value or "").strip()

    @model_validator(mode="after")
    def _validate_char_bounds(self) -> PlayerAssistConfig:
        """确保自定义篇幅区间的最大字数不小于最小字数。"""
        if self.max_chars < self.min_chars:
            raise ValueError("max_chars 必须大于或等于 min_chars")
        return self


# --- 数据库表对应领域模型 ---


class ProviderRecord(BaseModel):
    """providers 表记录模型。"""

    id: str
    display_name: str
    api_type: ApiType
    base_url: str
    api_key_enc: str
    extra_headers: dict[str, Any] = Field(default_factory=dict)
    compat_json: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True
    updated_at: int = Field(default_factory=now_ts)


class ModelRecord(BaseModel):
    """models 表记录模型。"""

    id: str  # 格式 "provider_id/model_name"
    provider_id: str
    model_name: str
    context_window: int = Field(gt=0)
    max_output_tokens: int = Field(default=8192, gt=0)
    supports_vision: bool = False
    supports_reasoning: bool = False
    default_thinking_level: ThinkingLevel = "high"
    cache_retention: CacheRetention = "auto"
    json_output_mode: JsonOutputMode = "auto"
    input_price_per_m: float = 0.0
    output_price_per_m: float = 0.0


class ModelSlotRecord(BaseModel):
    """model_slots 表记录模型。"""

    scope_id: str  # "__global__" 或具体 card_id
    slot_name: SlotName
    model_id: str
    temperature: float = 0.8
    thinking_level: OptionalThinkingLevel = None
    updated_at: int = Field(default_factory=now_ts)


class CardRecord(BaseModel):
    """cards 表记录模型。"""

    id: str
    name: str
    role_contract: RoleContract
    avatar_media_id: str | None = None
    trigger_config: TriggerConfig = Field(default_factory=TriggerConfig)
    heartbeat_config: HeartbeatConfig = Field(default_factory=HeartbeatConfig)
    dream_config: DreamConfig = Field(default_factory=DreamConfig)
    state_config: StateConfig = Field(default_factory=StateConfig)
    player_assist_config: PlayerAssistConfig = Field(default_factory=PlayerAssistConfig)
    image_gen_config: ImageGenConfig = Field(default_factory=ImageGenConfig)
    compact_ratio: float | None = Field(default=None, gt=0.0, le=1.0)
    compact_max_tokens: int | None = None
    retain_director_notes: bool = True
    use_pinned_system_prompts: bool = True
    style_preset_mode: StylePresetMode = "inherit"
    style_preset_id: str | None = None
    style_preset_overrides: CardStylePresetOverrides = Field(
        default_factory=CardStylePresetOverrides
    )
    frozen_preset_fingerprint: str = ""
    turns_since_back: int = 0
    next_back_threshold: int = 3
    unread_proactive_count: int = 0
    ui_unread_proactive_count: int = 0
    last_user_activity_at: int = 0
    last_dream_at: int = 0
    frozen_system_prompt: str | None = None
    frozen_prompt_version: int = 0
    prefix_dirty: bool = True
    created_at: int = Field(default_factory=now_ts)
    updated_at: int = Field(default_factory=now_ts)


CARD_SETTINGS = {
    'trigger_config': TriggerConfig,
    'heartbeat_config': HeartbeatConfig,
    'dream_config': DreamConfig,
    'state_config': StateConfig,
    'player_assist_config': PlayerAssistConfig,
    'image_gen_config': ImageGenConfig,
}


def parse_optional_bool(value: Any, *, default: bool = True) -> bool:
    """严格解析 YAML/配置中的可选布尔值，避免 bool('false') 误判为 True。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in ("true", "1", "yes", "on"):
            return True
        if lowered in ("false", "0", "no", "off"):
            return False
    return default


def card_settings_from_yaml(meta: dict[str, Any], previous: CardRecord | None = None) -> dict[str, Any]:
    """同一份配置在导入、改造、工作区编辑及回档时使用同一个解析器；旧文件省略的配置不清空。"""
    settings = {}
    for name, model in CARD_SETTINGS.items():
        if name in meta:
            settings[name] = model.model_validate(meta[name])
        elif previous is None:
            settings[name] = model()
    return settings


class TurnRecord(BaseModel):
    """turns 表记录模型。"""

    id: str = Field(default_factory=new_uuid7)
    card_id: str
    turn_index: int
    origin: TurnOrigin = "user"
    user_content: list[dict[str, Any]] = Field(default_factory=list)
    director_tier: DirectorTier | None = None
    director_note: str | None = None
    assistant_content: list[dict[str, Any]] | None = None
    tool_trace: list[dict[str, Any]] = Field(default_factory=list)
    pre_turn_commit: str
    post_back_commit: str
    post_turn_commit: str
    status: TurnStatus = "running"
    is_compacted: bool = False
    model_used_main: str | None = None
    api_type_used_main: ApiType | None = None
    model_used_back: str | None = None
    usage: dict[str, Any] = Field(default_factory=dict)
    state_patches: list[dict[str, Any]] = Field(default_factory=list)
    role_snapshot: RoleSnapshot | None = None
    variants: list[dict[str, Any]] = Field(default_factory=list)
    active_variant_index: int = 0
    created_at: int = Field(default_factory=now_ts)


class CompactionRecord(BaseModel):
    """compactions 表记录模型。"""

    id: str = Field(default_factory=new_uuid7)
    card_id: str
    from_turn_index: int
    to_turn_index: int
    summary_text: str
    token_estimate: int
    importance: int = Field(default=50, ge=1, le=100)
    variants: dict[str, str] = Field(default_factory=dict)
    created_at: int = Field(default_factory=now_ts)


class ScheduledJobRecord(BaseModel):
    """scheduled_jobs 表记录模型。"""

    id: str = Field(default_factory=new_uuid7)
    card_id: str | None = None
    job_type: JobType
    run_at: int
    cron_expr: str | None = None
    status: JobStatus = "pending"
    payload: dict[str, Any] = Field(default_factory=dict)
    last_error: str | None = None
    updated_at: int = Field(default_factory=now_ts)


class MediaAssetRecord(BaseModel):
    """media_assets 表记录模型。"""

    id: str = Field(default_factory=new_uuid7)
    card_id: str
    turn_id: str | None = None
    mime_type: str
    rel_path: str
    prompt_used: str | None = None
    status: MediaStatus = "pending"
    created_at: int = Field(default_factory=now_ts)


class FtsDocHit(BaseModel):
    """FTS5 全文检索命中结果。"""

    card_id: str
    scope: FtsScope
    rel_path: str
    title: str
    keywords: str
    content: str
    score: float = 0.0
    entity_match: bool = False


class SyncEventRecord(BaseModel):
    """sync_events 表记录模型。"""

    seq_id: int
    card_id: str | None = None
    event_type: str
    payload: dict[str, Any] = Field(default_factory=dict)
    created_at: int


class ArchitectSessionRecord(BaseModel):
    """architect_sessions 表记录模型（全局单活跃构建师草稿会话）。"""

    id: str = Field(default_factory=new_uuid7)
    mode: ArchitectMode
    revision: int = Field(default=1, ge=1)
    target_card_id: str | None = None
    base_commit_sha: str | None = None
    stage: ArchitectStage = 1
    status: ArchitectStatus = "drafting"
    model_id: str | None = None
    player_name: str | None = None
    gallery_item_id: str | None = None
    raw_source: dict[str, Any] = Field(default_factory=dict)
    avatar_temp_path: str | None = None
    greetings: list[dict[str, Any]] = Field(default_factory=list)
    selected_greeting: str | None = None
    messages: list[dict[str, Any]] = Field(default_factory=list)
    blueprint: dict[str, Any] = Field(default_factory=dict)
    pending_manual_edits: list[dict[str, Any]] = Field(default_factory=list)
    has_dirty_changes: bool = False
    updated_at: int = Field(default_factory=now_ts)


class ArchitectDraftFileRecord(BaseModel):
    """architect_draft_files 表记录模型（虚拟草稿区单文件记录）。"""

    session_id: str
    rel_path: str
    base_content: str | None = None
    draft_content: str = ""
    source_type: ArchitectSourceType = "ai_supplemented"
    review_status: ArchitectReviewStatus = "pending"
    is_locked: bool = False
    is_deleted: bool = False
    summary: str = ""
    updated_at: int = Field(default_factory=now_ts)


class STCardGalleryRecord(BaseModel):
    """st_card_gallery 表记录模型（上传的原始酒馆角色卡画廊归档）。"""

    id: str = Field(default_factory=new_uuid7)
    card_id: str | None = None
    card_name: str
    creator: str = ""
    character_version: str = ""
    card_spec: str = ""
    source_format: str = "png"
    original_filename: str
    stored_rel_path: str
    mime_type: str = "image/png"
    file_size: int = 0
    sha256: str = ""
    tags: list[str] = Field(default_factory=list)
    scenario: str = ""
    creator_notes: str = ""
    greetings_count: int = 0
    worldbook_count: int = 0
    has_cover_image: bool = False
    metadata: dict[str, Any] = Field(default_factory=dict)
    created_at: int = Field(default_factory=now_ts)
    updated_at: int = Field(default_factory=now_ts)
