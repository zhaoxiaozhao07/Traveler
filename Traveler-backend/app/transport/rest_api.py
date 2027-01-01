"""REST API（/api/v1）与 WebSocket（/ws）路由定义层。"""

from __future__ import annotations

import asyncio
import hmac
import inspect
import json
import logging
import re
import socket
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote, urlencode

import yaml
from croniter import croniter
from cryptography.fernet import InvalidToken
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    Header,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    WebSocket,
    status,
)
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, ValidationError

from app.architect.service import (
    ArchitectConflictError,
    ArchitectLockedError,
    ArchitectNotFoundError,
    ArchitectValidationError,
)
from app.architect.st_parser import MAX_ST_UPLOAD_BYTES
from app.architect.tools import validate_draft_content, validate_draft_rel_path
from app.backup import (
    MAX_BACKUP_UPLOAD_BYTES,
    export_card_turns,
    export_card_zip,
    export_full_backup_zip,
    import_card_zip,
    import_full_backup_zip,
)
from app.db.models import (
    CARD_SETTINGS,
    ApiType,
    ArchitectMode,
    ArchitectReviewStatus,
    CacheRetention,
    CardRecord,
    CardStylePresetOverrides,
    DreamConfig,
    HeartbeatConfig,
    ImageGenConfig,
    JobStatus,
    JobType,
    JsonOutputMode,
    ModelRecord,
    ModelSlotRecord,
    OptionalThinkingLevel,
    PlayerAssistConfig,
    PlayerAssistLengthPreset,
    ProviderRecord,
    SlotName,
    StateConfig,
    STCardGalleryRecord,
    StylePresetMode,
    StylePresetRecord,
    ThinkingLevel,
    TriggerConfig,
    TurnRecord,
    card_settings_from_yaml,
    now_ts,
)
from app.engine.context_assembler import ensure_frozen_system_prompt, estimate_tokens
from app.engine.orchestrator import (
    CardLockTimeoutError,
    CardNotFoundError,
    OrchestratorError,
    TurnNotFoundError,
    _validate_card_id,
)
from app.engine.player_predictor import (
    PlayerPredictorError,
    PlayerPredictorExecutor,
)
from app.engine.trigger import (
    MAX_TRIGGER_REGEX_LENGTH,
    is_safe_trigger_regex,
    sample_next_threshold,
)
from app.llm.registry import (
    AGENT_PINNED_SYSTEM_PROMPTS_SETTING_KEY,
    ApiKeyResolutionError,
    LLMRegistryError,
    SlotResolutionError,
    encrypt_api_key,
    normalize_pinned_system_prompts,
)
from app.llm.st_preset_parser import (
    MAX_ST_PRESET_BYTES,
    STPresetParseError,
    StylePresetPolicy,
    StylePresetPromptItem,
    StylePresetRegexRule,
    StylePresetSampling,
    parse_sillytavern_preset,
)
from app.llm.types import ALL_SLOT_NAMES, ProviderConfig
from app.narrative import RoleContract
from app.sandbox.mcp_hub import MCPServerConfig
from app.sandbox.skill_loader import (
    SkillPathViolationError,
    delete_skill_dir,
    discover_skills,
    import_skill_files,
    read_skill_detail,
    sync_shared_symlinks,
    validate_skill_dir,
)
from app.sandbox.vfs import (
    AgentRole,
    CardVFS,
    VFSPathViolationError,
    VFSReadOnlyError,
    VFSThreatDetectedError,
)
from app.state.schema import (
    StateSchema,
    _coerce_field_value,
    build_initial_state_current,
    filter_state_for_view,
    load_card_state_current,
    load_card_state_schema,
    save_card_state_current,
    save_card_state_schema,
    validate_owner_migration,
    validate_role_bindings,
)
from app.transport.relay_identity import (
    build_relay_ws_url,
    normalize_relay_endpoint,
    save_relay_runtime_config,
)
from app.transport.ws_manager import ChannelSessionHandler, FastAPIWebSocketChannel
from app.workers.media_worker import validate_reference_image_url_static

logger = logging.getLogger(__name__)

# 媒体上传最大体积上限（20MB）与分块读取尺寸
MAX_MEDIA_UPLOAD_BYTES = 20 * 1024 * 1024
_UPLOAD_READ_CHUNK_BYTES = 256 * 1024

# 允许的环境变量名正则
_ENV_VAR_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

# 允许的图片声明 MIME 白名单
_ALLOWED_IMAGE_DECLARED_MIMES: frozenset[str] = frozenset(
    {
        "image/png",
        "image/jpeg",
        "image/jpg",
        "image/webp",
        "image/gif",
    }
)


# =============================================================================
# 请求与响应 Schema
# =============================================================================


class CardConfigPatchRequest(BaseModel):
    """局部更新角色卡配置的请求体（支持嵌套配置局部合并、player_brief 更新与 compact_ratio=null 恢复继承）。"""

    name: str | None = None
    player_name: str | None = None
    player_brief: str | None = None
    narrative_mode: Literal["first_person", "third_person_limited", "third_person_ensemble"] | None = None
    role_contract: RoleContract | None = None
    avatar_media_id: str | None = None
    trigger_config: dict[str, Any] | None = None
    heartbeat_config: dict[str, Any] | None = None
    dream_config: dict[str, Any] | None = None
    state_config: dict[str, Any] | None = None
    player_assist_config: dict[str, Any] | None = None
    image_gen_config: dict[str, Any] | None = None
    compact_ratio: float | None = Field(default=None, gt=0.0, le=1.0)
    compact_max_tokens: int | None = Field(default=None, ge=1000)
    retain_director_notes: bool | None = None
    use_pinned_system_prompts: bool | None = None
    style_preset_mode: StylePresetMode | None = None
    style_preset_id: str | None = None
    style_preset_overrides: dict[str, Any] | None = None


class SelectCardGreetingRequest(BaseModel):
    """未首聊状态下切换多开局的请求体。"""

    index: int = Field(ge=0)


class RuntimeSettingsPatchRequest(BaseModel):
    """局部更新全局运行策略配置的请求体。"""

    default_dream_cron: str | None = None
    default_compact_ratio: float | None = Field(default=None, gt=0.0, le=1.0)
    fts_recall_max_tokens: int | None = Field(default=None, ge=800, le=12000)
    llm_timeout_seconds: int | None = Field(default=None, ge=30, le=1800)
    state_agent_timeout_seconds: int | None = Field(default=None, ge=15, le=600)
    default_style_preset_id: str | None = None


class StylePresetPatchRequest(BaseModel):
    """局部更新文风预设名称、条目开关、内容、策略、采样与正则配置的请求体。"""

    name: str | None = Field(default=None, max_length=120)
    description: str | None = Field(default=None, max_length=500)
    prompts: list[dict[str, Any]] | None = None
    toggle_map: dict[str, bool] | None = None
    content_map: dict[str, str] | None = None
    slot_override_map: dict[str, Literal["auto", "pre_char", "post_char", "post_history"]] | None = None
    apply_profile: Literal["default", "lite"] | None = None
    sampling: dict[str, Any] | None = None
    policy: dict[str, Any] | None = None
    regex_rules: list[dict[str, Any]] | None = None


class AgentPinnedPromptsPatchRequest(BaseModel):
    """更新各 Agent 置顶系统提示词的请求体。"""

    prompts: dict[SlotName, str] | None = None
    apply_to_all: str | None = None


class FileWriteRequest(BaseModel):
    """写入角色卡工作区文件的请求体。"""

    content: str


class TurnEditRequest(BaseModel):
    """直接编辑指定轮次 AI 回复正文的请求体。"""

    text: str = Field(min_length=1, max_length=200_000)


class StatePatchManualRequest(BaseModel):
    """导演调试视角下手动修正或重置结构化运行态数值的请求体。"""

    values: dict[str, Any] | None = None
    reset: bool = False
    reason: str = Field(default="导演手动修正状态", max_length=120)


class SubmitTurnRequest(BaseModel):
    """提交新一轮用户发言（或免输入继续剧情）的请求体。"""

    content: str | list[dict[str, Any]] = ""
    force_director: bool = False
    hint: str | None = None
    continue_scene: bool = False


class PredictPlayerInputRequest(BaseModel):
    """玩家视角输入预测/草稿扩写请求体（支持传入 request_id 开启 WS 瞬态流式吐字）。"""

    draft_hint: str | None = Field(default=None, max_length=2000)
    exclude_previous: str | None = Field(default=None, max_length=4000)
    length_preset: PlayerAssistLengthPreset | None = None
    min_chars: int | None = Field(default=None, ge=20, le=1500)
    max_chars: int | None = Field(default=None, ge=40, le=2000)
    request_id: str | None = Field(default=None, max_length=128)


class SelectTurnVariantRequest(BaseModel):
    """切换最新轮重生成候选版本的请求体。"""

    index: int = Field(ge=0)


class RegenerateRequest(BaseModel):
    """多模式重生成请求体（支持 main_only / full_turn / state_only）。"""

    mode: Literal["main_only", "full_turn", "state_only"] = "main_only"
    hint: str | None = None


class RewindRequest(BaseModel):
    """回退到第 K 轮的请求体（允许 0 表示回退到首轮开始前）。"""

    target_turn_index: int = Field(ge=0)


class ProviderCreateRequest(BaseModel):
    """新增供应商配置请求体。"""

    id: str = Field(min_length=1, max_length=64)
    display_name: str = Field(min_length=1)
    api_type: ApiType
    base_url: str = Field(min_length=1)
    api_key: str = Field(
        description="支持原始密钥（自动 Fernet 加密落库）、env:VAR_NAME 环境变量引用或合法 enc:... 密文，禁止 plain: 明文入库"
    )
    extra_headers: dict[str, str | None] = Field(default_factory=dict)
    compat_json: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True


class ProviderPatchRequest(BaseModel):
    """局部更新供应商配置请求体。"""

    display_name: str | None = None
    api_type: ApiType | None = None
    base_url: str | None = None
    api_key: str | None = None
    extra_headers: dict[str, str | None] | None = None
    compat_json: dict[str, Any] | None = None
    enabled: bool | None = None


class ModelCreateRequest(BaseModel):
    """注册模型请求体。"""

    id: str | None = None  # 省略时自动按 provider_id/model_name 拼装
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


class ModelPatchRequest(BaseModel):
    """局部更新模型参数请求体。"""

    context_window: int | None = Field(default=None, gt=0)
    max_output_tokens: int | None = Field(default=None, gt=0)
    supports_vision: bool | None = None
    supports_reasoning: bool | None = None
    default_thinking_level: ThinkingLevel | None = None
    cache_retention: CacheRetention | None = None
    json_output_mode: JsonOutputMode | None = None
    input_price_per_m: float | None = None
    output_price_per_m: float | None = None


class ProbeJsonRequest(BaseModel):
    """配置模型前预检强化 JSON 输出能力的请求体。"""

    model_name: str = Field(min_length=1)


class ModelBatchCreateRequest(BaseModel):
    """批量注册上游拉取模型的请求体。"""

    models: list[ModelCreateRequest] = Field(min_length=1)


class ModelSlotItemRequest(BaseModel):
    """单条槽位配置项。"""

    slot_name: SlotName
    model_id: str | None = Field(default=None, description="传 null 表示删除该作用域下该槽位覆写")
    temperature: float = 0.8
    thinking_level: OptionalThinkingLevel = None


class ModelSlotsPutRequest(BaseModel):
    """批量或单条设置某作用域（__global__ 或 card_id）的模型槽位。"""

    slots: list[ModelSlotItemRequest]


class ArchitectStartRequest(BaseModel):
    """开启构建师草稿会话的 JSON 请求体（亦支持 multipart/form-data 上传文件）。"""

    mode: ArchitectMode
    card_id: str | None = None
    force: bool = False
    model_id: str | None = None
    player_name: str | None = None
    initial_idea: str | None = None


class ArchitectPatchRequest(BaseModel):
    """更新构建师会话属性的 JSON 请求体（支持显式传 null 清除模型或开场白）。"""

    model_id: str | None = None
    player_name: str | None = None
    stage: int | None = Field(default=None, ge=1, le=4)
    selected_greeting: str | None = None
    selected_greeting_index: int | None = None
    greetings: list[dict[str, Any]] | None = None
    state_enabled: bool | None = None


class ArchitectChatRequest(BaseModel):
    """向构建师发送对话消息的请求体。"""

    message: str = ""
    model_id: str | None = None
    stage: int | None = Field(default=None, ge=1, le=4)
    auto_trigger: bool = False


class ArchitectDraftFilePutRequest(BaseModel):
    """用户手动编辑虚拟草稿文件、确认审核、解锁或切换世界书解封的请求体。"""

    content: str | None = None
    review_status: ArchitectReviewStatus | None = None
    is_locked: bool | None = None
    unlock_confirm: bool = False
    is_deleted: bool | None = None
    worldbook_unlock_to_main: bool | None = None
    summary: str | None = None


class ArchitectCommitRequest(BaseModel):
    """执行构建师虚拟草稿原子落盘的请求体。"""

    force: bool = False
    reset_state_values: bool = False
    card_id: str | None = None
    state_enabled: bool | None = None


class RelayConfigPatchRequest(BaseModel):
    """局部更新 Relay 中转运行配置的请求体。"""

    enabled: bool | None = None
    endpoint: str | None = None
    use_tls: bool | None = None
    server_id: str | None = None
    require_protected_mode: bool | None = None
    auth_secret: str | None = Field(
        default=None,
        description="连接私有 Traveler-relay 的可选接入密钥（传空串表示清除，不传或 null 保持不变）",
    )


class RelayRotateIdentityRequest(BaseModel):
    """轮换 Relay 静态身份与 X25519 密钥对的请求体。"""

    rotate_server_id: bool = True
    rotate_keypair: bool = True


# =============================================================================
# 鉴权与辅助工具
# =============================================================================


def _get_runtime(request: Request) -> Any:
    runtime = getattr(request.app.state, "runtime", None)
    if runtime is None:
        raise HTTPException(status_code=503, detail="后端运行时尚未就绪")
    return runtime


def _verify_auth(
    request: Request,
    authorization: str | None = Header(default=None),
    x_auth_token: str | None = Header(default=None),
    token: str | None = Query(default=None),
) -> None:
    """校验全局令牌；若未配置 RP_AUTH_TOKEN 则允许本地开发免鉴权访问。"""
    runtime = _get_runtime(request)
    expected = (runtime.settings.auth_token or "").strip()
    if not expected:
        return

    provided = ""
    if authorization and authorization.lower().startswith("bearer "):
        provided = authorization[7:].strip()
    elif x_auth_token:
        provided = x_auth_token.strip()
    elif token:
        provided = token.strip()

    if not hmac.compare_digest(provided, expected):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="鉴权令牌无效或缺失")


def _encode_api_key_for_storage(raw_key: str, runtime: Any) -> str:
    """将请求传入的 api_key 规范化为安全落库格式：禁止 plain: 明文入库，校验 env:/enc: 合法性，其余自动 Fernet 加密。"""
    val = (raw_key or "").strip()
    if not val:
        raise HTTPException(status_code=400, detail="api_key 不能为空")

    lowered = val.lower()
    if lowered.startswith("plain:"):
        raise HTTPException(
            status_code=400,
            detail="禁止通过接口传入 plain: 明文前缀落库，请直接传入密钥（将自动加密存储）或使用 env:VAR_NAME 引用",
        )

    if val.startswith("env:"):
        var_name = val[4:].strip()
        if not var_name or not _ENV_VAR_NAME_RE.match(var_name):
            raise HTTPException(status_code=400, detail=f"非法的环境变量引用格式: {val!r}")
        return f"env:{var_name}"

    fernet = runtime.settings.get_fernet()
    if val.startswith("enc:"):
        token_str = val[4:].strip()
        if not token_str:
            raise HTTPException(status_code=400, detail="enc: 密文内容不能为空")
        try:
            decrypted = fernet.decrypt(token_str.encode("utf-8")).decode("utf-8")
        except (InvalidToken, UnicodeDecodeError, ValueError) as exc:
            raise HTTPException(
                status_code=400,
                detail="无效的 enc: 密文格式或与当前主密钥不匹配",
            ) from exc
        if not decrypted.strip():
            raise HTTPException(status_code=400, detail="enc: 解密后的密钥内容为空")
        return f"enc:{token_str}"

    return f"enc:{encrypt_api_key(val, fernet)}"


def _validate_provider_candidate(record: ProviderRecord) -> ProviderRecord:
    """在写入数据库前使用 ProviderConfig 执行严格预校验，杜绝毒数据入库破坏热重载。"""
    base_url = (record.base_url or "").strip()
    if not base_url or not base_url.lower().startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="供应商 base_url 必须为合法的 http:// 或 https:// 地址")

    cleaned_headers: dict[str, str | None] = {}
    for k, v in (record.extra_headers or {}).items():
        if not isinstance(k, str) or not k.strip() or "\r" in k or "\n" in k:
            raise HTTPException(status_code=400, detail=f"extra_headers 包含非法请求头名称: {k!r}")
        if v is not None:
            if not isinstance(v, str) or "\r" in v or "\n" in v:
                raise HTTPException(status_code=400, detail=f"extra_headers[{k!r}] 必须为不含换行符的字符串或 null")
        cleaned_headers[k] = v

    candidate = record.model_copy(
        update={
            "display_name": record.display_name.strip() or record.id,
            "base_url": base_url,
            "extra_headers": cleaned_headers,
        }
    )
    try:
        ProviderConfig.model_validate(candidate.model_dump())
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail=f"供应商配置校验失败: {exc}") from exc
    return candidate


def _validate_trigger_regexes(regexes: list[str]) -> None:
    """在 API 写入层校验触发器正则的长度上限、静态 ReDoS 安全性与正则可编译性。"""
    for idx, pattern in enumerate(regexes):
        if not isinstance(pattern, str):
            raise HTTPException(status_code=422, detail=f"trigger_config.regexes[{idx}] 必须为字符串")
        if not pattern:
            continue
        if len(pattern) > MAX_TRIGGER_REGEX_LENGTH:
            raise HTTPException(
                status_code=422,
                detail=f"trigger_config.regexes[{idx}] 长度超过 {MAX_TRIGGER_REGEX_LENGTH} 字符上限",
            )
        safe, reason = is_safe_trigger_regex(pattern)
        if not safe:
            raise HTTPException(
                status_code=422,
                detail=f"trigger_config.regexes[{idx}] 未通过安全检查: {reason}",
            )
        try:
            re.compile(pattern)
        except re.error as exc:
            raise HTTPException(
                status_code=422,
                detail=f"trigger_config.regexes[{idx}] 正则编译失败: {exc}",
            ) from exc


def _detect_allowed_image_mime(raw_bytes: bytes) -> str | None:
    """基于文件魔数识别允许上传的图片类型（PNG/JPEG/WEBP/GIF）。"""
    if raw_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw_bytes.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if raw_bytes.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(raw_bytes) >= 12 and raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
        return "image/webp"
    return None


def _read_card_ui_meta(card_dir: Path) -> tuple[list[dict[str, Any]], int, str | None]:
    """一次读取 card.yaml 解析多开局列表、当前选中索引与玩家前情背景（player_brief）。"""
    yaml_path = card_dir / "card.yaml"
    if not yaml_path.is_file():
        return [], 0, None
    try:
        meta = yaml.safe_load(yaml_path.read_text(encoding="utf-8"))
    except Exception:
        return [], 0, None
    if not isinstance(meta, dict):
        return [], 0, None

    items: list[dict[str, Any]] = []
    raw_greetings = meta.get("greetings")
    if isinstance(raw_greetings, list):
        for idx, g in enumerate(raw_greetings):
            if not isinstance(g, dict):
                continue
            content = str(g.get("content") or "").strip()
            if not content:
                continue
            label = str(g.get("label") or "").strip() or (
                "默认开场白" if idx == 0 else f"备用开场白 #{idx}"
            )
            ov = g.get("state_overrides")
            items.append(
                {
                    "index": len(items),
                    "label": label,
                    "content": content,
                    "state_overrides": ov if isinstance(ov, dict) else {},
                }
            )
    if not items:
        init_g = meta.get("initial_greeting")
        if isinstance(init_g, str) and init_g.strip():
            items.append(
                {
                    "index": 0,
                    "label": "默认开场白",
                    "content": init_g.strip(),
                    "state_overrides": {},
                }
            )
    sel_idx = meta.get("selected_greeting_index")
    if not isinstance(sel_idx, int) or isinstance(sel_idx, bool) or not (0 <= sel_idx < len(items)):
        sel_idx = 0
        init_g = str(meta.get("initial_greeting") or "").strip()
        if init_g:
            for i, it in enumerate(items):
                if it["content"] == init_g:
                    sel_idx = i
                    break

    raw_brief = meta.get("player_brief")
    player_brief = raw_brief.strip() if isinstance(raw_brief, str) and raw_brief.strip() else None
    return items, sel_idx, player_brief


def _read_card_greetings_meta(card_dir: Path) -> tuple[list[dict[str, Any]], int]:
    """从磁盘 card.yaml 读取多开局列表与当前选中索引，兼容旧卡单一 initial_greeting。"""
    items, sel_idx, _ = _read_card_ui_meta(card_dir)
    return items, sel_idx


def _serialize_card(
    card: CardRecord,
    default_compact_ratio: float,
    *,
    greetings: list[dict[str, Any]] | None = None,
    selected_greeting_index: int = 0,
    can_switch_greeting: bool = False,
    player_brief: str | None = None,
    effective_style_preset_id: str | None = None,
    effective_style_preset_name: str | None = None,
) -> dict[str, Any]:
    """序列化角色卡响应，确保附带 ui_unread_proactive_count、player_name、player_brief、多开局、生效文风预设与 effective_compact_ratio。"""
    data = card.model_dump()
    if card.compact_ratio is not None and 0.0 < float(card.compact_ratio) <= 1.0:
        effective_ratio = float(card.compact_ratio)
    else:
        effective_ratio = float(default_compact_ratio)
    data["effective_compact_ratio"] = effective_ratio
    data["player_name"] = card.role_contract.player.name
    data["player_brief"] = player_brief
    data["greetings"] = greetings if greetings is not None else []
    data["selected_greeting_index"] = int(selected_greeting_index)
    data["can_switch_greeting"] = bool(can_switch_greeting)
    data["effective_style_preset_id"] = effective_style_preset_id
    data["effective_style_preset_name"] = effective_style_preset_name
    return data


async def _serialize_card_rich(rt: Any, card: CardRecord, default_compact_ratio: float) -> dict[str, Any]:
    """附带磁盘多开局清单、玩家前情背景、生效文风预设与首聊切换状态的完整角色卡序列化。"""
    card_dir = rt.settings.cards_dir / card.id
    greetings, sel_idx, player_brief = await asyncio.to_thread(_read_card_ui_meta, card_dir)
    can_switch = False
    if len(greetings) > 1:
        started = await rt.repo.has_user_started_chat(card.id)
        can_switch = not started
    eff_preset = await rt.repo.resolve_effective_style_preset(card)
    return _serialize_card(
        card,
        default_compact_ratio,
        greetings=greetings,
        selected_greeting_index=sel_idx,
        can_switch_greeting=can_switch,
        player_brief=player_brief,
        effective_style_preset_id=eff_preset.id if eff_preset is not None else None,
        effective_style_preset_name=eff_preset.name if eff_preset is not None else None,
    )


def _serialize_style_preset_summary(
    preset: StylePresetRecord,
    *,
    default_preset_id: str | None = None,
) -> dict[str, Any]:
    """序列化文风预设摘要卡片信息（含启用条目数、前/后区估算 Token 与单选组数）。"""
    effective_items = [p for p in preset.prompts if not p.marker and not p.is_separator]
    enabled_items = [p for p in effective_items if p.enabled]
    pre_tokens = sum(
        estimate_tokens(p.content)
        for p in enabled_items
        if (p.slot_override if p.slot_override != "auto" else p.section_hint) in ("pre_char", "post_char")
    )
    post_tokens = sum(
        estimate_tokens(p.content)
        for p in enabled_items
        if (p.slot_override if p.slot_override != "auto" else p.section_hint) not in ("pre_char", "post_char")
    )
    return {
        "id": preset.id,
        "name": preset.name,
        "description": preset.description,
        "source_format": preset.source_format,
        "is_default": preset.id == default_preset_id,
        "total_entries": len(effective_items),
        "enabled_entries": len(enabled_items),
        "radio_groups_count": sum(1 for g in preset.ui_groups if g.kind == "radio"),
        "has_lite_profile": len(preset.lite_identifiers) > 0,
        "pre_chat_tokens_est": pre_tokens,
        "post_history_tokens_est": post_tokens,
        "apply_sampling": preset.sampling.apply_sampling,
        "post_history_placement": preset.policy.post_history_placement,
        "enforce_chinese_reasoning": preset.policy.enforce_chinese_reasoning,
        "updated_at": preset.updated_at,
        "created_at": preset.created_at,
    }


def _serialize_style_preset_detail(
    preset: StylePresetRecord,
    *,
    default_preset_id: str | None = None,
) -> dict[str, Any]:
    """序列化文风预设完整详情（供前端分组档位编辑与全量条目编辑）。"""
    summary = _serialize_style_preset_summary(preset, default_preset_id=default_preset_id)
    return {
        **summary,
        "prompts": [p.model_dump() for p in preset.prompts],
        "ui_groups": [g.model_dump() for g in preset.ui_groups],
        "lite_identifiers": list(preset.lite_identifiers),
        "sampling": preset.sampling.model_dump(),
        "regex_rules": [r.model_dump() for r in preset.regex_rules],
        "policy": preset.policy.model_dump(),
        "import_report": dict(preset.import_report or {}),
    }


def _serialize_gallery_item(item: STCardGalleryRecord, *, include_metadata: bool = False) -> dict[str, Any]:
    """序列化酒馆原卡画廊条目，附带封面图与原文件下载接口路径。"""
    data = item.model_dump()
    data["cover_url"] = f"/api/v1/gallery/cards/{item.id}/cover" if item.has_cover_image else None
    data["download_url"] = f"/api/v1/gallery/cards/{item.id}/download"
    if not include_metadata:
        data.pop("metadata", None)
    return data


def _replace_player_name_in_tags(values: list[str], old_name: str, new_name: str) -> list[str]:
    """将 tags 列表中的旧玩家姓名或「旧姓名：物品」前缀同步替换为新姓名。"""
    if not old_name or old_name == new_name:
        return values
    out: list[str] = []
    for item in values:
        if item == old_name:
            out.append(new_name)
        elif item.startswith(f"{old_name}："):
            out.append(f"{new_name}：{item[len(old_name) + 1:]}")
        elif item.startswith(f"{old_name}:"):
            out.append(f"{new_name}:{item[len(old_name) + 1:]}")
        else:
            out.append(item)
    return out


def _sync_user_md_player_name(text: str, old_name: str, new_name: str) -> str:
    """在 MainAgentWorkSpace/USER.md 中同步更新「- 姓名：...」行，保留其余正文不动。"""
    if not new_name:
        return text
    updated, count = re.subn(
        r"(?m)^(\s*-\s*姓名[：:]\s*).*$",
        rf"\g<1>{new_name}",
        text,
        count=1,
    )
    if count > 0:
        return updated
    if old_name and old_name not in {"用户", "玩家"} and old_name != new_name and old_name in text:
        return text.replace(old_name, new_name)
    return text


def _serialize_turn_for_view(turn: Any, *, debug: bool = False) -> dict[str, Any]:
    """按视角序列化单轮记录：非调试模式下严格过滤 state_patches 与候选版本中的隐藏字段变动。"""
    data = turn.model_dump()
    if not debug:
        raw_patches = data.get("state_patches") or []
        data["state_patches"] = [
            p for p in raw_patches if isinstance(p, dict) and not bool(p.get("hidden", False))
        ]
        raw_variants = data.get("variants")
        if isinstance(raw_variants, list) and raw_variants:
            sanitized_variants: list[dict[str, Any]] = []
            for item in raw_variants:
                if not isinstance(item, dict):
                    continue
                v_copy = dict(item)
                v_patches = v_copy.get("state_patches") or []
                v_copy["state_patches"] = [
                    p for p in v_patches if isinstance(p, dict) and not bool(p.get("hidden", False))
                ]
                sanitized_variants.append(v_copy)
            data["variants"] = sanitized_variants
    return data


def _is_state_path_parts(parts: tuple[str, ...]) -> bool:
    """判断规范化后的角色卡相对路径段是否位于 State 目录或其自身。"""
    return bool(parts) and parts[0].lower() == "state"


def _is_state_current_json_parts(parts: tuple[str, ...]) -> bool:
    """判断规范化后的角色卡相对路径段是否为只读运行态文件 State/current.json（大小写不敏感）。"""
    return len(parts) == 2 and parts[0].lower() == "state" and parts[1].lower() == "current.json"


_PROTECTED_WORKSPACE_FILES: frozenset[str] = frozenset(
    {
        "card.yaml",
        "state/current.json",
        "state/schema.json",
        "mainagentworkspace/identity.md",
        "mainagentworkspace/soul.md",
        "mainagentworkspace/agents.md",
    }
)


def _content_disposition_attachment(filename: str) -> str:
    """构造兼顾 ASCII 回退与 UTF-8 文件名的 Content-Disposition 下载响应头。"""
    ascii_fallback = re.sub(r"[^A-Za-z0-9._-]+", "_", filename).strip("._") or "download"
    encoded = quote(filename, safe="")
    return f"attachment; filename=\"{ascii_fallback}\"; filename*=UTF-8''{encoded}"


async def _refresh_card_frozen_prefix(
    rt: Any,
    card_id: str,
    *,
    lock_held: bool = False,
    reason: str = "prefix_rebuilt",
) -> CardRecord | None:
    """立即重建角色卡 Frozen System Prompt，兼容具备或未具备 rebuild_card_frozen_prefix 的编排器。"""
    rebuild_fn = getattr(rt.orchestrator, "rebuild_card_frozen_prefix", None)
    if callable(rebuild_fn):
        try:
            sig = inspect.signature(rebuild_fn)
            kwargs: dict[str, Any] = {}
            if "lock_held" in sig.parameters:
                kwargs["lock_held"] = lock_held
            if "reason" in sig.parameters:
                kwargs["reason"] = reason
            return await rebuild_fn(card_id, **kwargs)
        except (TypeError, ValueError):
            return await rebuild_fn(card_id)

    card = await rt.repo.get_card(card_id)
    if card is None:
        return None
    vfs = rt.orchestrator.get_card_vfs(card_id)
    _, updated_card = await ensure_frozen_system_prompt(
        repo=rt.repo,
        card=card,
        vfs=vfs,
        card_dir=vfs.card_dir,
        global_skills_dir=rt.settings.global_skills_dir,
        force_rebuild=True,
    )
    return updated_card


def _serialize_provider_safe(provider: ProviderRecord) -> dict[str, Any]:
    """脱敏输出供应商信息，绝不向外部泄露明文或密文 API Key。"""
    raw = provider.api_key_enc or ""
    if raw.startswith("env:"):
        key_mode = "env"
        key_hint = raw
    elif raw.startswith("plain:"):
        key_mode = "plain"
        key_hint = "plain:***"
    else:
        key_mode = "encrypted"
        key_hint = "enc:***"

    return {
        "id": provider.id,
        "display_name": provider.display_name,
        "api_type": provider.api_type,
        "base_url": provider.base_url,
        "api_key_mode": key_mode,
        "api_key_hint": key_hint,
        "has_api_key": bool(raw.strip()),
        "extra_headers": provider.extra_headers,
        "compat_json": provider.compat_json,
        "enabled": provider.enabled,
        "updated_at": provider.updated_at,
    }


def _map_domain_error(exc: Exception) -> HTTPException:
    """将领域与沙箱异常统一映射为清晰的 HTTP 状态码。"""
    if isinstance(exc, ArchitectConflictError):
        return HTTPException(status_code=409, detail=exc.detail)
    if isinstance(exc, ArchitectLockedError):
        return HTTPException(status_code=403, detail=str(exc))
    if isinstance(exc, ArchitectNotFoundError):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, ArchitectValidationError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, (CardNotFoundError, TurnNotFoundError, FileNotFoundError, LookupError)):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, (VFSPathViolationError, VFSReadOnlyError)):
        return HTTPException(status_code=403, detail=str(exc))
    if isinstance(
        exc,
        (VFSThreatDetectedError, ValueError, SlotResolutionError, IsADirectoryError, NotADirectoryError),
    ):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, (OrchestratorError, CardLockTimeoutError)):
        return HTTPException(status_code=409, detail=str(exc))
    return HTTPException(status_code=500, detail=str(exc))


def _parse_form_bool(raw: Any, *, default: bool = False) -> bool:
    """安全解析表单字符串或布尔值为 bool。"""
    if raw is None:
        return default
    if isinstance(raw, bool):
        return raw
    s = str(raw).strip().lower()
    if s in ("1", "true", "yes", "on"):
        return True
    if s in ("0", "false", "no", "off", ""):
        return False
    return default


async def _read_upload_bounded(upload: Any, *, max_bytes: int, label: str) -> bytes:
    """分块有界读取 UploadFile，超出字节上限立即返回 413。"""
    buf = bytearray()
    while True:
        chunk = await upload.read(_UPLOAD_READ_CHUNK_BYTES)
        if not chunk:
            break
        buf.extend(chunk)
        if len(buf) > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"{label}超过 {max_bytes // (1024 * 1024)}MB 体积上限",
            )
    return bytes(buf)


def _serialize_relay_status(rt: Any) -> dict[str, Any]:
    """序列化当前 Relay 适配器的实时连接状态与静态公钥身份信息。"""
    cfg = rt.relay_adapter.config
    identity = rt.relay_identity_store.get_identity()
    effective_server_id = (cfg.server_id or "").strip() or identity.server_id
    return {
        "enabled": bool(cfg.enabled),
        "status": rt.relay_adapter.status,
        "endpoint": cfg.endpoint,
        "use_tls": bool(cfg.use_tls),
        "server_id": effective_server_id,
        "public_key_b64": identity.public_key_b64,
        "require_protected_mode": bool(cfg.require_protected_mode),
        "has_auth_secret": bool((cfg.auth_secret or "").strip()),
        "active_relay_clients": rt.ws_manager.active_relay_connection_count(),
        "last_error": rt.relay_adapter.last_error,
    }


def _build_pairing_relay_url(endpoint: str, use_tls: bool) -> str:
    """将规范化的 Relay endpoint 拼装为配对链接所需的标准 ws:// 或 wss:// 根地址。"""
    ws_url = build_relay_ws_url(endpoint, use_tls).rstrip("/")
    if ws_url.endswith("/ws"):
        ws_url = ws_url[:-3].rstrip("/")
    return ws_url


# =============================================================================
# REST API 路由注册（/api/v1）
# =============================================================================


def build_api_router() -> APIRouter:
    """构造前缀为 /api/v1 的全部核心 REST 路由。"""
    router = APIRouter(prefix="/api/v1", dependencies=[Depends(_verify_auth)])

    # --- 1. 角色卡与工作区文件 ---

    @router.get("/cards")
    async def list_cards(request: Request) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        cards = await rt.repo.list_cards()
        default_ratio = await rt.repo.get_default_compact_ratio()
        return [await _serialize_card_rich(rt, c, default_ratio) for c in cards]

    @router.post("/cards/rescan")
    async def rescan_cards(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        cards = await rt.orchestrator.rescan_cards()
        for card in cards:
            await rt.scheduler.ensure_dream_job(card.id)
            await rt.scheduler.ensure_heartbeat_job(card)
        default_ratio = await rt.repo.get_default_compact_ratio()
        return {
            "count": len(cards),
            "cards": [await _serialize_card_rich(rt, c, default_ratio) for c in cards],
        }

    @router.post("/cards/import", status_code=201)
    async def import_single_card_backup(
        request: Request,
        file: UploadFile = File(...),
        conflict_strategy: Literal["rename", "overwrite"] = Form(default="rename"),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        raw_bytes = await _read_upload_bounded(
            file,
            max_bytes=MAX_BACKUP_UPLOAD_BYTES,
            label="单卡备份包",
        )
        try:
            result = await import_card_zip(rt, raw_bytes, conflict_strategy=conflict_strategy)
            default_ratio = await rt.repo.get_default_compact_ratio()
            imported_card = await rt.repo.get_card(result["imported_card_id"])
            return {
                **result,
                "card": (
                    await _serialize_card_rich(rt, imported_card, default_ratio)
                    if imported_card is not None
                    else None
                ),
            }
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/cards/{card_id}")
    async def get_card(card_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        card = await rt.repo.get_card(card_id)
        if card is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        default_ratio = await rt.repo.get_default_compact_ratio()
        return await _serialize_card_rich(rt, card, default_ratio)

    @router.post("/cards/{card_id}/greeting/select")
    async def select_card_greeting(
        card_id: str,
        body: SelectCardGreetingRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        existing = await rt.repo.get_card(card_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")

        async with rt.orchestrator.get_card_lock(card_id):
            if await rt.repo.has_user_started_chat(card_id):
                raise HTTPException(
                    status_code=409,
                    detail="对话已开始，仅可在首次聊天前切换开局",
                )
            vfs = rt.orchestrator.get_card_vfs(card_id)
            greetings, _ = await asyncio.to_thread(_read_card_greetings_meta, vfs.card_dir)
            if not greetings:
                raise HTTPException(status_code=400, detail="当前角色卡未配置可切换的开场白")
            if body.index >= len(greetings):
                raise HTTPException(
                    status_code=422,
                    detail=f"开局索引越界：{body.index}（共 {len(greetings)} 个开局）",
                )
            chosen = greetings[body.index]
            meta = yaml.safe_load(await vfs.read_file(AgentRole.ADMIN, "card.yaml"))
            if not isinstance(meta, dict):
                raise HTTPException(status_code=422, detail="card.yaml 必须为对象")
            meta["selected_greeting_index"] = body.index
            meta["initial_greeting"] = chosen["content"]
            yaml_text = yaml.safe_dump(meta, allow_unicode=True, sort_keys=False)
            validate_draft_content("card.yaml", yaml_text)
            await vfs.write_file(AgentRole.ADMIN, "card.yaml", yaml_text)

            state_updated = False
            schema = load_card_state_schema(vfs.card_dir)
            if schema is not None:
                init_state = build_initial_state_current(schema)
                overrides = chosen.get("state_overrides") or {}
                if isinstance(overrides, dict) and overrides:
                    fields_by_key = {f.key: f for f in schema.fields}
                    for k, v in overrides.items():
                        if k in fields_by_key:
                            init_state.values[k] = v
                validate_role_bindings(schema, existing.role_contract, init_state)
                await asyncio.to_thread(save_card_state_current, vfs.card_dir, init_state)
                state_updated = True

            commit_sha = await rt.orchestrator.get_git_tracker(card_id).commit_snapshot(
                f"chore(card): 切换开局至 #{body.index} ({chosen['label']})",
                allow_empty=True,
            )

            turns = await rt.repo.list_turns(card_id, limit=5)
            first_turn = next((t for t in turns if t.turn_index == 1 and t.origin == "proactive"), None)
            snapshot = await rt.orchestrator.initial_snapshot(existing)
            assistant_blocks = [{"type": "text", "text": chosen["content"]}]
            if first_turn is not None:
                updated_turn = await rt.repo.update_turn_greeting_content(
                    first_turn.id,
                    assistant_content=assistant_blocks,
                    role_snapshot=snapshot,
                )
            else:
                updated_turn = await rt.repo.create_turn(
                    TurnRecord(
                        card_id=card_id,
                        turn_index=1,
                        origin="proactive",
                        user_content=[],
                        assistant_content=assistant_blocks,
                        pre_turn_commit=commit_sha,
                        post_back_commit=commit_sha,
                        post_turn_commit=commit_sha,
                        status="completed",
                        role_snapshot=snapshot,
                        state_patches=[],
                    )
                )

        await rt.ws_manager.emit_sync_event(
            rt.repo,
            "card_updated",
            {
                "card_id": card_id,
                "reason": "greeting_switched",
                "selected_greeting_index": body.index,
            },
            card_id=card_id,
        )
        if updated_turn is not None:
            await rt.ws_manager.emit_sync_event(
                rt.repo,
                "turn_updated",
                {"card_id": card_id, "turn_id": updated_turn.id, "turn_index": 1},
                card_id=card_id,
            )
        if state_updated:
            await rt.ws_manager.emit_sync_event(
                rt.repo,
                "state_updated",
                {"card_id": card_id, "reason": "greeting_switched"},
                card_id=card_id,
            )

        default_ratio = await rt.repo.get_default_compact_ratio()
        refreshed = await rt.repo.get_card(card_id)
        return {
            "card": await _serialize_card_rich(rt, refreshed or existing, default_ratio),
            "turn": _serialize_turn_for_view(updated_turn) if updated_turn is not None else None,
            "selected_greeting_index": body.index,
        }

    @router.delete("/cards/{card_id}")
    async def delete_card(card_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            return await rt.orchestrator.delete_card(card_id)
        except CardNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except CardLockTimeoutError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/cards/{card_id}/read")
    async def mark_card_read(card_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        card, changed = await rt.repo.mark_card_ui_read(card_id)
        if card is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        if changed:
            await rt.ws_manager.emit_sync_event(
                rt.repo,
                "card_updated",
                {
                    "card_id": card_id,
                    "reason": "read",
                    "ui_unread_proactive_count": 0,
                },
                card_id=card_id,
            )
        return {
            "card_id": card.id,
            "ui_unread_proactive_count": card.ui_unread_proactive_count,
            "unread_proactive_count": card.unread_proactive_count,
            "changed": changed,
        }

    @router.patch("/cards/{card_id}/config")
    async def patch_card_config(
        card_id: str,
        body: CardConfigPatchRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        existing = await rt.repo.get_card(card_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")

        fields_set = body.model_fields_set
        updates: dict[str, Any] = {}

        if "name" in fields_set:
            if body.name is None or not body.name.strip():
                raise HTTPException(status_code=422, detail="角色卡名称不能为空")
            updates["name"] = body.name.strip()

        if "narrative_mode" in fields_set and body.narrative_mode is None:
            raise HTTPException(status_code=422, detail="narrative_mode 不能为空")

        if "avatar_media_id" in fields_set:
            updates["avatar_media_id"] = body.avatar_media_id

        if "compact_ratio" in fields_set:
            # 显式传入 null 时将 compact_ratio 置空以恢复继承全局默认压缩比例
            updates["compact_ratio"] = body.compact_ratio

        if "compact_max_tokens" in fields_set:
            updates["compact_max_tokens"] = body.compact_max_tokens

        if "retain_director_notes" in fields_set:
            if body.retain_director_notes is None:
                raise HTTPException(status_code=422, detail="retain_director_notes 必须为布尔值")
            updates["retain_director_notes"] = body.retain_director_notes

        if "use_pinned_system_prompts" in fields_set:
            if body.use_pinned_system_prompts is None:
                raise HTTPException(status_code=422, detail="use_pinned_system_prompts 必须为布尔值")
            updates["use_pinned_system_prompts"] = body.use_pinned_system_prompts

        preset_binding_changed = False
        if "style_preset_mode" in fields_set:
            if body.style_preset_mode not in ("inherit", "custom", "off"):
                raise HTTPException(
                    status_code=422,
                    detail="style_preset_mode 必须为 inherit、custom 或 off",
                )
            updates["style_preset_mode"] = body.style_preset_mode
            preset_binding_changed = True

        if "style_preset_id" in fields_set:
            cleaned_pid = (body.style_preset_id or "").strip() or None
            if cleaned_pid is not None:
                target_preset = await rt.repo.get_style_preset(cleaned_pid)
                if target_preset is None:
                    raise HTTPException(
                        status_code=422,
                        detail=f"指定的文风预设不存在: {cleaned_pid}",
                    )
            updates["style_preset_id"] = cleaned_pid
            preset_binding_changed = True

        if "style_preset_overrides" in fields_set:
            raw_ov = body.style_preset_overrides if body.style_preset_overrides is not None else {}
            try:
                validated_ov = CardStylePresetOverrides.model_validate(raw_ov)
            except ValidationError as exc:
                raise HTTPException(
                    status_code=422,
                    detail=f"style_preset_overrides 配置非法: {exc}",
                ) from exc
            updates["style_preset_overrides"] = validated_ov
            preset_binding_changed = True

        if preset_binding_changed:
            # 预设绑定或单卡覆写变更后置空冻结前缀与指纹，确保下一轮按新前区自动重建
            updates["frozen_system_prompt"] = None
            updates["frozen_preset_fingerprint"] = ""
            updates["prefix_dirty"] = True

        if "trigger_config" in fields_set and body.trigger_config is not None:
            merged_trigger_raw = {**existing.trigger_config.model_dump(), **body.trigger_config}
            try:
                merged_trigger = TriggerConfig.model_validate(merged_trigger_raw)
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=f"trigger_config 配置非法: {exc}") from exc
            _validate_trigger_regexes(merged_trigger.regexes)
            updates["trigger_config"] = merged_trigger
            updates["next_back_threshold"] = sample_next_threshold(merged_trigger)

        if "heartbeat_config" in fields_set and body.heartbeat_config is not None:
            merged_hb_raw = {**existing.heartbeat_config.model_dump(), **body.heartbeat_config}
            try:
                merged_hb = HeartbeatConfig.model_validate(merged_hb_raw)
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=f"heartbeat_config 配置非法: {exc}") from exc
            updates["heartbeat_config"] = merged_hb

        if "dream_config" in fields_set and body.dream_config is not None:
            merged_dream_raw = {**existing.dream_config.model_dump(), **body.dream_config}
            try:
                merged_dream = DreamConfig.model_validate(merged_dream_raw)
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=f"dream_config 配置非法: {exc}") from exc
            updates["dream_config"] = merged_dream

        if "state_config" in fields_set and body.state_config is not None:
            merged_state_raw = {**existing.state_config.model_dump(), **body.state_config}
            try:
                merged_state = StateConfig.model_validate(merged_state_raw)
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=f"state_config 配置非法: {exc}") from exc
            updates["state_config"] = merged_state

        if "player_assist_config" in fields_set and body.player_assist_config is not None:
            merged_pa_raw = {
                **existing.player_assist_config.model_dump(),
                **body.player_assist_config,
            }
            try:
                merged_pa = PlayerAssistConfig.model_validate(merged_pa_raw)
            except ValidationError as exc:
                raise HTTPException(
                    status_code=422, detail=f"player_assist_config 配置非法: {exc}"
                ) from exc
            updates["player_assist_config"] = merged_pa

        if "image_gen_config" in fields_set and body.image_gen_config is not None:
            merged_img_raw = {
                **existing.image_gen_config.model_dump(),
                **body.image_gen_config,
            }
            try:
                merged_img = ImageGenConfig.model_validate(merged_img_raw)
            except ValidationError as exc:
                raise HTTPException(
                    status_code=422, detail=f"image_gen_config 配置非法: {exc}"
                ) from exc
            if merged_img.reference_media_id:
                ref_asset = await rt.repo.get_media_asset(merged_img.reference_media_id)
                if ref_asset is None:
                    raise HTTPException(
                        status_code=422,
                        detail=f"参考图媒体资源不存在: {merged_img.reference_media_id}",
                    )
                if ref_asset.card_id != card_id:
                    raise HTTPException(
                        status_code=422,
                        detail="参考图媒体资源不属于当前角色卡，禁止跨卡引用",
                    )
                if ref_asset.status != "ready":
                    raise HTTPException(
                        status_code=422,
                        detail=f"参考图媒体资源尚未就绪（状态: {ref_asset.status}）",
                    )
            if merged_img.reference_image_url:
                try:
                    validate_reference_image_url_static(merged_img.reference_image_url)
                except (ValueError, PermissionError) as exc:
                    raise HTTPException(
                        status_code=422,
                        detail=f"参考图外部链接非法: {exc}",
                    ) from exc
            updates["image_gen_config"] = merged_img

        identity_change = {'role_contract', 'name', 'narrative_mode', 'player_name'} & fields_set
        brief_change = 'player_brief' in fields_set
        if identity_change or brief_change or CARD_SETTINGS.keys() & updates.keys():
            async with rt.orchestrator.get_card_lock(card_id):
                vfs = rt.orchestrator.get_card_vfs(card_id)
                old_player_name = existing.role_contract.player.name
                new_player_name = old_player_name
                try:
                    meta = yaml.safe_load(await vfs.read_file(AgentRole.ADMIN, "card.yaml"))
                    if not isinstance(meta, dict):
                        raise ValueError("card.yaml 必须为对象")
                    for key in CARD_SETTINGS.keys() & updates.keys():
                        meta[key] = updates[key].model_dump()
                    if "name" in updates:
                        meta["name"] = updates["name"]
                    if brief_change:
                        cleaned_brief = (body.player_brief or "").strip() if body.player_brief is not None else ""
                        if cleaned_brief:
                            meta["player_brief"] = cleaned_brief
                        else:
                            meta.pop("player_brief", None)
                    if "role_contract" in fields_set:
                        if not body.role_contract or not body.role_contract.cast:
                            raise ValueError("角色契约和 cast 不能为空")
                        meta.update(body.role_contract.model_dump(exclude_none=True))
                        new_player_name = body.role_contract.player.name
                    if "player_name" in fields_set:
                        cleaned_pn = (body.player_name or "").strip() or "用户"
                        player_block = (
                            dict(meta.get("player")) if isinstance(meta.get("player"), dict) else {"id": "player"}
                        )
                        player_block["id"] = "player"
                        player_block["name"] = cleaned_pn
                        meta["player"] = player_block
                        new_player_name = cleaned_pn
                    if body.narrative_mode:
                        if body.role_contract and body.narrative_mode != body.role_contract.narrative.mode:
                            raise ValueError("narrative_mode 与 role_contract 冲突")
                        if not isinstance(meta.get("narrative"), dict):
                            raise ValueError("card.yaml 缺少 canonical narrative，无法切换视角")
                        meta["narrative"]["mode"] = body.narrative_mode
                        if body.narrative_mode == "third_person_ensemble":
                            meta["narrative"].pop("viewpoint_character_id", None)
                        else:
                            meta["narrative"]["allow_npc_inner_thoughts"] = False

                    # 若玩家姓名发生变化，同步修正 State 与 greetings.state_overrides 中的旧姓名引用
                    if new_player_name != old_player_name:
                        if isinstance(meta.get("greetings"), list):
                            for g_item in meta["greetings"]:
                                if not isinstance(g_item, dict):
                                    continue
                                ov = g_item.get("state_overrides")
                                if isinstance(ov, dict):
                                    for ov_k in ("present_characters", "items"):
                                        if isinstance(ov.get(ov_k), list):
                                            ov[ov_k] = _replace_player_name_in_tags(
                                                [str(x) for x in ov[ov_k]],
                                                old_player_name,
                                                new_player_name,
                                            )
                        schema = load_card_state_schema(vfs.card_dir)
                        if schema is not None:
                            schema_changed = False
                            for f in schema.fields:
                                if f.key in ("present_characters", "items") and isinstance(f.default, list):
                                    replaced_def = _replace_player_name_in_tags(
                                        [str(x) for x in f.default],
                                        old_player_name,
                                        new_player_name,
                                    )
                                    if replaced_def != f.default:
                                        f.default = replaced_def
                                        schema_changed = True
                            if schema_changed:
                                await asyncio.to_thread(save_card_state_schema, vfs.card_dir, schema)
                            cur_state = load_card_state_current(vfs.card_dir, schema)
                            cur_changed = False
                            for sk in ("present_characters", "items"):
                                raw_val = cur_state.values.get(sk)
                                if isinstance(raw_val, list):
                                    replaced_cur = _replace_player_name_in_tags(
                                        [str(x) for x in raw_val],
                                        old_player_name,
                                        new_player_name,
                                    )
                                    if replaced_cur != raw_val:
                                        cur_state.values[sk] = replaced_cur
                                        cur_changed = True
                            if cur_changed:
                                await asyncio.to_thread(save_card_state_current, vfs.card_dir, cur_state)

                    content = yaml.safe_dump(meta, allow_unicode=True, sort_keys=False)
                    validate_draft_content("card.yaml", content)
                    parsed = await rt.orchestrator.read_role_fields(card_id, meta)
                    updates.update({key: value for key, value in parsed.items() if getattr(existing, key) != value})
                except (ValueError, yaml.YAMLError) as exc:
                    raise HTTPException(422, detail=f"角色设置冲突，请在构建师中同时修订：{exc}") from exc
                await vfs.write_file(AgentRole.ADMIN, "card.yaml", content)
                if new_player_name != old_player_name:
                    try:
                        user_md = await vfs.read_file(AgentRole.ADMIN, "MainAgentWorkSpace/USER.md")
                        synced_md = _sync_user_md_player_name(user_md, old_player_name, new_player_name)
                        if synced_md != user_md:
                            await vfs.write_file(AgentRole.ADMIN, "MainAgentWorkSpace/USER.md", synced_md)
                    except FileNotFoundError:
                        pass
                await rt.orchestrator.get_git_tracker(card_id).commit_snapshot("chore(card): 更新角色契约")
                if identity_change:
                    rt.orchestrator.bump_card_generation(card_id)
                    await rt.repo.update_card_fields(card_id, **updates, frozen_system_prompt=None)
                    updated = await _refresh_card_frozen_prefix(rt, card_id, lock_held=True, reason='config_updated')
                else:
                    updated = await rt.repo.update_card_fields(card_id, **updates)
        else:
            updated = await rt.repo.update_card_fields(card_id, **updates)
        if updated is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")

        if "use_pinned_system_prompts" in updates:
            rt.llm_registry.set_card_pinned_prompts_enabled(
                updated.id,
                updated.use_pinned_system_prompts,
            )
        if "heartbeat_config" in updates:
            await rt.scheduler.ensure_heartbeat_job(updated, reset_existing=True)
        if "dream_config" in updates:
            await rt.scheduler.ensure_dream_job(card_id)

        updated_event_fields = sorted(set(updates.keys()) | ({"player_brief"} if brief_change else set()))
        await rt.ws_manager.emit_sync_event(
            rt.repo,
            "card_updated",
            {"card_id": card_id, "updated_fields": updated_event_fields},
            card_id=card_id,
        )
        default_ratio = await rt.repo.get_default_compact_ratio()
        return await _serialize_card_rich(rt, updated, default_ratio)

    @router.get("/cards/{card_id}/export")
    async def export_single_card_backup(
        card_id: str,
        request: Request,
        background_tasks: BackgroundTasks,
    ) -> FileResponse:
        rt = _get_runtime(request)
        try:
            zip_path, filename = await export_card_zip(rt, card_id)
        except Exception as exc:
            raise _map_domain_error(exc) from exc
        background_tasks.add_task(zip_path.unlink, True)
        return FileResponse(
            path=zip_path,
            media_type="application/zip",
            headers={"Content-Disposition": _content_disposition_attachment(filename)},
        )

    @router.get("/cards/{card_id}/state")
    async def get_card_state(
        card_id: str,
        request: Request,
        debug: bool = Query(default=False),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        card = await rt.repo.get_card(card_id)
        if card is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            vfs = rt.orchestrator.get_card_vfs(card_id)
            schema = await asyncio.to_thread(load_card_state_schema, vfs.card_dir)
            if schema is None:
                return {
                    "card_id": card_id,
                    "enabled": card.state_config.enabled,
                    "has_schema": False,
                    "schema": None,
                    "current": None,
                }
            current = await asyncio.to_thread(load_card_state_current, vfs.card_dir, schema)
            view_schema, view_current = filter_state_for_view(schema, current, debug=debug)
            return {
                "card_id": card_id,
                "enabled": card.state_config.enabled,
                "has_schema": True,
                "schema": view_schema.model_dump(),
                "current": view_current.model_dump(),
            }
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.patch("/cards/{card_id}/state")
    async def patch_card_state_manual(
        card_id: str,
        body: StatePatchManualRequest,
        request: Request,
    ) -> dict[str, Any]:
        """导演调试视角受控手动修正或重置角色卡结构化状态快照。"""
        rt = _get_runtime(request)
        card = await rt.repo.get_card(card_id)
        if card is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        if not body.reset and not body.values:
            raise HTTPException(status_code=400, detail="请提供要修改的字段 values 或设置 reset=true")

        try:
            async with rt.orchestrator.get_card_lock(card_id):
                vfs = rt.orchestrator.get_card_vfs(card_id)
                schema = await asyncio.to_thread(load_card_state_schema, vfs.card_dir)
                if schema is None:
                    raise HTTPException(status_code=400, detail="当前角色卡尚未配置 State/schema.json")

                current = await asyncio.to_thread(load_card_state_current, vfs.card_dir, schema)
                fields_by_key = schema.field_map()
                patches_log: list[dict[str, Any]] = []
                reason = (body.reason or "导演手动修正状态").strip() or "导演手动修正状态"

                if body.reset:
                    baseline = build_initial_state_current(schema)
                    for f in schema.fields:
                        old_val = current.values.get(f.key, f.default)
                        new_val = baseline.values.get(f.key, f.default)
                        if old_val != new_val:
                            patches_log.append(
                                {
                                    "key": f.key,
                                    "label": f.label,
                                    "op": "set",
                                    "before": old_val,
                                    "after": new_val,
                                    "reason": reason,
                                    "hidden": f.hidden,
                                }
                            )
                    current.values = baseline.values

                if body.values:
                    for key, raw_val in body.values.items():
                        field = fields_by_key.get(key)
                        if field is None:
                            raise HTTPException(status_code=422, detail=f"未知状态字段: {key}")
                        old_val = current.values.get(key, field.default)
                        coerced = _coerce_field_value(field, raw_val)
                        current.values[key] = coerced
                        if old_val != coerced:
                            patches_log.append(
                                {
                                    "key": field.key,
                                    "label": field.label,
                                    "op": "set",
                                    "before": old_val,
                                    "after": coerced,
                                    "reason": reason,
                                    "hidden": field.hidden,
                                }
                            )

                validate_role_bindings(schema, card.role_contract, current)
                current.last_patches = patches_log
                await asyncio.to_thread(save_card_state_current, vfs.card_dir, current)
                tracker = rt.orchestrator.get_git_tracker(card_id)
                commit_sha = await tracker.commit_snapshot(
                    f"chore(state): {'重置初始状态' if body.reset else reason}",
                    allow_empty=True,
                )

            visible_patches = [p for p in patches_log if not p.get("hidden")]
            has_hidden = any(p.get("hidden") for p in patches_log)
            await rt.ws_manager.emit_sync_event(
                rt.repo,
                "state_updated",
                {
                    "card_id": card_id,
                    "reason": "manual_edit",
                    "commit": commit_sha,
                    "visible_patches": visible_patches,
                    "has_hidden_changes": has_hidden,
                },
                card_id=card_id,
            )
            view_schema, view_current = filter_state_for_view(schema, current, debug=True)
            return {
                "card_id": card_id,
                "enabled": card.state_config.enabled,
                "has_schema": True,
                "schema": view_schema.model_dump(),
                "current": view_current.model_dump(),
                "commit": commit_sha,
            }
        except HTTPException:
            raise
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/cards/{card_id}/git/log")
    async def list_card_git_log(
        card_id: str,
        request: Request,
        limit: int = Query(default=50, ge=1, le=200),
        debug: bool = Query(default=False),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            tracker = rt.orchestrator.get_git_tracker(card_id)
            commits = await tracker.list_commits(limit=limit)
            if not debug:
                sanitized: list[dict[str, Any]] = []
                for item in commits:
                    raw_files = item.get("files") if isinstance(item.get("files"), list) else []
                    visible_files = [
                        f for f in raw_files if str(f).startswith("MainAgentWorkSpace/")
                    ]
                    hidden_cnt = len(raw_files) - len(visible_files)
                    sanitized.append(
                        {
                            **item,
                            "files": visible_files,
                            "hidden_files_count": hidden_cnt,
                        }
                    )
                commits = sanitized
            else:
                commits = [{**item, "hidden_files_count": 0} for item in commits]
            return {"card_id": card_id, "commits": commits}
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/cards/{card_id}/git/diff/{commit_sha}")
    async def get_card_git_diff(
        card_id: str,
        commit_sha: str,
        request: Request,
        debug: bool = Query(default=False),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            tracker = rt.orchestrator.get_git_tracker(card_id)
            diff_data = await tracker.show_commit_diff(commit_sha)
            raw_files = diff_data.get("files") if isinstance(diff_data.get("files"), list) else []
            if not debug:
                visible_files = [
                    f for f in raw_files if str(f.get("path", "")).startswith("MainAgentWorkSpace/")
                ]
                hidden_cnt = len(raw_files) - len(visible_files)
                diff_data = {**diff_data, "files": visible_files, "hidden_files_count": hidden_cnt}
            else:
                diff_data = {**diff_data, "hidden_files_count": 0}
            return {"card_id": card_id, **diff_data}
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/cards/{card_id}/files")
    async def list_card_files(
        card_id: str,
        request: Request,
        path: str = Query(default="."),
        debug: bool = Query(default=False),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            parts = CardVFS._parse_and_sanitize_rel_path(path, allow_empty=True)
            if not debug and _is_state_path_parts(parts):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="普通模式下禁止访问 State 目录",
                )
            vfs = rt.orchestrator.get_card_vfs(card_id)
            entries = await vfs.list_dir(AgentRole.ADMIN, path)
            filtered: list[dict[str, Any]] = []
            for entry in entries:
                entry_path = str(entry.get("path") or "")
                try:
                    entry_parts = CardVFS._parse_and_sanitize_rel_path(entry_path, allow_empty=True)
                except VFSPathViolationError:
                    continue
                if not debug and _is_state_path_parts(entry_parts):
                    continue
                item = dict(entry)
                if _is_state_current_json_parts(entry_parts):
                    item["read_only"] = True
                filtered.append(item)
            return filtered
        except HTTPException:
            raise
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/cards/{card_id}/files/{file_path:path}")
    async def read_card_file(
        card_id: str,
        file_path: str,
        request: Request,
        debug: bool = Query(default=False),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            parts = CardVFS._parse_and_sanitize_rel_path(file_path, allow_empty=False)
            if not debug and _is_state_path_parts(parts):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="普通模式下禁止读取 State 目录下的文件",
                )
            vfs = rt.orchestrator.get_card_vfs(card_id)
            content = await vfs.read_file(AgentRole.ADMIN, file_path)
            return {"card_id": card_id, "path": file_path, "content": content}
        except HTTPException:
            raise
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.put("/cards/{card_id}/files/{file_path:path}")
    async def write_card_file(
        card_id: str,
        file_path: str,
        body: FileWriteRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            parts = CardVFS._parse_and_sanitize_rel_path(file_path, allow_empty=False)
            if _is_state_current_json_parts(parts):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="State/current.json 为受控运行态文件，严格只读，禁止手动修改",
                )
            async with rt.orchestrator.get_card_lock(card_id):
                vfs = rt.orchestrator.get_card_vfs(card_id)
                normalized = "/".join(parts).casefold()
                role_updates: dict[str, Any] = {}
                if normalized == "card.yaml":
                    validate_draft_content("card.yaml", body.content)
                    meta = yaml.safe_load(body.content)
                    role_updates = await rt.orchestrator.read_role_fields(card_id, meta)
                    if not role_updates.get('role_contract'):
                        role_updates.update(card_settings_from_yaml(meta, await rt.repo.get_card(card_id)))
                    file_path = 'card.yaml'
                elif normalized == "state/schema.json":
                    validate_draft_content("State/schema.json", body.content)
                    schema = StateSchema.model_validate_json(body.content)
                    card = await rt.repo.get_card(card_id)
                    if card and card.role_contract:
                        validate_owner_migration(await asyncio.to_thread(load_card_state_schema, vfs.card_dir), schema)
                        current = await asyncio.to_thread(load_card_state_current, vfs.card_dir, schema)
                        validate_role_bindings(schema, card.role_contract, current)
                    file_path = "State/schema.json"
                elif normalized == "mainagentworkspace/agents.md":
                    validate_draft_content("MainAgentWorkSpace/AGENTS.md", body.content)
                    role_updates = await rt.orchestrator.read_role_fields(card_id, rules=body.content)
                elif normalized in {
                    "mainagentworkspace/identity.md", "mainagentworkspace/soul.md", "mainagentworkspace/user.md",
                    "backagentworkspace/user.md", "mainagentworkspace/memories/memory.md", "backagentworkspace/memories/memory.md",
                }:
                    file_path = validate_draft_rel_path(file_path)
                    validate_draft_content(file_path, body.content)
                    if normalized == 'mainagentworkspace/identity.md':
                        card = await rt.repo.get_card(card_id)
                        focus = card.role_contract.focus if card and card.role_contract else None
                        if focus and focus.name not in body.content:
                            raise ValueError(f'IDENTITY.md 必须明确包含当前视角人物 {focus.name}')
                elif normalized.startswith("mainagentworkspace/worldbook/") and normalized.endswith(".md"):
                    validate_draft_content("MainAgentWorkSpace/Worldbook/" + "/".join(parts[2:]), body.content)
                written_rel = await vfs.write_file(AgentRole.ADMIN, file_path, body.content)
                tracker = rt.orchestrator.get_git_tracker(card_id)
                commit_sha = await tracker.commit_snapshot(f"chore(file): 更新 {written_rel}")
                rt.orchestrator.bump_card_generation(card_id)
                await rt.repo.update_card_fields(card_id, **role_updates, prefix_dirty=True, frozen_system_prompt=None)
                refreshed = await _refresh_card_frozen_prefix(
                    rt,
                    card_id,
                    lock_held=True,
                    reason="file_updated",
                )
            if refreshed and normalized == 'card.yaml':
                if 'heartbeat_config' in role_updates:
                    await rt.scheduler.ensure_heartbeat_job(refreshed, reset_existing=True)
                if 'dream_config' in role_updates:
                    await rt.scheduler.ensure_dream_job(card_id)
            event_payload: dict[str, Any] = {
                "card_id": card_id,
                "file_updated": written_rel,
                "commit": commit_sha,
            }
            if refreshed is not None:
                event_payload["frozen_prompt_version"] = refreshed.frozen_prompt_version
            await rt.ws_manager.emit_sync_event(
                rt.repo,
                "card_updated",
                event_payload,
                card_id=card_id,
            )
            return {"card_id": card_id, "path": written_rel, "commit": commit_sha}
        except HTTPException:
            raise
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.delete("/cards/{card_id}/files/{file_path:path}")
    async def delete_card_file(
        card_id: str,
        file_path: str,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            parts = CardVFS._parse_and_sanitize_rel_path(file_path, allow_empty=False)
            normalized = "/".join(parts).casefold()
            if normalized in _PROTECTED_WORKSPACE_FILES:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail=f"核心保护文件不可删除: {'/'.join(parts)}",
                )
            async with rt.orchestrator.get_card_lock(card_id):
                vfs = rt.orchestrator.get_card_vfs(card_id)
                deleted = await vfs.delete_file(AgentRole.ADMIN, "/".join(parts))
                if not deleted:
                    raise HTTPException(status_code=404, detail=f"文件不存在: {'/'.join(parts)}")
                tracker = rt.orchestrator.get_git_tracker(card_id)
                commit_sha = await tracker.commit_snapshot(f"chore(file): 删除 {'/'.join(parts)}")
                rt.orchestrator.bump_card_generation(card_id)
                await rt.repo.update_card_fields(card_id, prefix_dirty=True, frozen_system_prompt=None)
                refreshed = await _refresh_card_frozen_prefix(
                    rt,
                    card_id,
                    lock_held=True,
                    reason="file_deleted",
                )

            event_payload: dict[str, Any] = {
                "card_id": card_id,
                "file_updated": "/".join(parts),
                "deleted": True,
                "commit": commit_sha,
            }
            if refreshed is not None:
                event_payload["frozen_prompt_version"] = refreshed.frozen_prompt_version
            await rt.ws_manager.emit_sync_event(
                rt.repo,
                "card_updated",
                event_payload,
                card_id=card_id,
            )
            return {
                "deleted": True,
                "card_id": card_id,
                "path": "/".join(parts),
                "commit": commit_sha,
            }
        except HTTPException:
            raise
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    # --- 2. 对话与回溯 ---

    @router.post("/cards/{card_id}/predict-input")
    async def predict_player_input_endpoint(
        card_id: str,
        body: PredictPlayerInputRequest,
        request: Request,
    ) -> dict[str, Any]:
        """以纯玩家已知视角预测或扩写下一句回复，不落盘、不污染对话历史与前缀缓存。"""
        rt = _get_runtime(request)
        card = await rt.repo.get_card(card_id)
        if card is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        if not card.player_assist_config.enabled:
            raise HTTPException(
                status_code=400,
                detail="当前角色卡尚未启用玩家输入预测功能，请先在角色卡设置中开启",
            )
        try:
            vfs = rt.orchestrator.get_card_vfs(card_id)
            timeout_sec = min(60.0, float(rt.settings.llm_timeout_seconds))
            executor = PlayerPredictorExecutor(
                repo=rt.repo,
                llm_registry=rt.llm_registry,
                timeout_seconds=timeout_sec,
            )
            if (
                body.min_chars is not None
                and body.max_chars is not None
                and body.max_chars < body.min_chars
            ):
                raise HTTPException(status_code=422, detail="max_chars 必须大于或等于 min_chars")
            req_id = (body.request_id or "").strip() or None

            async def _emit_predict_delta(delta_chunk: str) -> None:
                if not req_id or not delta_chunk:
                    return
                await rt.ws_manager.broadcast_transient(
                    "player_predict_delta",
                    {
                        "card_id": card_id,
                        "request_id": req_id,
                        "delta": delta_chunk,
                    },
                    card_id=card_id,
                )

            result = await executor.predict_input(
                card=card,
                card_dir=vfs.card_dir,
                draft_hint=body.draft_hint,
                exclude_previous=body.exclude_previous,
                length_preset=body.length_preset,
                min_chars=body.min_chars,
                max_chars=body.max_chars,
                timeout_seconds=timeout_sec,
                on_text_delta=_emit_predict_delta if req_id else None,
            )
            return {
                "card_id": card_id,
                "suggestion": result.suggestion,
                "mode": result.mode,
                "slot_used": result.slot_used,
                "model_used": result.model_used,
                "length_preset": result.length_preset,
                "target_min_chars": result.target_min_chars,
                "target_max_chars": result.target_max_chars,
            }
        except SlotResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except PlayerPredictorError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        except HTTPException:
            raise
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.post("/cards/{card_id}/predict-directions")
    async def predict_player_directions_endpoint(
        card_id: str,
        request: Request,
    ) -> dict[str, Any]:
        """以纯玩家已知视角极速生成 3 条差异化下一步行动方向胶囊，点击后供定向扩写。"""
        rt = _get_runtime(request)
        card = await rt.repo.get_card(card_id)
        if card is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        if not card.player_assist_config.enabled:
            raise HTTPException(
                status_code=400,
                detail="当前角色卡尚未启用玩家输入预测功能，请先在角色卡设置中开启",
            )
        try:
            vfs = rt.orchestrator.get_card_vfs(card_id)
            timeout_sec = min(35.0, float(rt.settings.llm_timeout_seconds))
            executor = PlayerPredictorExecutor(
                repo=rt.repo,
                llm_registry=rt.llm_registry,
                timeout_seconds=timeout_sec,
            )
            res = await executor.suggest_directions(
                card=card,
                card_dir=vfs.card_dir,
                timeout_seconds=timeout_sec,
            )
            return {
                "card_id": card_id,
                **res,
            }
        except SlotResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except PlayerPredictorError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        except HTTPException:
            raise
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/cards/{card_id}/turns/search")
    async def search_card_turns(
        card_id: str,
        request: Request,
        q: str = Query(default="", min_length=1, max_length=200),
        limit: int = Query(default=50, ge=1, le=200),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        items = await rt.repo.search_turns(card_id, q, limit=limit)
        return {
            "card_id": card_id,
            "query": q,
            "total": len(items),
            "items": items,
        }

    @router.get("/cards/{card_id}/turns/export")
    async def export_turns_endpoint(
        card_id: str,
        request: Request,
        fmt: Literal["markdown", "json"] = Query(default="markdown", alias="format"),
        include_thinking: bool = Query(default=False),
    ) -> Response:
        rt = _get_runtime(request)
        try:
            raw, filename, media_type = await export_card_turns(
                rt,
                card_id,
                fmt=fmt,
                include_thinking=include_thinking,
            )
        except Exception as exc:
            raise _map_domain_error(exc) from exc
        return Response(
            content=raw,
            media_type=media_type,
            headers={"Content-Disposition": _content_disposition_attachment(filename)},
        )

    @router.get("/cards/{card_id}/turns")
    async def list_turns(
        card_id: str,
        request: Request,
        before: int | None = Query(default=None),
        limit: int = Query(default=50, ge=1, le=200),
        debug: bool = Query(default=False),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        turns = await rt.repo.list_turns(card_id, before_index=before, limit=limit)
        return [_serialize_turn_for_view(t, debug=debug) for t in turns]

    @router.post("/cards/{card_id}/turns")
    async def submit_turn(
        card_id: str,
        body: SubmitTurnRequest,
        request: Request,
        debug: bool = Query(default=False),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if not body.continue_scene:
            if isinstance(body.content, str) and not body.content.strip():
                raise HTTPException(status_code=422, detail="发送内容不能为空（若需免输入推进剧情请开启 continue_scene）")
            if isinstance(body.content, list) and not any(
                isinstance(b, dict)
                and (
                    (b.get("type") == "text" and str(b.get("text", "")).strip())
                    or b.get("type") in ("image", "media_ref")
                )
                for b in body.content
            ):
                raise HTTPException(status_code=422, detail="发送内容不能为空（若需免输入推进剧情请开启 continue_scene）")
        try:
            turn = await rt.orchestrator.submit_user_turn(
                card_id,
                body.content,
                force_director=body.force_director,
                hint=body.hint,
                continue_scene=body.continue_scene,
            )
            return _serialize_turn_for_view(turn, debug=debug)
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.post("/cards/{card_id}/turns/abort")
    async def abort_turn(card_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            res = rt.orchestrator.abort_turn(card_id)
            aborted = await res if inspect.isawaitable(res) else bool(res)
            return {"card_id": card_id, "aborted": bool(aborted)}
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.post("/cards/{card_id}/turns/regenerate")
    async def regenerate_turn(
        card_id: str,
        body: RegenerateRequest,
        request: Request,
        debug: bool = Query(default=False),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            turn = await rt.orchestrator.regenerate_last_turn(
                card_id,
                mode=body.mode,
                hint=body.hint,
            )
            return _serialize_turn_for_view(turn, debug=debug)
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.patch("/cards/{card_id}/turns/{turn_id}")
    async def edit_turn_assistant_text(
        card_id: str,
        turn_id: str,
        body: TurnEditRequest,
        request: Request,
        debug: bool = Query(default=False),
    ) -> dict[str, Any]:
        """直接微调指定轮次的 AI 回复正文（保留思考块与媒体引用块不变）。"""
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        cleaned_text = body.text.strip()
        if not cleaned_text:
            raise HTTPException(status_code=422, detail="回复内容不能为空")

        async with rt.orchestrator.get_card_lock(card_id):
            turn = await rt.repo.get_turn(turn_id)
            if turn is None or turn.card_id != card_id:
                raise HTTPException(status_code=404, detail=f"对话轮次不存在: {turn_id}")
            if turn.status == "running":
                raise HTTPException(status_code=409, detail="该轮次仍在生成中，请待生成完成后再编辑")

            existing_blocks = list(turn.assistant_content or [])
            new_blocks: list[dict[str, Any]] = []
            text_inserted = False
            for blk in existing_blocks:
                if isinstance(blk, dict) and blk.get("type") == "text":
                    if not text_inserted:
                        new_blocks.append({"type": "text", "text": cleaned_text})
                        text_inserted = True
                else:
                    new_blocks.append(blk)
            if not text_inserted:
                new_blocks.append({"type": "text", "text": cleaned_text})

            updated_fields: dict[str, Any] = {"assistant_content": new_blocks}
            if turn.variants and 0 <= turn.active_variant_index < len(turn.variants):
                synced_variants = [dict(v) for v in turn.variants]
                synced_variants[turn.active_variant_index] = {
                    **synced_variants[turn.active_variant_index],
                    "assistant_content": new_blocks,
                }
                updated_fields["variants"] = synced_variants

            updated = await rt.repo.update_turn(turn_id, **updated_fields)
            if updated is None:
                raise HTTPException(status_code=404, detail=f"对话轮次不存在: {turn_id}")

        await rt.ws_manager.emit_sync_event(
            rt.repo,
            "turn_updated",
            {
                "card_id": card_id,
                "turn_id": updated.id,
                "turn_index": updated.turn_index,
                "reason": "manual_edit",
            },
            card_id=card_id,
        )
        return _serialize_turn_for_view(updated, debug=debug)

    @router.post("/cards/{card_id}/turns/{turn_id}/variant")
    async def select_turn_variant_endpoint(
        card_id: str,
        turn_id: str,
        body: SelectTurnVariantRequest,
        request: Request,
        debug: bool = Query(default=False),
    ) -> dict[str, Any]:
        """在最新一轮的多个重生成候选版本间切换，并同步还原对应 Git 状态与世界书快照。"""
        rt = _get_runtime(request)
        try:
            updated = await rt.orchestrator.select_turn_variant(
                card_id,
                turn_id,
                body.index,
            )
            return _serialize_turn_for_view(updated, debug=debug)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.post("/cards/{card_id}/rewind")
    async def rewind_card(
        card_id: str,
        body: RewindRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            return await rt.orchestrator.rewind_to_turn(card_id, body.target_turn_index)
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    # --- 3. 供应商、模型与热更新槽位 ---

    @router.get("/providers")
    async def list_providers(request: Request) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        providers = await rt.repo.list_providers()
        return [_serialize_provider_safe(p) for p in providers]

    @router.post("/providers", status_code=201)
    async def create_provider(body: ProviderCreateRequest, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        encoded_key = _encode_api_key_for_storage(body.api_key, rt)
        candidate = _validate_provider_candidate(
            ProviderRecord(
                id=body.id.strip(),
                display_name=body.display_name,
                api_type=body.api_type,
                base_url=body.base_url,
                api_key_enc=encoded_key,
                extra_headers=body.extra_headers,
                compat_json=body.compat_json,
                enabled=body.enabled,
                updated_at=now_ts(),
            )
        )
        rec = await rt.repo.upsert_provider(candidate)
        await rt.llm_registry.reload_from_db(rt.db)
        return _serialize_provider_safe(rec)

    @router.patch("/providers/{provider_id}")
    async def patch_provider(
        provider_id: str,
        body: ProviderPatchRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        existing = await rt.repo.get_provider(provider_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"供应商不存在: {provider_id}")

        updates = body.model_dump(exclude_unset=True)
        if "api_key" in updates:
            raw_key = updates.pop("api_key")
            if raw_key is not None:
                updates["api_key_enc"] = _encode_api_key_for_storage(raw_key, rt)

        merged = _validate_provider_candidate(existing.model_copy(update=updates))
        saved = await rt.repo.upsert_provider(merged)
        await rt.llm_registry.reload_from_db(rt.db)
        return _serialize_provider_safe(saved)

    @router.delete("/providers/{provider_id}")
    async def delete_provider(
        provider_id: str,
        request: Request,
        force: bool = Query(default=False),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_provider(provider_id) is None:
            raise HTTPException(status_code=404, detail=f"供应商不存在: {provider_id}")
        referencing_slots = await rt.repo.find_slots_referencing_provider(provider_id)
        if referencing_slots and not force:
            conflicting_slots = [
                {
                    "scope_id": s.scope_id,
                    "slot_name": s.slot_name,
                    "model_id": s.model_id,
                }
                for s in referencing_slots
            ]
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "message": f"供应商 {provider_id} 下的模型仍被 {len(conflicting_slots)} 个槽位引用，无法直接删除；如需强制解除绑定并删除请传 force=true",
                    "conflicting_slots": conflicting_slots,
                },
            )
        deleted = await rt.repo.delete_provider(provider_id, force=force)
        if not deleted:
            raise HTTPException(status_code=404, detail=f"供应商不存在: {provider_id}")
        await rt.llm_registry.reload_from_db(rt.db)
        return {
            "deleted": True,
            "id": provider_id,
            "cleared_slots": len(referencing_slots) if force else 0,
        }

    @router.post("/providers/{provider_id}/fetch-models")
    async def fetch_provider_models(provider_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_provider(provider_id) is None:
            raise HTTPException(status_code=404, detail=f"供应商不存在: {provider_id}")
        await rt.llm_registry.reload_from_db(rt.db)
        existing_models = await rt.repo.list_models(provider_id=provider_id)
        existing_names = {m.model_name for m in existing_models}
        try:
            return await rt.llm_registry.fetch_remote_models(
                provider_id,
                existing_model_names=existing_names,
            )
        except ApiKeyResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except SlotResolutionError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except LLMRegistryError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @router.post("/providers/{provider_id}/probe-json")
    async def probe_provider_model_json(
        provider_id: str,
        body: ProbeJsonRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_provider(provider_id) is None:
            raise HTTPException(status_code=404, detail=f"供应商不存在: {provider_id}")
        await rt.llm_registry.reload_from_db(rt.db)
        try:
            return await rt.llm_registry.probe_json_output_support(
                provider_id,
                body.model_name.strip(),
            )
        except ApiKeyResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except SlotResolutionError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except LLMRegistryError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @router.get("/models")
    async def list_models(
        request: Request,
        provider_id: str | None = Query(default=None),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        models = await rt.repo.list_models(provider_id=provider_id)
        return [m.model_dump() for m in models]

    @router.post("/models/batch", status_code=201)
    async def batch_create_models(body: ModelBatchCreateRequest, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        checked_providers: set[str] = set()
        saved_models: list[dict[str, Any]] = []
        for item in body.models:
            if item.provider_id not in checked_providers:
                if await rt.repo.get_provider(item.provider_id) is None:
                    raise HTTPException(status_code=400, detail=f"所属供应商不存在: {item.provider_id}")
                checked_providers.add(item.provider_id)
            model_id = item.id or f"{item.provider_id}/{item.model_name}"
            saved = await rt.repo.upsert_model(
                ModelRecord(
                    id=model_id,
                    provider_id=item.provider_id,
                    model_name=item.model_name,
                    context_window=item.context_window,
                    max_output_tokens=item.max_output_tokens,
                    supports_vision=item.supports_vision,
                    supports_reasoning=item.supports_reasoning,
                    default_thinking_level=item.default_thinking_level,
                    cache_retention=item.cache_retention,
                    json_output_mode=item.json_output_mode,
                    input_price_per_m=item.input_price_per_m,
                    output_price_per_m=item.output_price_per_m,
                )
            )
            saved_models.append(saved.model_dump())
        await rt.llm_registry.reload_from_db(rt.db)
        return {"count": len(saved_models), "models": saved_models}

    @router.post("/models/{model_id:path}/probe-json")
    async def probe_registered_model_json(
        model_id: str,
        request: Request,
        apply: bool = Query(default=True),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        existing = await rt.repo.get_model(model_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"模型不存在: {model_id}")
        await rt.llm_registry.reload_from_db(rt.db)
        try:
            result = await rt.llm_registry.probe_json_output_support(
                existing.provider_id,
                existing.model_name,
            )
        except ApiKeyResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except SlotResolutionError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except LLMRegistryError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

        updated_model = existing
        if apply and result.get("ok") and result.get("recommended_mode"):
            updated_model = await rt.repo.upsert_model(
                existing.model_copy(update={"json_output_mode": result["recommended_mode"]})
            )
            await rt.llm_registry.reload_from_db(rt.db)
        return {
            **result,
            "applied": bool(apply and result.get("ok") and result.get("recommended_mode")),
            "model": updated_model.model_dump(),
        }

    @router.post("/models", status_code=201)
    async def create_model(body: ModelCreateRequest, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_provider(body.provider_id) is None:
            raise HTTPException(status_code=400, detail=f"所属供应商不存在: {body.provider_id}")
        model_id = body.id or f"{body.provider_id}/{body.model_name}"
        saved = await rt.repo.upsert_model(
            ModelRecord(
                id=model_id,
                provider_id=body.provider_id,
                model_name=body.model_name,
                context_window=body.context_window,
                max_output_tokens=body.max_output_tokens,
                supports_vision=body.supports_vision,
                supports_reasoning=body.supports_reasoning,
                default_thinking_level=body.default_thinking_level,
                cache_retention=body.cache_retention,
                json_output_mode=body.json_output_mode,
                input_price_per_m=body.input_price_per_m,
                output_price_per_m=body.output_price_per_m,
            )
        )
        await rt.llm_registry.reload_from_db(rt.db)
        return saved.model_dump()

    @router.patch("/models/{model_id:path}")
    async def patch_model(
        model_id: str,
        body: ModelPatchRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        existing = await rt.repo.get_model(model_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"模型不存在: {model_id}")
        updates = body.model_dump(exclude_unset=True)
        saved = await rt.repo.upsert_model(existing.model_copy(update=updates))
        await rt.llm_registry.reload_from_db(rt.db)
        return saved.model_dump()

    @router.delete("/models/{model_id:path}")
    async def delete_model(
        model_id: str,
        request: Request,
        force: bool = Query(default=False),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_model(model_id) is None:
            raise HTTPException(status_code=404, detail=f"模型不存在: {model_id}")
        referencing_slots = await rt.repo.find_slots_referencing_model(model_id)
        if referencing_slots and not force:
            conflicting_slots = [
                {
                    "scope_id": s.scope_id,
                    "slot_name": s.slot_name,
                    "model_id": s.model_id,
                }
                for s in referencing_slots
            ]
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "message": f"模型 {model_id} 仍被 {len(conflicting_slots)} 个槽位引用，无法直接删除；如需强制解除绑定并删除请传 force=true",
                    "conflicting_slots": conflicting_slots,
                },
            )
        deleted = await rt.repo.delete_model(model_id, force=force)
        if not deleted:
            raise HTTPException(status_code=404, detail=f"模型不存在: {model_id}")
        await rt.llm_registry.reload_from_db(rt.db)
        return {
            "deleted": True,
            "id": model_id,
            "cleared_slots": len(referencing_slots) if force else 0,
        }

    @router.get("/model-slots/{scope_id}")
    async def get_model_slots(scope_id: str, request: Request) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        slots = await rt.repo.list_model_slots(scope_id=scope_id)
        return [s.model_dump() for s in slots]

    @router.put("/model-slots/{scope_id}")
    async def put_model_slots(
        scope_id: str,
        body: ModelSlotsPutRequest,
        request: Request,
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        if scope_id != "__global__":
            try:
                validated_scope = _validate_card_id(scope_id)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            if await rt.repo.get_card(validated_scope) is None:
                raise HTTPException(status_code=404, detail=f"作用域对应的角色卡不存在: {validated_scope}")
            scope_id = validated_scope

        # 单事务落库前完成全量校验并按 slot_name 去重收敛
        provider_cache: dict[str, ProviderRecord | None] = {}
        final_ops: dict[SlotName, ModelSlotRecord | None] = {}
        ts = now_ts()
        for item in body.slots:
            if item.model_id is None:
                final_ops[item.slot_name] = None
                continue
            model = await rt.repo.get_model(item.model_id)
            if model is None:
                raise HTTPException(status_code=400, detail=f"目标模型不存在: {item.model_id}")
            if model.provider_id not in provider_cache:
                provider_cache[model.provider_id] = await rt.repo.get_provider(model.provider_id)
            provider = provider_cache[model.provider_id]
            if provider is None or not provider.enabled:
                raise HTTPException(
                    status_code=400,
                    detail=f"目标模型 {item.model_id} 所属供应商未启用或不存在: {model.provider_id}",
                )
            final_ops[item.slot_name] = ModelSlotRecord(
                scope_id=scope_id,
                slot_name=item.slot_name,
                model_id=item.model_id,
                temperature=item.temperature,
                thinking_level=item.thinking_level,
                updated_at=ts,
            )

        upserts = [rec for rec in final_ops.values() if rec is not None]
        deletes: list[SlotName] = [slot_name for slot_name, rec in final_ops.items() if rec is None]

        updated = await rt.repo.replace_scope_model_slots(
            scope_id,
            upserts=upserts,
            deletes=deletes,
        )
        await rt.llm_registry.reload_from_db(rt.db)
        return [s.model_dump() for s in updated]

    # --- 4. 运维、技能、MCP、离线同步与多媒体 ---

    @router.post("/cards/{card_id}/dream")
    async def trigger_dream(card_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            return await rt.dreamer.run_dream(card_id, manual=True)
        except SlotResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            recovery_job = await rt.scheduler.enqueue_recovery_job(
                card_id,
                "dream",
                error_message=str(exc),
                error_type=exc.__class__.__name__,
                extra_payload={"manual": True},
            )
            raise HTTPException(
                status_code=502,
                detail=f"做梦执行失败（{exc}），已自动创建补偿重试任务 {recovery_job.id}，将在后台自动重试以确保不漏执行",
            ) from exc

    @router.post("/cards/{card_id}/compact")
    async def trigger_compact(
        card_id: str,
        request: Request,
        force: bool = Query(default=True),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            compaction = await rt.compactor.compact_card(card_id, force=force)
        except SlotResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            recovery_job = await rt.scheduler.enqueue_recovery_job(
                card_id,
                "compact",
                error_message=str(exc),
                error_type=exc.__class__.__name__,
                extra_payload={"force": force},
            )
            raise HTTPException(
                status_code=502,
                detail=f"上下文压缩执行失败（{exc}），已自动创建补偿重试任务 {recovery_job.id}，将在后台自动重试以确保不断档",
            ) from exc
        if compaction is None:
            return {"compacted": False, "compaction": None}
        return {"compacted": True, "compaction": compaction.model_dump()}

    @router.post("/cards/{card_id}/heartbeat/trigger")
    async def trigger_heartbeat(card_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            return await rt.scheduler.trigger_heartbeat_now(card_id)
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/jobs")
    async def list_jobs(
        request: Request,
        card_id: str | None = Query(default=None),
        job_type: JobType | None = Query(default=None),
        job_status: JobStatus | None = Query(default=None, alias="status"),
        limit: int = Query(default=200, ge=1, le=1000),
        offset: int = Query(default=0, ge=0),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        jobs = await rt.repo.list_jobs(
            card_id=card_id,
            job_type=job_type,
            status=job_status,
            limit=limit,
            offset=offset,
        )
        return [j.model_dump() for j in jobs]

    @router.post("/jobs/retry-failed")
    async def retry_failed_jobs(
        request: Request,
        card_id: str | None = Query(default=None),
        job_type: JobType | None = Query(default=None),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        retried = await rt.scheduler.retry_failed_jobs(card_id=card_id, job_type=job_type)
        return {
            "count": len(retried),
            "jobs": [j.model_dump() for j in retried],
        }

    @router.delete("/jobs/history")
    async def clear_jobs_history(
        request: Request,
        card_id: str | None = Query(default=None),
        job_status: Literal["done", "cancelled", "failed"] | None = Query(
            default=None, alias="status"
        ),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        deleted_count = await rt.repo.clear_finished_jobs(card_id=card_id, status=job_status)
        return {"deleted_count": deleted_count}

    @router.post("/jobs/{job_id}/cancel")
    async def cancel_single_job(job_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        existing = await rt.repo.get_job(job_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"任务不存在: {job_id}")
        if existing.status != "pending":
            raise HTTPException(
                status_code=409,
                detail=f"仅支持取消待执行（pending）状态的任务，当前状态为 {existing.status}",
            )
        cancelled = await rt.repo.cancel_job(job_id)
        if cancelled is None:
            raise HTTPException(status_code=409, detail="任务状态已变更，无法取消")
        return cancelled.model_dump()

    @router.post("/jobs/{job_id}/retry")
    async def retry_single_job(
        job_id: str,
        request: Request,
        run_now: bool = Query(default=False),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            updated = await rt.scheduler.retry_job(job_id, run_now=run_now)
            return updated.model_dump()
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/settings/runtime")
    async def get_runtime_settings(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        saved_cron = await rt.repo.get_app_setting("default_dream_cron")
        default_dream_cron = (
            str(saved_cron).strip()
            if isinstance(saved_cron, str) and saved_cron.strip()
            else rt.settings.default_dream_cron
        )
        saved_ratio = await rt.repo.get_app_setting("default_compact_ratio")
        default_compact_ratio = (
            float(saved_ratio)
            if isinstance(saved_ratio, (int, float)) and 0.0 < float(saved_ratio) <= 1.0
            else 0.90
        )
        fts_recall_max_tokens = await rt.repo.get_fts_recall_max_tokens(
            default=rt.settings.fts_recall_max_tokens
        )
        saved_llm_timeout = await rt.repo.get_app_setting("llm_timeout_seconds")
        llm_timeout_seconds = (
            int(saved_llm_timeout)
            if isinstance(saved_llm_timeout, (int, float)) and 30 <= float(saved_llm_timeout) <= 1800
            else int(round(rt.settings.llm_timeout_seconds))
        )
        saved_state_timeout = await rt.repo.get_app_setting("state_agent_timeout_seconds")
        state_agent_timeout_seconds = (
            int(saved_state_timeout)
            if isinstance(saved_state_timeout, (int, float)) and 15 <= float(saved_state_timeout) <= 600
            else int(round(rt.settings.state_agent_timeout_seconds))
        )
        default_style_preset_id = await rt.repo.get_default_style_preset_id()
        return {
            "default_dream_cron": default_dream_cron,
            "default_compact_ratio": default_compact_ratio,
            "fts_recall_max_tokens": fts_recall_max_tokens,
            "llm_timeout_seconds": llm_timeout_seconds,
            "state_agent_timeout_seconds": state_agent_timeout_seconds,
            "default_style_preset_id": default_style_preset_id,
        }

    @router.patch("/settings/runtime")
    async def patch_runtime_settings(
        body: RuntimeSettingsPatchRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        updates = body.model_dump(exclude_unset=True)

        if "default_dream_cron" in updates:
            raw_cron = updates["default_dream_cron"]
            if not isinstance(raw_cron, str) or not raw_cron.strip():
                raise HTTPException(status_code=400, detail="default_dream_cron 不能为空")
            cleaned_cron = raw_cron.strip()
            if not croniter.is_valid(cleaned_cron):
                raise HTTPException(status_code=400, detail=f"非法的 Cron 表达式: {raw_cron!r}")
            await rt.repo.set_app_setting("default_dream_cron", cleaned_cron)
            rt.settings.default_dream_cron = cleaned_cron

            # 同步刷新所有未单卡覆写 cron_expr 的角色卡做梦调度任务
            cards = await rt.repo.list_cards()
            for card in cards:
                if not (card.dream_config.cron_expr or "").strip():
                    await rt.scheduler.ensure_dream_job(card.id)

        if "default_compact_ratio" in updates:
            raw_ratio = updates["default_compact_ratio"]
            if raw_ratio is None:
                raise HTTPException(status_code=400, detail="default_compact_ratio 不能为空")
            await rt.repo.set_app_setting("default_compact_ratio", float(raw_ratio))

        if "fts_recall_max_tokens" in updates:
            raw_recall_tokens = updates["fts_recall_max_tokens"]
            if raw_recall_tokens is None:
                raise HTTPException(status_code=400, detail="fts_recall_max_tokens 不能为空")
            await rt.repo.set_app_setting("fts_recall_max_tokens", int(raw_recall_tokens))
            rt.settings.fts_recall_max_tokens = int(raw_recall_tokens)

        if "llm_timeout_seconds" in updates:
            raw_llm_timeout = updates["llm_timeout_seconds"]
            if raw_llm_timeout is None:
                raise HTTPException(status_code=400, detail="llm_timeout_seconds 不能为空")
            val_llm = int(raw_llm_timeout)
            await rt.repo.set_app_setting("llm_timeout_seconds", val_llm)
            rt.settings.llm_timeout_seconds = float(val_llm)
            setter = getattr(rt.llm_registry, "set_default_timeout_seconds", None)
            if callable(setter):
                setter(float(val_llm))

        if "state_agent_timeout_seconds" in updates:
            raw_state_timeout = updates["state_agent_timeout_seconds"]
            if raw_state_timeout is None:
                raise HTTPException(status_code=400, detail="state_agent_timeout_seconds 不能为空")
            val_state = int(raw_state_timeout)
            await rt.repo.set_app_setting("state_agent_timeout_seconds", val_state)
            rt.settings.state_agent_timeout_seconds = float(val_state)
            if hasattr(rt.orchestrator, "state_agent") and rt.orchestrator.state_agent is not None:
                rt.orchestrator.state_agent.timeout_seconds = float(val_state)

        if "default_style_preset_id" in updates:
            raw_pid = updates["default_style_preset_id"]
            cleaned_pid = (str(raw_pid).strip() or None) if raw_pid is not None else None
            if cleaned_pid is not None:
                found = await rt.repo.get_style_preset(cleaned_pid)
                if found is None:
                    raise HTTPException(status_code=404, detail=f"文风预设不存在: {cleaned_pid}")
            await rt.repo.set_default_style_preset_id(cleaned_pid)
            await rt.ws_manager.emit_sync_event(
                rt.repo,
                "card_updated",
                {"reason": "default_style_preset_changed", "default_style_preset_id": cleaned_pid},
                card_id=None,
            )

        return await get_runtime_settings(request)

    @router.get("/settings/agent-prompts")
    async def get_agent_pinned_prompts(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        saved = await rt.repo.get_app_setting(AGENT_PINNED_SYSTEM_PROMPTS_SETTING_KEY)
        normalized = rt.llm_registry.set_pinned_system_prompts(
            saved if isinstance(saved, dict) else None
        )
        return {"prompts": normalized}

    @router.patch("/settings/agent-prompts")
    async def patch_agent_pinned_prompts(
        body: AgentPinnedPromptsPatchRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        saved = await rt.repo.get_app_setting(AGENT_PINNED_SYSTEM_PROMPTS_SETTING_KEY)
        merged: dict[str, Any] = dict(
            normalize_pinned_system_prompts(saved if isinstance(saved, dict) else None)
        )
        updates = body.model_dump(exclude_unset=True)

        max_prompt_chars = 50000
        if "apply_to_all" in updates and updates["apply_to_all"] is not None:
            raw_all = updates["apply_to_all"]
            if len(raw_all) > max_prompt_chars:
                raise HTTPException(
                    status_code=400,
                    detail=f"置顶系统提示词长度不能超过 {max_prompt_chars} 字符",
                )
            for slot in ALL_SLOT_NAMES:
                merged[slot] = raw_all

        if "prompts" in updates and updates["prompts"] is not None:
            for slot, text in updates["prompts"].items():
                if len(text) > max_prompt_chars:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Agent {slot!r} 置顶系统提示词长度不能超过 {max_prompt_chars} 字符",
                    )
                merged[slot] = text

        normalized = normalize_pinned_system_prompts(merged)
        await rt.repo.set_app_setting(AGENT_PINNED_SYSTEM_PROMPTS_SETTING_KEY, normalized)
        rt.llm_registry.set_pinned_system_prompts(normalized)
        return {"prompts": normalized}

    # =========================================================================
    # 酒馆文风预设库管理（Style Presets CRUD / 导入 / 导出）
    # =========================================================================

    @router.get("/style-presets")
    async def list_style_presets(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        presets = await rt.repo.list_style_presets()
        default_id = await rt.repo.get_default_style_preset_id()
        return {
            "presets": [
                _serialize_style_preset_summary(p, default_preset_id=default_id)
                for p in presets
            ],
            "default_style_preset_id": default_id,
        }

    @router.get("/style-presets/{preset_id}")
    async def get_style_preset(preset_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        preset = await rt.repo.get_style_preset(preset_id)
        if preset is None:
            raise HTTPException(status_code=404, detail=f"文风预设不存在: {preset_id}")
        default_id = await rt.repo.get_default_style_preset_id()
        return _serialize_style_preset_detail(preset, default_preset_id=default_id)

    @router.post("/style-presets/import")
    async def import_style_preset_file(
        request: Request,
        file: UploadFile = File(...),
        name: str | None = Form(default=None),
        set_as_default: bool = Form(default=False),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        raw_bytes = await _read_upload_bounded(
            file,
            max_bytes=MAX_ST_PRESET_BYTES,
            label="酒馆文风预设文件",
        )
        try:
            parsed = parse_sillytavern_preset(
                raw_bytes,
                filename=file.filename or "",
                preset_name_override=(name.strip() if isinstance(name, str) and name.strip() else None),
            )
        except STPresetParseError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        saved = await rt.repo.upsert_style_preset(parsed)
        if set_as_default:
            await rt.repo.set_default_style_preset_id(saved.id)
        default_id = await rt.repo.get_default_style_preset_id()
        await rt.ws_manager.emit_sync_event(
            rt.repo,
            "card_updated",
            {"reason": "style_preset_imported", "preset_id": saved.id},
            card_id=None,
        )
        return _serialize_style_preset_detail(saved, default_preset_id=default_id)

    @router.patch("/style-presets/{preset_id}")
    async def patch_style_preset(
        preset_id: str,
        body: StylePresetPatchRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        existing = await rt.repo.get_style_preset(preset_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"文风预设不存在: {preset_id}")

        fields_set = body.model_fields_set
        next_name = existing.name
        next_desc = existing.description
        next_prompts = list(existing.prompts)
        next_sampling = existing.sampling
        next_policy = existing.policy
        next_regex = list(existing.regex_rules)

        if "name" in fields_set:
            if not body.name or not body.name.strip():
                raise HTTPException(status_code=422, detail="文风预设名称不能为空")
            next_name = body.name.strip()

        if "description" in fields_set and body.description is not None:
            next_desc = body.description.strip()

        if "prompts" in fields_set and body.prompts is not None:
            try:
                next_prompts = [StylePresetPromptItem.model_validate(x) for x in body.prompts]
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=f"prompts 列表格式非法: {exc}") from exc

        if "apply_profile" in fields_set and body.apply_profile is not None:
            if body.apply_profile == "default":
                next_prompts = [
                    p.model_copy(update={"enabled": p.default_enabled}) for p in next_prompts
                ]
            elif body.apply_profile == "lite" and existing.lite_identifiers:
                lite_set = set(existing.lite_identifiers)
                voice_group_ids: set[str] = set()
                for g in existing.ui_groups:
                    if g.id.startswith("voice_"):
                        for opt in g.items:
                            voice_group_ids.add(opt.identifier)
                if voice_group_ids:
                    next_prompts = [
                        p.model_copy(update={"enabled": p.identifier in lite_set})
                        if p.identifier in voice_group_ids
                        else p
                        for p in next_prompts
                    ]

        if "toggle_map" in fields_set and body.toggle_map:
            tmap = body.toggle_map
            # 维护单选组互斥：若某个单选组内有项被显式设为 True，自动关闭同组其余未显式设 True 的项
            auto_off: set[str] = set()
            for g in existing.ui_groups:
                if g.kind != "radio":
                    continue
                g_ids = [opt.identifier for opt in g.items]
                turned_on = [gid for gid in g_ids if tmap.get(gid) is True]
                if turned_on:
                    for gid in g_ids:
                        if gid not in turned_on:
                            auto_off.add(gid)
            updated_prompts: list[StylePresetPromptItem] = []
            for p in next_prompts:
                if p.identifier in tmap:
                    updated_prompts.append(p.model_copy(update={"enabled": bool(tmap[p.identifier])}))
                elif p.identifier in auto_off:
                    updated_prompts.append(p.model_copy(update={"enabled": False}))
                else:
                    updated_prompts.append(p)
            next_prompts = updated_prompts

        if "content_map" in fields_set and body.content_map:
            cmap = body.content_map
            next_prompts = [
                p.model_copy(update={"content": cmap[p.identifier]})
                if p.identifier in cmap
                else p
                for p in next_prompts
            ]

        if "slot_override_map" in fields_set and body.slot_override_map:
            smap = body.slot_override_map
            next_prompts = [
                p.model_copy(update={"slot_override": smap[p.identifier]})
                if p.identifier in smap
                else p
                for p in next_prompts
            ]

        if "sampling" in fields_set and body.sampling is not None:
            merged_sampling = {**existing.sampling.model_dump(), **body.sampling}
            try:
                next_sampling = StylePresetSampling.model_validate(merged_sampling)
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=f"sampling 配置非法: {exc}") from exc

        if "policy" in fields_set and body.policy is not None:
            merged_policy = {**existing.policy.model_dump(), **body.policy}
            try:
                next_policy = StylePresetPolicy.model_validate(merged_policy)
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=f"policy 配置非法: {exc}") from exc

        if "regex_rules" in fields_set and body.regex_rules is not None:
            try:
                next_regex = [StylePresetRegexRule.model_validate(r) for r in body.regex_rules]
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=f"regex_rules 配置非法: {exc}") from exc

        updated = await rt.repo.upsert_style_preset(
            existing.model_copy(
                update={
                    "name": next_name,
                    "description": next_desc,
                    "prompts": next_prompts,
                    "sampling": next_sampling,
                    "policy": next_policy,
                    "regex_rules": next_regex,
                }
            )
        )
        await rt.repo.invalidate_cards_frozen_prompt_for_preset(updated.id)
        await rt.ws_manager.emit_sync_event(
            rt.repo,
            "card_updated",
            {"reason": "style_preset_updated", "preset_id": updated.id},
            card_id=None,
        )
        default_id = await rt.repo.get_default_style_preset_id()
        return _serialize_style_preset_detail(updated, default_preset_id=default_id)

    @router.delete("/style-presets/{preset_id}")
    async def delete_style_preset(preset_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        deleted = await rt.repo.delete_style_preset(preset_id)
        if not deleted:
            raise HTTPException(status_code=404, detail=f"文风预设不存在: {preset_id}")
        await rt.ws_manager.emit_sync_event(
            rt.repo,
            "card_updated",
            {"reason": "style_preset_deleted", "preset_id": preset_id},
            card_id=None,
        )
        return {"deleted": True, "id": preset_id}

    @router.get("/style-presets/{preset_id}/export")
    async def export_style_preset_json(preset_id: str, request: Request) -> Response:
        rt = _get_runtime(request)
        preset = await rt.repo.get_style_preset(preset_id)
        if preset is None:
            raise HTTPException(status_code=404, detail=f"文风预设不存在: {preset_id}")
        # 导出为标准 SillyTavern 兼容结构（便于二次导入或跨端迁移）
        export_payload: dict[str, Any] = {
            "name": preset.name,
            "prompts": [
                {
                    "identifier": p.identifier,
                    "name": p.name,
                    "role": p.role,
                    "content": p.content,
                    "marker": p.marker,
                    "enabled": p.enabled,
                    **(
                        {"injection_position": p.injection_position}
                        if p.injection_position is not None
                        else {}
                    ),
                    **(
                        {"injection_depth": p.injection_depth}
                        if p.injection_depth is not None
                        else {}
                    ),
                    **(
                        {"injection_order": p.injection_order}
                        if p.injection_order is not None
                        else {}
                    ),
                }
                for p in preset.prompts
            ],
            "prompt_order": [
                {
                    "character_id": 100001,
                    "order": [
                        {"identifier": p.identifier, "enabled": p.enabled}
                        for p in preset.prompts
                    ],
                }
            ],
        }
        if preset.sampling.temperature is not None:
            export_payload["temperature"] = preset.sampling.temperature
        if preset.sampling.top_p is not None:
            export_payload["top_p"] = preset.sampling.top_p
        if preset.sampling.frequency_penalty is not None:
            export_payload["frequency_penalty"] = preset.sampling.frequency_penalty
        if preset.sampling.presence_penalty is not None:
            export_payload["presence_penalty"] = preset.sampling.presence_penalty

        raw = json.dumps(export_payload, ensure_ascii=False, indent=2).encode("utf-8")
        safe_fname = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", preset.name).strip(". ") or preset.id
        encoded_name = quote(f"{safe_fname}.json")
        return Response(
            content=raw,
            media_type="application/json; charset=utf-8",
            headers={
                "Content-Disposition": f"attachment; filename=\"preset.json\"; filename*=UTF-8''{encoded_name}"
            },
        )

    def _scan_skills_payload(
        rt: Any,
        card_id: str | None,
        agent: Literal["main", "back"],
    ) -> list[dict[str, Any]]:
        if card_id:
            cid = _validate_card_id(card_id)
            ws_sub = "MainAgentWorkSpace" if agent == "main" else "BackAgentWorkSpace"
            cards_root = rt.settings.cards_dir.resolve()
            target_dir = (cards_root / cid / ws_sub / "Skills").resolve()
            try:
                target_dir.relative_to(cards_root)
            except ValueError as exc:
                raise ValueError(f"非法的角色卡技能目录: {card_id!r}") from exc
        else:
            target_dir = rt.settings.global_skills_dir

        discovered = discover_skills(target_dir, rt.settings.global_skills_dir)
        result: list[dict[str, Any]] = []
        for meta in discovered.values():
            issues = validate_skill_dir(meta.skill_dir)
            result.append(
                {
                    "name": meta.name,
                    "description": meta.description,
                    "license": meta.license,
                    "compatibility": meta.compatibility,
                    "allowed_tools": meta.allowed_tools,
                    "allowed_env": list(meta.allowed_env),
                    "metadata": meta.metadata,
                    "is_shared": meta.is_shared,
                    "issues": [{"level": i.level, "message": i.message} for i in issues],
                }
            )
        return result

    @router.get("/skills")
    async def list_skills(
        request: Request,
        card_id: str | None = Query(default=None),
        agent: Literal["main", "back"] = Query(default="main"),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        validated_card_id: str | None = None
        if card_id is not None:
            try:
                validated_card_id = _validate_card_id(card_id)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            if await rt.repo.get_card(validated_card_id) is None:
                raise HTTPException(status_code=404, detail=f"角色卡不存在: {validated_card_id}")
        return _scan_skills_payload(rt, validated_card_id, agent)

    @router.get("/skills/detail")
    async def get_skill_detail_endpoint(
        request: Request,
        name: str = Query(..., min_length=1),
        card_id: str | None = Query(default=None),
        agent: Literal["main", "back"] = Query(default="main"),
        file_path: str | None = Query(default=None),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if card_id is not None:
            try:
                validated_cid = _validate_card_id(card_id)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            if await rt.repo.get_card(validated_cid) is None:
                raise HTTPException(status_code=404, detail=f"角色卡不存在: {validated_cid}")
            ws_name = "MainAgentWorkSpace" if agent == "main" else "BackAgentWorkSpace"
            skills_root = rt.settings.cards_dir / validated_cid / ws_name / "Skills"
            global_dir = rt.settings.global_skills_dir
        else:
            skills_root = rt.settings.global_skills_dir
            global_dir = rt.settings.global_skills_dir
        try:
            return await asyncio.to_thread(
                read_skill_detail,
                skills_root,
                name,
                file_path=file_path,
                global_skills_dir=global_dir,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except SkillPathViolationError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.delete("/skills/{skill_name}")
    async def delete_skill_endpoint(
        skill_name: str,
        request: Request,
        scope: Literal["global", "card"] = Query(default="global"),
        card_id: str | None = Query(default=None),
        agent: Literal["main", "back"] = Query(default="main"),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            if scope == "global":
                removed_dir = await asyncio.to_thread(
                    delete_skill_dir,
                    rt.settings.global_skills_dir,
                    skill_name,
                    allow_shared_link=True,
                )
                cards = await rt.repo.list_cards()
                synced_cards = 0
                for card in cards:
                    cdir = rt.settings.cards_dir / card.id
                    if not cdir.is_dir():
                        continue
                    await asyncio.to_thread(
                        sync_shared_symlinks,
                        rt.settings.global_skills_dir,
                        cdir / "BackAgentWorkSpace" / "Skills",
                    )
                    await asyncio.to_thread(
                        sync_shared_symlinks,
                        rt.settings.global_skills_dir,
                        cdir / "MainAgentWorkSpace" / "Skills",
                    )
                    await rt.repo.mark_prefix_dirty(card.id)
                    await _refresh_card_frozen_prefix(rt, card.id, reason="skill_deleted")
                    synced_cards += 1
                skills = _scan_skills_payload(rt, None, "main")
                return {
                    "deleted": True,
                    "name": removed_dir,
                    "scope": "global",
                    "synced_cards": synced_cards,
                    "skills": skills,
                }

            cleaned_cid = _validate_card_id((card_id or "").strip())
            if await rt.repo.get_card(cleaned_cid) is None:
                raise HTTPException(status_code=404, detail=f"角色卡不存在: {cleaned_cid}")
            ws_name = "MainAgentWorkSpace" if agent == "main" else "BackAgentWorkSpace"
            skills_root = rt.settings.cards_dir / cleaned_cid / ws_name / "Skills"
            async with rt.orchestrator.get_card_lock(cleaned_cid):
                removed_dir = await asyncio.to_thread(
                    delete_skill_dir,
                    skills_root,
                    skill_name,
                    allow_shared_link=False,
                )
                await rt.repo.mark_prefix_dirty(cleaned_cid)
                await _refresh_card_frozen_prefix(
                    rt,
                    cleaned_cid,
                    lock_held=True,
                    reason="skill_deleted",
                )
            skills = _scan_skills_payload(rt, cleaned_cid, agent)
            return {
                "deleted": True,
                "name": removed_dir,
                "scope": "card",
                "card_id": cleaned_cid,
                "agent": agent,
                "synced_cards": 1,
                "skills": skills,
            }
        except HTTPException:
            raise
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except SkillPathViolationError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/skills/refresh")
    async def refresh_skills(
        request: Request,
        card_id: str | None = Query(default=None),
        agent: Literal["main", "back"] = Query(default="main"),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        rt.settings.ensure_workspace_layout()

        validated_card_id: str | None = None
        if card_id is not None:
            try:
                validated_card_id = _validate_card_id(card_id)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            card = await rt.repo.get_card(validated_card_id)
            if card is None:
                raise HTTPException(status_code=404, detail=f"角色卡不存在: {validated_card_id}")
            target_cards = [card]
        else:
            target_cards = await rt.repo.list_cards()

        synced_cards = 0
        for card in target_cards:
            card_dir = rt.settings.cards_dir / card.id
            if not card_dir.is_dir():
                continue
            await asyncio.to_thread(
                sync_shared_symlinks,
                rt.settings.global_skills_dir,
                card_dir / "BackAgentWorkSpace" / "Skills",
            )
            await asyncio.to_thread(
                sync_shared_symlinks,
                rt.settings.global_skills_dir,
                card_dir / "MainAgentWorkSpace" / "Skills",
            )
            await rt.repo.mark_prefix_dirty(card.id)
            await _refresh_card_frozen_prefix(rt, card.id, reason="skills_refreshed")
            synced_cards += 1

        skills = _scan_skills_payload(rt, validated_card_id, agent)
        return {
            "synced_cards": synced_cards,
            "count": len(skills),
            "skills": skills,
        }

    @router.post("/skills/import", status_code=201)
    async def import_skills_folder(
        request: Request,
        target_scope: Literal["global", "card"] = Form(default="global"),
        card_id: str | None = Form(default=None),
        agent: Literal["main", "back", "both"] = Form(default="main"),
        overwrite: bool = Form(default=False),
        relative_paths: str | None = Form(default=None),
        files: list[UploadFile] = File(...),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        rt.settings.ensure_workspace_layout()

        if not files:
            raise HTTPException(status_code=400, detail="请至少选择一个 Skill 文件夹内的文件")
        if len(files) > 500:
            raise HTTPException(status_code=400, detail="单次最多导入 500 个文件，请精简文件夹后重试")

        parsed_paths: list[str] | None = None
        if relative_paths:
            try:
                raw_list = json.loads(relative_paths)
                if not isinstance(raw_list, list) or not all(isinstance(p, str) for p in raw_list):
                    raise ValueError("relative_paths 必须为字符串数组")
                if len(raw_list) != len(files):
                    raise ValueError("relative_paths 数量与上传文件数量不一致")
                parsed_paths = raw_list
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=f"relative_paths 参数无效: {exc}") from exc

        # 确定目标落盘根目录列表
        target_roots: list[Any] = []
        cleaned_card_id = (card_id or "").strip() or None
        if target_scope == "global":
            target_roots = [rt.settings.global_skills_dir]
        else:
            if not cleaned_card_id:
                raise HTTPException(status_code=400, detail="导入至角色卡时必须指定 card_id")
            try:
                cleaned_card_id = _validate_card_id(cleaned_card_id)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            if await rt.repo.get_card(cleaned_card_id) is None:
                raise HTTPException(status_code=404, detail=f"角色卡不存在: {cleaned_card_id}")
            card_dir = rt.settings.cards_dir / cleaned_card_id
            if agent in ("main", "both"):
                target_roots.append(card_dir / "MainAgentWorkSpace" / "Skills")
            if agent in ("back", "both"):
                target_roots.append(card_dir / "BackAgentWorkSpace" / "Skills")

        # 读取全部上传文件内容（限制单文件 20MB / 总大小 50MB）
        max_single_bytes = 20 * 1024 * 1024
        max_total_bytes = 50 * 1024 * 1024
        total_bytes = 0
        uploaded_pairs: list[tuple[str, bytes]] = []
        for idx, upload in enumerate(files):
            rel = parsed_paths[idx] if parsed_paths is not None else (upload.filename or "")
            raw = await upload.read()
            if len(raw) > max_single_bytes:
                raise HTTPException(status_code=400, detail=f"文件超过单文件 20MB 上限: {rel}")
            total_bytes += len(raw)
            if total_bytes > max_total_bytes:
                raise HTTPException(status_code=400, detail="单次导入文件夹总大小超过 50MB 上限")
            uploaded_pairs.append((rel, raw))

        try:
            if target_scope == "card" and cleaned_card_id:
                async with rt.orchestrator.get_card_lock(cleaned_card_id):
                    imported = await asyncio.to_thread(
                        import_skill_files,
                        target_skills_roots=target_roots,
                        uploaded_files=uploaded_pairs,
                        overwrite=overwrite,
                    )
                    await rt.repo.mark_prefix_dirty(cleaned_card_id)
                    await _refresh_card_frozen_prefix(
                        rt,
                        cleaned_card_id,
                        lock_held=True,
                        reason="skills_imported",
                    )
                synced_cards = 1
                list_agent: Literal["main", "back"] = "back" if agent == "back" else "main"
                skills = _scan_skills_payload(rt, cleaned_card_id, list_agent)
            else:
                imported = await asyncio.to_thread(
                    import_skill_files,
                    target_skills_roots=target_roots,
                    uploaded_files=uploaded_pairs,
                    overwrite=overwrite,
                )
                # 自动同步共享软链接至所有角色卡并刷新冻结系统提示词
                cards = await rt.repo.list_cards()
                synced_cards = 0
                for card in cards:
                    cdir = rt.settings.cards_dir / card.id
                    if not cdir.is_dir():
                        continue
                    await asyncio.to_thread(
                        sync_shared_symlinks,
                        rt.settings.global_skills_dir,
                        cdir / "BackAgentWorkSpace" / "Skills",
                    )
                    await asyncio.to_thread(
                        sync_shared_symlinks,
                        rt.settings.global_skills_dir,
                        cdir / "MainAgentWorkSpace" / "Skills",
                    )
                    await rt.repo.mark_prefix_dirty(card.id)
                    await _refresh_card_frozen_prefix(rt, card.id, reason="skills_imported")
                    synced_cards += 1
                skills = _scan_skills_payload(rt, None, "main")
        except FileExistsError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except SkillPathViolationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        return {
            "target_scope": target_scope,
            "card_id": cleaned_card_id if target_scope == "card" else None,
            "agent": agent if target_scope == "card" else None,
            "imported_count": len(imported),
            "total_files": sum(int(item["file_count"]) for item in imported),
            "synced_cards": synced_cards,
            "imported_skills": imported,
            "skills": skills,
        }

    @router.get("/mcp/servers")
    async def list_mcp_servers(request: Request) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        return rt.mcp_hub.list_servers()

    @router.get("/mcp/image-status")
    async def get_image_mcp_status(request: Request) -> dict[str, Any]:
        """返回当前生图 MCP 服务的实时可用性状态与在线工具清单。"""
        rt = _get_runtime(request)
        return rt.mcp_hub.get_image_mcp_runtime_status()

    @router.post("/mcp/image-status/probe")
    async def probe_image_mcp_status(request: Request) -> dict[str, Any]:
        """立即对处于待机探活态的生图 MCP 发起一次快速探活并返回最新状态。"""
        rt = _get_runtime(request)
        await rt.mcp_hub.probe_standby_image_servers_if_stale(
            min_gap_seconds=0.0,
            wait_timeout=3.0,
        )
        return rt.mcp_hub.get_image_mcp_runtime_status()

    @router.put("/mcp/servers/{server_id}")
    async def upsert_mcp_server(
        server_id: str,
        body: MCPServerConfig,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            server = await rt.mcp_hub.upsert_server(server_id, body)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {
            "server": server,
            "servers": rt.mcp_hub.list_servers(),
        }

    @router.delete("/mcp/servers/{server_id}")
    async def delete_mcp_server(server_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            deleted = await rt.mcp_hub.delete_server(server_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if not deleted:
            raise HTTPException(status_code=404, detail=f"MCP Server 不存在: {server_id}")
        return {
            "deleted": True,
            "id": server_id,
            "servers": rt.mcp_hub.list_servers(),
        }

    @router.post("/mcp/servers/{server_id}/reconnect")
    async def reconnect_mcp_server(server_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            server = await rt.mcp_hub.reconnect_server(server_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return {
            "server": server,
            "servers": rt.mcp_hub.list_servers(),
        }

    @router.patch("/mcp/servers/{server_id}/enabled")
    async def toggle_mcp_server_enabled(
        server_id: str,
        body: dict[str, Any],
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if not isinstance(body, dict) or not isinstance(body.get("enabled"), bool):
            raise HTTPException(status_code=400, detail="请求体必须提供布尔字段 enabled")
        try:
            server = await rt.mcp_hub.set_server_enabled(server_id, body["enabled"])
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return {
            "server": server,
            "servers": rt.mcp_hub.list_servers(),
        }

    @router.patch("/mcp/servers/{server_id}/tools/{tool_name}")
    async def toggle_mcp_tool_enabled(
        server_id: str,
        tool_name: str,
        body: dict[str, Any],
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if not isinstance(body, dict) or not isinstance(body.get("enabled"), bool):
            raise HTTPException(status_code=400, detail="请求体必须提供布尔字段 enabled")
        try:
            server = await rt.mcp_hub.set_tool_enabled(server_id, tool_name, body["enabled"])
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return {
            "server": server,
            "servers": rt.mcp_hub.list_servers(),
        }

    @router.post("/mcp/reload")
    async def reload_mcp_servers(request: Request) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        return await rt.mcp_hub.reload()

    @router.get("/sync")
    async def get_sync_events(
        request: Request,
        after_seq: int = Query(default=0, ge=0),
        limit: int = Query(default=200, ge=1, le=500),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        # 多查 1 条判断 has_more
        rows = await rt.repo.list_sync_events(after_seq=after_seq, limit=limit + 1)
        has_more = len(rows) > limit
        page = rows[:limit]
        head_row = await rt.db.fetchone("SELECT COALESCE(MAX(seq_id), 0) AS head_seq FROM sync_events")
        head_seq = int(head_row["head_seq"]) if head_row else 0
        next_seq = page[-1].seq_id if page else after_seq
        epoch = await rt.repo.get_or_create_sync_epoch()
        return {
            "events": [e.model_dump() for e in page],
            "head_seq": head_seq,
            "next_seq": next_seq,
            "has_more": has_more,
            "epoch": epoch,
        }

    @router.get("/media")
    async def list_media_assets(
        request: Request,
        card_id: str | None = Query(default=None),
        media_status: str | None = Query(default=None, alias="status"),
        source: Literal["generated", "uploaded"] | None = Query(default=None),
        limit: int = Query(default=100, ge=1, le=500),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        assets = await rt.repo.list_media_assets(
            card_id=card_id,
            status=media_status,
            source=source,
            limit=limit,
            offset=offset,
        )
        total = await rt.repo.count_media_assets(
            card_id=card_id,
            status=media_status,
            source=source,
        )
        items = [
            {
                **a.model_dump(),
                "url": f"/api/v1/media/{a.id}",
            }
            for a in assets
        ]
        return {
            "items": items,
            "total": total,
            "limit": limit,
            "offset": offset,
            "has_more": offset + len(items) < total,
        }

    @router.get("/media/{media_id}")
    async def get_media_file(media_id: str, request: Request) -> FileResponse:
        rt = _get_runtime(request)
        asset = await rt.repo.get_media_asset(media_id)
        if asset is None:
            raise HTTPException(status_code=404, detail=f"媒体资源不存在: {media_id}")
        if asset.status != "ready":
            raise HTTPException(status_code=409, detail=f"媒体资源尚未就绪（状态: {asset.status}）")

        media_root = rt.settings.media_dir.resolve()
        target = (media_root / asset.rel_path).resolve()
        try:
            target.relative_to(media_root)
        except ValueError as exc:
            raise HTTPException(status_code=403, detail="媒体文件路径非法") from exc
        if not target.is_file():
            raise HTTPException(status_code=404, detail="媒体文件已丢失")
        return FileResponse(path=target, media_type=asset.mime_type)

    @router.delete("/media/{media_id}")
    async def delete_media_file(media_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        asset, affected_cards = await rt.repo.delete_media_asset(media_id)
        if asset is None:
            raise HTTPException(status_code=404, detail=f"媒体资源不存在: {media_id}")

        file_removed = False
        if asset.rel_path:
            media_root = rt.settings.media_dir.resolve()
            target = (media_root / asset.rel_path).resolve(strict=False)
            try:
                target.relative_to(media_root)
                if target.is_file():
                    await asyncio.to_thread(target.unlink)
                    file_removed = True
            except (ValueError, OSError):
                pass

        for cid in affected_cards:
            # 同步将解绑后的最新 image_gen_config 写回工作区 card.yaml（若存在），确保与 SQLite 一致
            try:
                refreshed_card = await rt.repo.get_card(cid)
                if refreshed_card is not None:
                    async with rt.orchestrator.get_card_lock(cid):
                        vfs = rt.orchestrator.get_card_vfs(cid)
                        raw_yaml = await vfs.read_file(AgentRole.ADMIN, "card.yaml")
                        meta = yaml.safe_load(raw_yaml)
                        if isinstance(meta, dict) and isinstance(meta.get("image_gen_config"), dict):
                            meta["image_gen_config"] = refreshed_card.image_gen_config.model_dump()
                            await vfs.write_file(
                                AgentRole.ADMIN,
                                "card.yaml",
                                yaml.safe_dump(meta, allow_unicode=True, sort_keys=False),
                            )
            except Exception as exc:
                logger.debug("删除媒体后同步 card.yaml image_gen_config 跳过 (card=%s): %s", cid, exc)

            await rt.ws_manager.emit_sync_event(
                rt.repo,
                "card_updated",
                {"card_id": cid, "reason": "media_binding_cleared"},
                card_id=cid,
            )

        return {
            "deleted": True,
            "id": media_id,
            "file_removed": file_removed,
            "affected_card_ids": affected_cards,
        }

    @router.post("/media/upload", status_code=201)
    async def upload_media_file(
        request: Request,
        card_id: str = Form(...),
        turn_id: str | None = Form(default=None),
        file: UploadFile = File(...),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            cleaned_card_id = _validate_card_id(card_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if await rt.repo.get_card(cleaned_card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {cleaned_card_id}")

        cleaned_turn_id = (turn_id or "").strip() or None
        if cleaned_turn_id is not None:
            turn = await rt.repo.get_turn(cleaned_turn_id)
            if turn is None:
                raise HTTPException(status_code=404, detail=f"关联对话轮次不存在: {cleaned_turn_id}")
            if turn.card_id != cleaned_card_id:
                raise HTTPException(
                    status_code=400,
                    detail=f"turn_id {cleaned_turn_id} 不属于角色卡 {cleaned_card_id}",
                )

        # 分块有界读取，超 20MB 立即中断并返回 413
        buf = bytearray()
        while True:
            chunk = await file.read(_UPLOAD_READ_CHUNK_BYTES)
            if not chunk:
                break
            buf.extend(chunk)
            if len(buf) > MAX_MEDIA_UPLOAD_BYTES:
                raise HTTPException(
                    status_code=413,
                    detail="上传图片超过 20MB 体积上限",
                )
        raw_bytes = bytes(buf)
        if not raw_bytes:
            raise HTTPException(status_code=400, detail="上传文件不能为空")

        declared_mime = (file.content_type or "").split(";", 1)[0].strip().lower()
        if declared_mime and declared_mime != "application/octet-stream":
            if declared_mime not in _ALLOWED_IMAGE_DECLARED_MIMES:
                raise HTTPException(
                    status_code=400,
                    detail=f"不支持的上传图片 MIME 类型: {declared_mime}（仅支持 PNG/JPEG/WEBP/GIF）",
                )

        detected_mime = _detect_allowed_image_mime(raw_bytes)
        if detected_mime is None:
            raise HTTPException(
                status_code=400,
                detail="图片文件内容魔数校验失败，仅允许上传 PNG、JPEG、WEBP 或 GIF 图片",
            )

        try:
            asset = await rt.media_worker.save_uploaded_media(
                card_id=cleaned_card_id,
                data=raw_bytes,
                mime_type=detected_mime,
                turn_id=cleaned_turn_id,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {
            **asset.model_dump(),
            "url": f"/api/v1/media/{asset.id}",
        }

    @router.post("/cards/{card_id}/turns/{turn_id}/media/{media_id}/regenerate", status_code=202)
    async def regenerate_turn_media(
        card_id: str,
        turn_id: str,
        media_id: str,
        request: Request,
    ) -> dict[str, Any]:
        """使用同一提示词对指定轮次配图执行重试或再画一张，保留所有历史已就绪图片版本。"""
        rt = _get_runtime(request)
        try:
            cleaned_card_id = _validate_card_id(card_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        try:
            return await rt.media_worker.regenerate_turn_media(
                card_id=cleaned_card_id,
                turn_id=turn_id,
                target_media_id=media_id,
            )
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            msg = str(exc)
            code = 409 if "正在生成" in msg else 422
            raise HTTPException(status_code=code, detail=msg) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    # --- 5. 角色卡构建师工作台（/api/v1/architect） ---

    async def guard_draft(request: Request) -> AsyncIterator[None]:
        # 版本取自打开编辑器时的快照；不能由服务端用“最新会话”补填。
        service = _get_runtime(request).architect_service
        if service.mutation_lock.locked():
            raise HTTPException(409, detail={"code": "architect_busy", "message": "草稿正在更新，请稍后刷新"})
        async with service.mutation_lock:
            current = await service.repo.get_active_architect_session()
            expected_id = request.query_params.get("session_id")
            revision = request.query_params.get("revision")
            if current is None:
                if expected_id or revision:
                    raise HTTPException(409, detail={"code": "stale_draft", "message": "原草稿已关闭，请刷新"})
            elif expected_id != current.id or revision != str(current.revision):
                raise HTTPException(409, detail={
                    "code": "stale_draft", "message": "草稿会话或版本已变化，未保存；请刷新核对后再编辑",
                })
            yield

    @router.get("/architect/session")
    async def get_architect_session(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            return await rt.architect_service.get_session_payload()
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/architect/avatar")
    async def get_architect_avatar(request: Request) -> FileResponse:
        rt = _get_runtime(request)
        try:
            avatar_path, mime_type = await rt.architect_service.resolve_avatar_file()
            return FileResponse(
                path=avatar_path,
                media_type=mime_type,
                headers={"Cache-Control": "no-store"},
            )
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.post("/architect/session/start", dependencies=[Depends(guard_draft)])
    async def start_architect_session(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        content_type = (request.headers.get("content-type") or "").lower()
        try:
            if "multipart/form-data" in content_type:
                form = await request.form()
                raw_mode = str(form.get("mode") or "").strip()
                if raw_mode not in ("import_st", "from_scratch", "refactor"):
                    raise HTTPException(
                        status_code=422,
                        detail=f"无效的 mode 参数: {raw_mode!r}（仅支持 import_st / from_scratch / refactor）",
                    )
                mode: ArchitectMode = raw_mode  # type: ignore[assignment]
                card_id_val = str(form.get("card_id") or "").strip() or None
                force_val = _parse_form_bool(form.get("force"), default=False)
                model_id_val = str(form.get("model_id") or "").strip() or None
                player_name_val = str(form.get("player_name") or "").strip() or None
                idea_val = str(form.get("initial_idea") or "").strip() or None

                upload_obj = form.get("file")
                file_bytes: bytes | None = None
                filename = ""
                if upload_obj is not None and hasattr(upload_obj, "read"):
                    filename = str(getattr(upload_obj, "filename", "") or "")
                    file_bytes = await _read_upload_bounded(
                        upload_obj,
                        max_bytes=MAX_ST_UPLOAD_BYTES,
                        label="上传角色卡文件",
                    )

                return await rt.architect_service.start_session(
                    mode=mode,
                    card_id=card_id_val,
                    force=force_val,
                    model_id=model_id_val,
                    player_name=player_name_val,
                    initial_idea=idea_val,
                    file_bytes=file_bytes,
                    filename=filename,
                )

            try:
                raw_json = await request.json()
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=f"请求体不是合法 JSON: {exc}") from exc
            try:
                body = ArchitectStartRequest.model_validate(raw_json)
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=f"参数校验失败: {exc}") from exc

            return await rt.architect_service.start_session(
                mode=body.mode,
                card_id=body.card_id,
                force=body.force,
                model_id=body.model_id,
                player_name=body.player_name,
                initial_idea=body.initial_idea,
            )
        except HTTPException:
            raise
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.patch("/architect/session", dependencies=[Depends(guard_draft)])
    async def patch_architect_session(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        content_type = (request.headers.get("content-type") or "").lower()
        try:
            if "multipart/form-data" in content_type:
                form = await request.form()
                kwargs: dict[str, Any] = {}
                if "model_id" in form:
                    raw_mid = str(form.get("model_id") or "").strip()
                    kwargs["model_id"] = raw_mid or None
                if "player_name" in form:
                    raw_pn = str(form.get("player_name") or "").strip()
                    kwargs["player_name"] = raw_pn or None
                if "stage" in form and str(form.get("stage") or "").strip():
                    try:
                        kwargs["stage"] = int(str(form.get("stage")).strip())
                    except ValueError as exc:
                        raise HTTPException(status_code=422, detail="stage 必须为整数 1-4") from exc
                if "state_enabled" in form:
                    kwargs["state_enabled"] = _parse_form_bool(form.get("state_enabled"), default=True)
                upload_avatar = form.get("avatar_file") or form.get("file")
                if upload_avatar is not None and hasattr(upload_avatar, "read"):
                    kwargs["avatar_bytes"] = await _read_upload_bounded(
                        upload_avatar,
                        max_bytes=MAX_MEDIA_UPLOAD_BYTES,
                        label="上传候选头像",
                    )
                return await rt.architect_service.patch_session(**kwargs)

            try:
                raw_json = await request.json()
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=f"请求体不是合法 JSON: {exc}") from exc
            try:
                body = ArchitectPatchRequest.model_validate(raw_json)
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail=f"参数校验失败: {exc}") from exc

            fields_set = body.model_fields_set
            kwargs = {}
            if "model_id" in fields_set:
                kwargs["model_id"] = body.model_id
            if "player_name" in fields_set:
                kwargs["player_name"] = body.player_name
            if "stage" in fields_set:
                kwargs["stage"] = body.stage
            if "greetings" in fields_set:
                kwargs["greetings"] = body.greetings
            if "selected_greeting_index" in fields_set:
                kwargs["selected_greeting_index"] = body.selected_greeting_index
            if "selected_greeting" in fields_set:
                kwargs["selected_greeting"] = body.selected_greeting
            if "state_enabled" in fields_set:
                kwargs["state_enabled"] = body.state_enabled
            return await rt.architect_service.patch_session(**kwargs)
        except HTTPException:
            raise
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.post("/architect/session/chat", dependencies=[Depends(guard_draft)])
    async def chat_architect_session(
        body: ArchitectChatRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            return await rt.architect_service.chat(
                message=body.message,
                model_id=body.model_id,
                stage=body.stage,
                auto_trigger=body.auto_trigger,
            )
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.post("/architect/session/abort")
    async def abort_architect_session(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        # 生成中工具会连续推进 revision，中止只核对正在生成的会话。
        active = await rt.repo.get_active_architect_session()
        if active and request.query_params.get("session_id") != active.id:
            raise HTTPException(409, detail={"code": "stale_draft", "message": "不能中止其他构建会话"})
        try:
            aborted = rt.architect_service.abort_chat()
            return {"aborted": bool(aborted)}
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/architect/files/{rel_path:path}")
    async def get_architect_draft_file(
        rel_path: str,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            detail = await rt.architect_service.get_draft_file_detail(rel_path)
            if (request.query_params.get('session_id', detail['session_id']) != detail['session_id']
                    or request.query_params.get('revision', str(detail['revision'])) != str(detail['revision'])):
                raise ArchitectConflictError({'code': 'stale_draft', 'message': '草稿会话或版本已变化，请刷新'})
            return detail
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.put("/architect/files/{rel_path:path}", dependencies=[Depends(guard_draft)])
    async def put_architect_draft_file(
        rel_path: str,
        body: ArchitectDraftFilePutRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            return await rt.architect_service.update_draft_file(
                rel_path,
                content=body.content,
                review_status=body.review_status,
                is_locked=body.is_locked,
                unlock_confirm=body.unlock_confirm,
                is_deleted=body.is_deleted,
                worldbook_unlock_to_main=body.worldbook_unlock_to_main,
                summary=body.summary,
            )
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.post("/architect/commit", dependencies=[Depends(guard_draft)])
    async def commit_architect_session(
        request: Request,
        body: ArchitectCommitRequest | None = None,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        req = body or ArchitectCommitRequest()
        try:
            return await rt.architect_service.commit_session(
                force=req.force,
                reset_state_values=req.reset_state_values,
                card_id=req.card_id,
                state_enabled=req.state_enabled,
            )
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.delete("/architect/session", dependencies=[Depends(guard_draft)])
    async def delete_architect_session(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            return await rt.architect_service.delete_session()
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    # --- 5.5 酒馆原始角色卡画廊（/api/v1/gallery/cards） ---

    def _resolve_gallery_file(rt: Any, item: STCardGalleryRecord) -> Path:
        gallery_root = rt.settings.gallery_dir.resolve()
        target = (gallery_root / item.stored_rel_path).resolve()
        try:
            target.relative_to(gallery_root)
        except ValueError as exc:
            raise HTTPException(status_code=403, detail="画廊文件路径非法") from exc
        if not target.is_file():
            raise HTTPException(status_code=404, detail="画廊原卡文件已丢失")
        return target

    @router.get("/gallery/cards")
    async def list_gallery_cards(
        request: Request,
        limit: int = Query(default=100, ge=1, le=500),
        offset: int = Query(default=0, ge=0),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        items = await rt.repo.list_gallery_items(limit=limit, offset=offset)
        total = await rt.repo.count_gallery_items()
        return {
            "items": [_serialize_gallery_item(it, include_metadata=True) for it in items],
            "total": total,
            "limit": limit,
            "offset": offset,
            "has_more": offset + len(items) < total,
        }

    @router.post("/gallery/cards/upload", status_code=201)
    async def upload_gallery_card(
        request: Request,
        file: UploadFile = File(...),
        card_id: str | None = Form(default=None),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        raw_bytes = await _read_upload_bounded(
            file,
            max_bytes=MAX_ST_UPLOAD_BYTES,
            label="上传酒馆角色卡文件",
        )
        cleaned_card_id = (card_id or "").strip() or None
        if cleaned_card_id is not None and await rt.repo.get_card(cleaned_card_id) is None:
            raise HTTPException(status_code=404, detail=f"关联角色卡不存在: {cleaned_card_id}")
        try:
            item = await rt.architect_service.archive_st_card_to_gallery(
                file_bytes=raw_bytes,
                filename=str(getattr(file, "filename", "") or ""),
                card_id=cleaned_card_id,
            )
        except Exception as exc:
            raise _map_domain_error(exc) from exc
        return _serialize_gallery_item(item, include_metadata=True)

    @router.get("/gallery/cards/{item_id}")
    async def get_gallery_card(item_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        item = await rt.repo.get_gallery_item(item_id)
        if item is None:
            raise HTTPException(status_code=404, detail=f"画廊角色卡不存在: {item_id}")
        return _serialize_gallery_item(item, include_metadata=True)

    @router.get("/gallery/cards/{item_id}/cover")
    async def get_gallery_card_cover(item_id: str, request: Request) -> FileResponse:
        rt = _get_runtime(request)
        item = await rt.repo.get_gallery_item(item_id)
        if item is None:
            raise HTTPException(status_code=404, detail=f"画廊角色卡不存在: {item_id}")
        if not item.has_cover_image:
            raise HTTPException(status_code=404, detail="该酒馆角色卡不包含封面图片")
        target = _resolve_gallery_file(rt, item)
        return FileResponse(path=target, media_type="image/png")

    @router.get("/gallery/cards/{item_id}/download")
    async def download_gallery_card(item_id: str, request: Request) -> FileResponse:
        rt = _get_runtime(request)
        item = await rt.repo.get_gallery_item(item_id)
        if item is None:
            raise HTTPException(status_code=404, detail=f"画廊角色卡不存在: {item_id}")
        target = _resolve_gallery_file(rt, item)
        orig_name = (item.original_filename or f"{item.card_name}.{item.source_format}").replace("\r", "").replace("\n", "")
        ascii_fallback = re.sub(r"[^A-Za-z0-9._-]", "_", orig_name) or f"card.{item.source_format}"
        encoded = quote(orig_name, safe="")
        headers = {
            "Content-Disposition": f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{encoded}',
        }
        return FileResponse(path=target, media_type=item.mime_type, headers=headers)

    @router.delete("/gallery/cards/{item_id}")
    async def delete_gallery_card(item_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        item = await rt.repo.get_gallery_item(item_id)
        if item is None:
            raise HTTPException(status_code=404, detail=f"画廊角色卡不存在: {item_id}")
        gallery_root = rt.settings.gallery_dir.resolve()
        target = (gallery_root / item.stored_rel_path).resolve()
        file_removed = False
        try:
            target.relative_to(gallery_root)
            if target.is_file():
                target.unlink()
                file_removed = True
        except (ValueError, OSError):
            pass
        deleted = await rt.repo.delete_gallery_item(item_id)
        return {"deleted": deleted, "file_removed": file_removed, "id": item_id}

    # --- 6. Relay 远程中转管理与移动端一键配对（/api/v1/relay） ---

    @router.get("/relay/status")
    async def get_relay_status(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        return _serialize_relay_status(rt)

    @router.patch("/relay/config")
    async def patch_relay_config(
        body: RelayConfigPatchRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        fields_set = body.model_fields_set
        current_cfg = rt.relay_adapter.config
        patch: dict[str, Any] = {}

        if "endpoint" in fields_set:
            raw_endpoint = (body.endpoint or "").strip()
            if not raw_endpoint:
                patch["endpoint"] = ""
                if "use_tls" in fields_set and body.use_tls is not None:
                    patch["use_tls"] = bool(body.use_tls)
            else:
                explicit_tls: bool | None
                if "use_tls" in fields_set and body.use_tls is not None:
                    explicit_tls = bool(body.use_tls)
                elif raw_endpoint.lower().startswith(("ws://", "wss://", "http://", "https://")):
                    explicit_tls = None
                else:
                    explicit_tls = bool(current_cfg.use_tls)
                try:
                    clean_endpoint, resolved_use_tls = normalize_relay_endpoint(
                        raw_endpoint,
                        use_tls=explicit_tls,
                    )
                except ValueError as exc:
                    raise HTTPException(status_code=400, detail=f"Relay 服务地址无效: {exc}") from exc
                patch["endpoint"] = clean_endpoint
                patch["use_tls"] = resolved_use_tls
        elif "use_tls" in fields_set and body.use_tls is not None:
            patch["use_tls"] = bool(body.use_tls)

        if "server_id" in fields_set:
            cleaned_sid = (body.server_id or "").strip()
            if not cleaned_sid:
                raise HTTPException(status_code=400, detail="server_id 不能为空")
            if "\r" in cleaned_sid or "\n" in cleaned_sid or "\x00" in cleaned_sid:
                raise HTTPException(status_code=400, detail="server_id 包含非法控制字符")
            if len(cleaned_sid.encode("utf-8")) > 256:
                raise HTTPException(status_code=400, detail="server_id UTF-8 字节长度不能超过 256")
            rt.relay_identity_store.set_server_id(cleaned_sid)
            patch["server_id"] = cleaned_sid

        if "enabled" in fields_set:
            if body.enabled is None:
                raise HTTPException(status_code=422, detail="enabled 必须为布尔值")
            patch["enabled"] = bool(body.enabled)

        if "require_protected_mode" in fields_set:
            if body.require_protected_mode is None:
                raise HTTPException(status_code=422, detail="require_protected_mode 必须为布尔值")
            patch["require_protected_mode"] = bool(body.require_protected_mode)

        if "auth_secret" in fields_set and body.auth_secret is not None:
            cleaned_secret = body.auth_secret.strip()
            if "\r" in cleaned_secret or "\n" in cleaned_secret or "\x00" in cleaned_secret:
                raise HTTPException(status_code=400, detail="auth_secret 包含非法控制字符")
            patch["auth_secret"] = cleaned_secret

        updated_cfg = await save_relay_runtime_config(
            rt.repo,
            patch,
            current_cfg,
            fernet=rt.settings.get_fernet(),
        )
        await rt.relay_adapter.reconfigure(updated_cfg)
        return _serialize_relay_status(rt)

    @router.post("/relay/rotate-identity")
    async def rotate_relay_identity(
        request: Request,
        body: RelayRotateIdentityRequest | None = None,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        req = body or RelayRotateIdentityRequest()
        new_identity = rt.relay_identity_store.rotate(
            rotate_server_id=req.rotate_server_id,
            rotate_keypair=req.rotate_keypair,
        )
        updated_cfg = await save_relay_runtime_config(
            rt.repo,
            {"server_id": new_identity.server_id},
            rt.relay_adapter.config,
            fernet=rt.settings.get_fernet(),
        )
        await rt.relay_adapter.rotate_and_reconnect(updated_cfg, reason="Identity rotated")
        return _serialize_relay_status(rt)

    @router.get("/relay/pairing-offer")
    async def get_relay_pairing_offer(
        request: Request,
        mode: Literal["relay", "direct"] = Query(default="relay"),
        include_token: str | None = Query(default="0"),
        include_relay_secret: str | None = Query(default="1"),
        direct_url: str | None = Query(default=None),
        name: str | None = Query(default=None),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        cfg = rt.relay_adapter.config
        identity = rt.relay_identity_store.get_identity()
        server_id = (cfg.server_id or "").strip() or identity.server_id
        public_key_b64 = identity.public_key_b64
        security_mode: Literal["protected", "legacy"] = (
            "protected" if cfg.require_protected_mode else "legacy"
        )

        display_name = (name or "").strip() or socket.gethostname() or "Traveler"
        auth_token = (rt.settings.auth_token or "").strip()
        has_auth_token = bool(auth_token)
        want_token = _parse_form_bool(include_token, default=False)
        should_include_token = want_token and has_auth_token

        relay_secret = (cfg.auth_secret or "").strip()
        has_relay_secret = bool(relay_secret)
        want_relay_secret = _parse_form_bool(include_relay_secret, default=True)
        should_include_relay_secret = (mode == "relay") and want_relay_secret and has_relay_secret

        if mode == "relay":
            endpoint = (cfg.endpoint or "").strip()
            if not endpoint:
                raise HTTPException(
                    status_code=400,
                    detail="尚未配置 Relay 服务地址，请先在设置中填写并保存 Relay 地址",
                )
            try:
                relay_url = _build_pairing_relay_url(endpoint, bool(cfg.use_tls))
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=f"Relay 服务地址无效: {exc}") from exc

            params: list[tuple[str, str]] = [
                ("v", "1"),
                ("mode", "relay"),
                ("name", display_name),
                ("relay", relay_url),
                ("sid", server_id),
                ("pk", public_key_b64),
                ("sec", security_mode),
            ]
            if should_include_relay_secret:
                params.append(("rsec", relay_secret))
            if should_include_token:
                params.append(("token", auth_token))

            return {
                "mode": "relay",
                "uri": f"traveler://pair?{urlencode(params)}",
                "name": display_name,
                "include_token": should_include_token,
                "has_auth_token": has_auth_token,
                "include_relay_secret": should_include_relay_secret,
                "has_relay_secret": has_relay_secret,
                "relay_url": relay_url,
                "direct_url": None,
                "server_id": server_id,
                "public_key_b64": public_key_b64,
                "security_mode": security_mode,
            }

        resolved_direct_url = (direct_url or "").strip().rstrip("/")
        if not resolved_direct_url:
            resolved_direct_url = str(request.base_url).rstrip("/")
        if not resolved_direct_url.lower().startswith(("http://", "https://")):
            raise HTTPException(
                status_code=400,
                detail="直连地址 direct_url 必须以 http:// 或 https:// 开头",
            )

        direct_params: list[tuple[str, str]] = [
            ("v", "1"),
            ("mode", "direct"),
            ("name", display_name),
            ("url", resolved_direct_url),
        ]
        if should_include_token:
            direct_params.append(("token", auth_token))

        return {
            "mode": "direct",
            "uri": f"traveler://pair?{urlencode(direct_params)}",
            "name": display_name,
            "include_token": should_include_token,
            "has_auth_token": has_auth_token,
            "include_relay_secret": False,
            "has_relay_secret": has_relay_secret,
            "relay_url": None,
            "direct_url": resolved_direct_url,
            "server_id": server_id,
            "public_key_b64": public_key_b64,
            "security_mode": security_mode,
        }

    # --- 7. 用量统计与全量系统备份迁移（/api/v1/stats, /api/v1/backup） ---

    @router.get("/stats/usage")
    async def get_usage_stats_endpoint(
        request: Request,
        days: int = Query(default=30, ge=0, le=3650),
        card_id: str | None = Query(default=None),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        cleaned_cid: str | None = None
        if card_id is not None and card_id.strip():
            try:
                cleaned_cid = _validate_card_id(card_id.strip())
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        return await rt.repo.get_usage_stats(days=days, card_id=cleaned_cid)

    @router.get("/backup/export")
    async def export_full_backup_endpoint(
        request: Request,
        background_tasks: BackgroundTasks,
        include_secrets: bool = Query(default=True),
    ) -> FileResponse:
        rt = _get_runtime(request)
        try:
            zip_path, filename = await export_full_backup_zip(
                rt,
                include_secrets=include_secrets,
            )
        except Exception as exc:
            raise _map_domain_error(exc) from exc
        background_tasks.add_task(zip_path.unlink, True)
        return FileResponse(
            path=zip_path,
            media_type="application/zip",
            headers={"Content-Disposition": _content_disposition_attachment(filename)},
        )

    @router.post("/backup/import")
    async def import_full_backup_endpoint(
        request: Request,
        file: UploadFile = File(...),
        mode: Literal["merge", "replace"] = Form(default="merge"),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        raw_bytes = await _read_upload_bounded(
            file,
            max_bytes=MAX_BACKUP_UPLOAD_BYTES,
            label="全量备份包",
        )
        try:
            return await import_full_backup_zip(rt, raw_bytes, mode=mode)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    return router


# =============================================================================
# WebSocket 实时事件路由（/ws?token=...）
# =============================================================================


def register_ws_route(app: Any) -> None:
    """将 /ws 实时通道端点注册到 FastAPI 应用，并统一收敛至 ChannelSessionHandler。"""

    @app.websocket("/ws")
    async def websocket_endpoint(
        websocket: WebSocket,
        token: str | None = Query(default=None),
    ) -> None:
        rt = getattr(app.state, "runtime", None)
        if rt is None:
            await websocket.accept()
            await websocket.close(code=1011, reason="Server not ready")
            return

        expected = (rt.settings.auth_token or "").strip()
        if expected:
            auth_header = websocket.headers.get("authorization", "")
            x_auth_header = websocket.headers.get("x-auth-token", "")
            provided = ""
            if auth_header.lower().startswith("bearer "):
                provided = auth_header[7:].strip()
            elif x_auth_header:
                provided = x_auth_header.strip()
            elif token:
                provided = token.strip()
            if not hmac.compare_digest(provided, expected):
                # 先完成 WebSocket 握手再以 1008 关闭，确保浏览器收到标准 1008 而非 1006
                await websocket.accept()
                await websocket.close(code=1008, reason="Unauthorized")
                return

        await websocket.accept()
        channel = FastAPIWebSocketChannel(websocket)
        session_handler = getattr(rt, "channel_session_handler", None)
        if session_handler is None:
            session_handler = ChannelSessionHandler(rt.ws_manager)
        await session_handler.handle_channel(channel)
