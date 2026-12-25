"""LLM 供应商/模型注册表、槽位解析、密钥解密与统一流式分发入口。

设计原则：
- 与 app/db/ 保持低耦合：不强制依赖具体 ORM/Repository 实现，既支持通过
  reload_from_records(providers, models, slots) 从内存 dict/Pydantic 对象热加载，
  也支持通过 reload_from_db(db_or_conn) 直接从 aiosqlite 连接或 Database 对象热刷新；
- 统一解析 api_key_enc（支持 env:VAR_NAME、plain:... 与 Fernet 加密密文）；
- 槽位解析遵循 (card_id, slot_name) -> (__global__, slot_name) 回退与 thinking_level 继承；
- stream() / stream_for_slot() 将配置缺失、密钥解密失败、协议错误统一收口为流内 StreamErrorEvent；
- 支持外部注入 httpx.AsyncClient 与自定义/Fake Driver，便于高覆盖率单元测试。
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from typing import Any, Protocol

import httpx
from cryptography.fernet import Fernet, InvalidToken

from app.llm.providers import BaseDriver, create_default_drivers
from app.llm.types import (
    ALL_SLOT_NAMES,
    ApiType,
    AssistantMessage,
    JsonOutputMode,
    LLMContext,
    ModelConfig,
    ModelSlotConfig,
    ProviderConfig,
    ResolvedSlot,
    SlotName,
    StreamErrorEvent,
    StreamEvent,
    StreamOptions,
    TextBlock,
    ThinkingLevel,
    UserMessage,
)
from app.llm.utils import get_default_ssl_context, parse_json_with_repair

GLOBAL_SCOPE_ID = "__global__"
AGENT_PINNED_SYSTEM_PROMPTS_SETTING_KEY = "agent_pinned_system_prompts"


def normalize_pinned_system_prompts(raw: Mapping[str, Any] | None) -> dict[SlotName, str]:
    """规范化各 Agent 置顶系统提示词映射，确保始终包含全部 7 个标准 Agent 键。"""
    normalized: dict[SlotName, str] = {slot: "" for slot in ALL_SLOT_NAMES}
    if not isinstance(raw, Mapping):
        return normalized
    for slot in ALL_SLOT_NAMES:
        val = raw.get(slot)
        if not isinstance(val, str):
            continue
        cleaned = val.replace("\r\n", "\n").replace("\r", "\n")
        if cleaned.strip():
            normalized[slot] = cleaned
    return normalized


def prepend_pinned_system_prompt(pinned: str | None, base_prompt: str) -> str:
    """将置顶系统提示词永久前置到原 system_prompt 顶部，并以空行分隔。"""
    if not pinned or not pinned.strip():
        return base_prompt
    cleaned_pinned = pinned.replace("\r\n", "\n").replace("\r", "\n").rstrip("\n")
    if not base_prompt:
        return cleaned_pinned
    return f"{cleaned_pinned}\n\n{base_prompt}"


class LLMRegistryError(Exception):
    """LLM 注册表基础异常。"""


class SlotResolutionError(LLMRegistryError):
    """槽位、模型或供应商配置解析失败异常。"""


class ApiKeyResolutionError(LLMRegistryError):
    """供应商 API Key 环境变量引用或 Fernet 解密失败异常。"""


class ConfigLoaderProtocol(Protocol):
    """低耦合异步配置加载协议，用于从外部持久化源热刷新配置。"""

    async def __call__(
        self,
    ) -> tuple[Sequence[Any], Sequence[Any], Sequence[Any]]: ...


def build_fernet_from_secret(secret_key: str) -> Fernet:
    """根据主密钥字符串构造 Fernet 实例（与 app.config.Settings.get_fernet 算法一致）。"""
    raw_bytes = secret_key.encode("utf-8")
    try:
        return Fernet(raw_bytes)
    except Exception:
        derived = base64.urlsafe_b64encode(hashlib.sha256(raw_bytes).digest())
        return Fernet(derived)


def encrypt_api_key(plain_key: str, fernet: Fernet) -> str:
    """使用 Fernet 加密明文 API Key，返回 UTF-8 密文字符串。"""
    return fernet.encrypt(plain_key.encode("utf-8")).decode("utf-8")


def resolve_api_key_secret(
    api_key_enc: str,
    *,
    fernet: Fernet | None = None,
    environ: Mapping[str, str] | None = None,
) -> str:
    """解析 providers.api_key_enc 字段为明文 API Key。

    支持格式：
    - "env:VAR_NAME"：从环境变量读取，缺失或为空时报错；
    - "plain:..."：明文测试/本地无鉴权前缀，返回前缀后的原文；
    - "enc:..." 或 Fernet 密文字符串：通过 Fernet 解密，缺失解密器或密文损坏时报错。
    """
    raw = (api_key_enc or "").strip()
    if not raw:
        raise ApiKeyResolutionError("供应商未配置 api_key_enc")

    if raw.startswith("env:"):
        var_name = raw[len("env:") :].strip()
        if not var_name:
            raise ApiKeyResolutionError("api_key_enc 中的环境变量名为空")
        env_source = environ if environ is not None else os.environ
        val = env_source.get(var_name)
        if val is None or not val.strip():
            raise ApiKeyResolutionError(f"环境变量 {var_name} 未设置或为空，无法解析 API Key")
        return val.strip()

    if raw.startswith("plain:"):
        return raw[len("plain:") :]

    token_str = raw[len("enc:") :].strip() if raw.startswith("enc:") else raw
    if fernet is None:
        raise ApiKeyResolutionError("无法解密加密的 api_key_enc：未配置 Fernet 解密实例")
    try:
        return fernet.decrypt(token_str.encode("utf-8")).decode("utf-8")
    except InvalidToken as exc:
        raise ApiKeyResolutionError("Fernet 解密 api_key_enc 失败：密钥不匹配或密文已损坏") from exc
    except Exception as exc:
        raise ApiKeyResolutionError(f"解析 api_key_enc 失败: {exc}") from exc


def _to_record_dict(item: Any) -> dict[str, Any]:
    """将 dict、Pydantic 模型或 aiosqlite.Row 统一转为普通字典。"""
    if isinstance(item, dict):
        return dict(item)
    if hasattr(item, "model_dump") and callable(item.model_dump):
        return dict(item.model_dump())
    if hasattr(item, "keys") and callable(item.keys):
        return {k: item[k] for k in item.keys()}
    raise TypeError(f"不支持的配置记录类型: {type(item).__name__}")


def _parse_json_mapping(value: Any) -> dict[str, Any]:
    """兼容 SQLite TEXT JSON 字符串与已反序列化 dict。"""
    if value is None or value == "":
        return {}
    if isinstance(value, Mapping):
        return dict(value)
    if isinstance(value, str):
        parsed = json.loads(value)
        return dict(parsed) if isinstance(parsed, Mapping) else {}
    return {}


def _coerce_provider(item: Any) -> ProviderConfig:
    """将任意供应商记录归一化为 ProviderConfig。"""
    if isinstance(item, ProviderConfig):
        return item.model_copy(deep=True)
    data = _to_record_dict(item)
    data["extra_headers"] = _parse_json_mapping(data.get("extra_headers"))
    data["compat_json"] = _parse_json_mapping(data.get("compat_json"))
    if "enabled" in data:
        data["enabled"] = bool(data["enabled"])
    return ProviderConfig.model_validate(data)


def _coerce_model(item: Any) -> ModelConfig:
    """将任意模型记录归一化为 ModelConfig。"""
    if isinstance(item, ModelConfig):
        return item.model_copy(deep=True)
    data = _to_record_dict(item)
    if "supports_vision" in data:
        data["supports_vision"] = bool(data["supports_vision"])
    if "supports_reasoning" in data:
        data["supports_reasoning"] = bool(data["supports_reasoning"])
    if not data.get("json_output_mode"):
        data["json_output_mode"] = "auto"
    return ModelConfig.model_validate(data)


def _coerce_slot(item: Any) -> ModelSlotConfig:
    """将任意槽位记录归一化为 ModelSlotConfig。"""
    if isinstance(item, ModelSlotConfig):
        return item.model_copy(deep=True)
    data = _to_record_dict(item)
    if data.get("thinking_level") == "":
        data["thinking_level"] = None
    return ModelSlotConfig.model_validate(data)


def _infer_model_metadata(
    model_name: str,
    raw_item: Mapping[str, Any],
) -> dict[str, Any]:
    """根据上游返回字段与模型名称启发式推断上下文窗口、最大输出及视觉/推理能力。"""
    lower = model_name.lower()

    # 1. 上下文窗口
    context_window = 128000
    for key in ("context_window", "context_length", "max_context_length", "input_token_limit", "inputTokenLimit"):
        val = raw_item.get(key)
        if isinstance(val, int) and val >= 1024:
            context_window = val
            break
    else:
        if "gemini-2" in lower or "gemini-1.5" in lower or "gemini-3" in lower:
            context_window = 1000000
        elif "claude-3" in lower or "claude-4" in lower or "claude-sonnet" in lower or "claude-opus" in lower:
            context_window = 200000
        elif "gpt-4.1" in lower or "gpt-5" in lower:
            context_window = 200000
        elif "deepseek" in lower or "qwen" in lower or "gpt-4" in lower or "o1" in lower or "o3" in lower or "o4" in lower:
            context_window = 128000

    # 2. 最大输出 Token
    max_output_tokens = 8192
    for key in ("max_output_tokens", "max_completion_tokens", "output_token_limit", "outputTokenLimit"):
        val = raw_item.get(key)
        if isinstance(val, int) and val >= 128:
            max_output_tokens = val
            break
    else:
        if "claude-4" in lower or "claude-sonnet-4" in lower or "claude-opus-4" in lower or "o1" in lower or "o3" in lower or "o4" in lower:
            max_output_tokens = 16384

    # 3. 视觉能力推断
    vision_keywords = (
        "vision",
        "gpt-4o",
        "gpt-4.1",
        "gpt-4.5",
        "gpt-5",
        "claude-3",
        "claude-4",
        "claude-sonnet",
        "claude-opus",
        "gemini",
        "-vl",
        "pixtral",
        "qvq",
    )
    supports_vision = bool(raw_item.get("supports_vision")) or any(kw in lower for kw in vision_keywords)

    # 4. 推理思考能力推断
    reasoning_keywords = (
        "reasoner",
        "thinking",
        "deepseek-r1",
        "qwq",
        "o1",
        "o3",
        "o4",
        "claude-3-7",
        "claude-3.7",
        "claude-4",
        "claude-sonnet-4",
        "claude-opus-4",
        "gemini-2.5",
        "gemini-3",
        "gpt-5",
    )
    supports_reasoning = bool(raw_item.get("supports_reasoning")) or any(
        kw in lower for kw in reasoning_keywords
    )

    display_name = raw_item.get("display_name") or raw_item.get("displayName") or raw_item.get("name")
    owned_by = raw_item.get("owned_by") or raw_item.get("provider")

    return {
        "model_name": model_name,
        "display_name": str(display_name) if isinstance(display_name, str) and display_name != model_name else None,
        "owned_by": str(owned_by) if isinstance(owned_by, str) and owned_by else None,
        "suggested_context_window": context_window,
        "suggested_max_output_tokens": max_output_tokens,
        "supports_vision": supports_vision,
        "supports_reasoning": supports_reasoning,
        "default_thinking_level": "high",
    }


class LLMRegistry:
    """多供应商 LLM 配置注册表与统一调用调度容器。"""

    def __init__(
        self,
        *,
        http_client: httpx.AsyncClient | None = None,
        fernet: Fernet | None = None,
        secret_key: str | None = None,
        drivers: Mapping[ApiType, BaseDriver] | None = None,
        config_loader: Callable[[], Awaitable[tuple[Sequence[Any], Sequence[Any], Sequence[Any]]]]
        | None = None,
        environ: Mapping[str, str] | None = None,
        default_timeout_seconds: float = 300.0,
    ) -> None:
        self._external_client = http_client is not None
        self._http_client = http_client
        self.default_timeout_seconds = max(5.0, float(default_timeout_seconds))
        self._fernet = fernet or (build_fernet_from_secret(secret_key) if secret_key else None)
        self._drivers: dict[ApiType, BaseDriver] = create_default_drivers()
        if drivers:
            self._drivers.update(drivers)
        self._config_loader = config_loader
        self._environ = environ

        self._providers: dict[str, ProviderConfig] = {}
        self._models: dict[str, ModelConfig] = {}
        self._slots: dict[tuple[str, SlotName], ModelSlotConfig] = {}
        self._pinned_system_prompts: dict[SlotName, str] = normalize_pinned_system_prompts(None)
        self._card_pinned_prompt_flags: dict[str, bool] = {}

    def set_pinned_system_prompts(self, prompts: Mapping[str, Any] | None) -> dict[SlotName, str]:
        """原子替换内存中的各 Agent 置顶系统提示词，返回规范化后的副本。"""
        self._pinned_system_prompts = normalize_pinned_system_prompts(prompts)
        return dict(self._pinned_system_prompts)

    def set_card_pinned_prompts_enabled(self, card_id: str, enabled: bool) -> None:
        """更新指定角色卡是否启用全局置顶系统提示词的运行态开关。"""
        cid = (card_id or "").strip()
        if cid:
            self._card_pinned_prompt_flags[cid] = bool(enabled)

    def remove_card_pinned_prompts_flag(self, card_id: str) -> None:
        """移除已删除角色卡的置顶系统提示词运行态缓存，防止同名重建残留旧值。"""
        cid = (card_id or "").strip()
        if cid:
            self._card_pinned_prompt_flags.pop(cid, None)

    def is_card_pinned_prompts_enabled(self, card_id: str | None) -> bool:
        """查询指定角色卡是否启用全局置顶系统提示词（未记录或全局作用域默认 True）。"""
        cid = (card_id or "").strip()
        if not cid or cid == GLOBAL_SCOPE_ID:
            return True
        return self._card_pinned_prompt_flags.get(cid, True)

    def get_pinned_system_prompts(self) -> dict[SlotName, str]:
        """返回全部 7 个 Agent 的置顶系统提示词副本。"""
        return dict(self._pinned_system_prompts)

    def get_pinned_system_prompt(self, agent: SlotName) -> str:
        """获取指定 Agent 的置顶系统提示词（未配置返回空字符串）。"""
        return self._pinned_system_prompts.get(agent, "")

    def apply_pinned_system_prompt(self, agent: SlotName, base_prompt: str) -> str:
        """将指定 Agent 的置顶系统提示词前置到原 system_prompt 顶部。"""
        return prepend_pinned_system_prompt(self.get_pinned_system_prompt(agent), base_prompt)

    def register_driver(self, api_type: ApiType, driver: BaseDriver) -> None:
        """注册或替换指定协议类型的底层驱动（常用于测试注入 Fake Driver）。"""
        self._drivers[api_type] = driver

    def get_driver(self, api_type: ApiType) -> BaseDriver:
        """获取指定协议类型的底层驱动，未注册时抛出 LLMRegistryError。"""
        driver = self._drivers.get(api_type)
        if driver is None:
            raise LLMRegistryError(f"未注册协议驱动: {api_type}")
        return driver

    def set_http_client(self, client: httpx.AsyncClient | None) -> None:
        """替换底层共享 httpx.AsyncClient（供测试或自定义代理传输注入）。"""
        self._http_client = client
        self._external_client = client is not None

    def set_default_timeout_seconds(self, seconds: float) -> float:
        """动态更新全局 LLM 默认单次请求超时时间（秒）并同步更新共享 HTTP 客户端超时。"""
        safe = max(5.0, float(seconds))
        self.default_timeout_seconds = safe
        if self._http_client is not None and not self._external_client:
            self._http_client.timeout = httpx.Timeout(max(120.0, safe), connect=30.0)
        return safe

    def _get_or_create_client(self) -> httpx.AsyncClient:
        """延迟初始化共享 httpx.AsyncClient 连接池。"""
        if self._http_client is None:
            self._http_client = httpx.AsyncClient(
                timeout=httpx.Timeout(max(120.0, self.default_timeout_seconds), connect=30.0),
                limits=httpx.Limits(max_connections=100, max_keepalive_connections=20),
                verify=get_default_ssl_context(),
            )
            self._external_client = False
        return self._http_client

    async def aclose(self) -> None:
        """关闭由注册表内部创建的 HTTP 连接池（外部注入的 client 由调用方自行管理）。"""
        if self._http_client is not None and not self._external_client:
            await self._http_client.aclose()
            self._http_client = None

    def reload_from_records(
        self,
        providers: Sequence[Any],
        models: Sequence[Any],
        slots: Sequence[Any],
    ) -> None:
        """原子替换内存中的供应商、模型与槽位注册缓存，支持热更新。"""
        next_providers: dict[str, ProviderConfig] = {}
        for item in providers:
            p = _coerce_provider(item)
            next_providers[p.id] = p

        next_models: dict[str, ModelConfig] = {}
        for item in models:
            m = _coerce_model(item)
            next_models[m.id] = m

        next_slots: dict[tuple[str, SlotName], ModelSlotConfig] = {}
        for item in slots:
            s = _coerce_slot(item)
            next_slots[(s.scope_id, s.slot_name)] = s

        self._providers = next_providers
        self._models = next_models
        self._slots = next_slots

    async def reload_from_db(self, db_or_conn: Any) -> None:
        """直接从 app.db.database.Database 实例或原始 aiosqlite.Connection 加载并热刷新全部配置。"""
        providers_sql = (
            "SELECT id, display_name, api_type, base_url, api_key_enc, extra_headers, "
            "compat_json, enabled FROM providers"
        )
        models_sql = (
            "SELECT id, provider_id, model_name, context_window, max_output_tokens, "
            "supports_vision, supports_reasoning, default_thinking_level, cache_retention, "
            "json_output_mode, input_price_per_m, output_price_per_m FROM models"
        )
        models_sql_legacy = (
            "SELECT id, provider_id, model_name, context_window, max_output_tokens, "
            "supports_vision, supports_reasoning, default_thinking_level, cache_retention, "
            "input_price_per_m, output_price_per_m FROM models"
        )
        slots_sql = (
            "SELECT scope_id, slot_name, model_id, temperature, thinking_level FROM model_slots"
        )

        if hasattr(db_or_conn, "fetchall") and callable(db_or_conn.fetchall):
            provider_rows = await db_or_conn.fetchall(providers_sql)
            try:
                model_rows = await db_or_conn.fetchall(models_sql)
            except Exception as exc:
                # 兼容旧库缺失 json_output_mode 列时回退旧查询并默认 'auto'
                if "json_output_mode" not in str(exc) and "no such column" not in str(exc).lower():
                    raise
                model_rows = await db_or_conn.fetchall(models_sql_legacy)
            slot_rows = await db_or_conn.fetchall(slots_sql)
        else:
            # 兼容直接传入 aiosqlite.Connection
            async with db_or_conn.execute(providers_sql) as cur:
                p_cols = [d[0] for d in cur.description]
                provider_rows = [dict(zip(p_cols, row, strict=False)) for row in await cur.fetchall()]
            try:
                async with db_or_conn.execute(models_sql) as cur:
                    m_cols = [d[0] for d in cur.description]
                    model_rows = [dict(zip(m_cols, row, strict=False)) for row in await cur.fetchall()]
            except Exception as exc:
                if "json_output_mode" not in str(exc) and "no such column" not in str(exc).lower():
                    raise
                async with db_or_conn.execute(models_sql_legacy) as cur:
                    m_cols = [d[0] for d in cur.description]
                    model_rows = [dict(zip(m_cols, row, strict=False)) for row in await cur.fetchall()]
            async with db_or_conn.execute(slots_sql) as cur:
                s_cols = [d[0] for d in cur.description]
                slot_rows = [dict(zip(s_cols, row, strict=False)) for row in await cur.fetchall()]

        self.reload_from_records(provider_rows, model_rows, slot_rows)

        # 同步加载持久化在 app_settings 中的各 Agent 置顶系统提示词（兼容无 app_settings 表的精简测试库）
        pinned_sql = "SELECT value_json FROM app_settings WHERE key = ?"
        pinned_raw: Any = None
        try:
            if hasattr(db_or_conn, "fetchone") and callable(db_or_conn.fetchone):
                pinned_row = await db_or_conn.fetchone(
                    pinned_sql,
                    (AGENT_PINNED_SYSTEM_PROMPTS_SETTING_KEY,),
                )
                if pinned_row is not None:
                    pinned_raw = pinned_row["value_json"]
            elif hasattr(db_or_conn, "execute") and callable(db_or_conn.execute):
                async with db_or_conn.execute(
                    pinned_sql,
                    (AGENT_PINNED_SYSTEM_PROMPTS_SETTING_KEY,),
                ) as cur:
                    row = await cur.fetchone()
                    if row is not None:
                        pinned_raw = row[0]
        except Exception as exc:
            if "no such table" not in str(exc).lower():
                raise
        if isinstance(pinned_raw, str):
            try:
                parsed_pinned = json.loads(pinned_raw)
                if isinstance(parsed_pinned, Mapping):
                    self.set_pinned_system_prompts(parsed_pinned)
            except json.JSONDecodeError:
                pass
        elif isinstance(pinned_raw, Mapping):
            self.set_pinned_system_prompts(pinned_raw)

        # 同步加载各角色卡的置顶系统提示词启用开关（兼容无 cards 表或旧列缺失的精简测试库）
        card_flags_sql = "SELECT id, use_pinned_system_prompts FROM cards"
        next_card_flags: dict[str, bool] = {}
        try:
            if hasattr(db_or_conn, "fetchall") and callable(db_or_conn.fetchall):
                card_flag_rows = await db_or_conn.fetchall(card_flags_sql)
                for row in card_flag_rows:
                    next_card_flags[str(row["id"])] = bool(row["use_pinned_system_prompts"])
            elif hasattr(db_or_conn, "execute") and callable(db_or_conn.execute):
                async with db_or_conn.execute(card_flags_sql) as cur:
                    for row in await cur.fetchall():
                        next_card_flags[str(row[0])] = bool(row[1])
            self._card_pinned_prompt_flags = next_card_flags
        except Exception as exc:
            lowered = str(exc).lower()
            if "no such table" not in lowered and "no such column" not in lowered:
                raise

    async def reload(self) -> None:
        """调用已注册的异步 config_loader 回调热刷新内存配置。"""
        if self._config_loader is None:
            raise LLMRegistryError("未配置 config_loader，无法调用 reload()")
        providers, models, slots = await self._config_loader()
        self.reload_from_records(providers, models, slots)

    # --- 只读查询接口 ---

    def get_provider(self, provider_id: str) -> ProviderConfig | None:
        """按 ID 查询已注册供应商配置。"""
        p = self._providers.get(provider_id)
        return p.model_copy(deep=True) if p is not None else None

    def list_providers(self) -> list[ProviderConfig]:
        """返回所有已注册供应商配置副本。"""
        return [p.model_copy(deep=True) for p in self._providers.values()]

    def get_model(self, model_id: str) -> ModelConfig | None:
        """按 ID（provider_id/model_name）查询已注册模型配置。"""
        m = self._models.get(model_id)
        return m.model_copy(deep=True) if m is not None else None

    def list_models(self) -> list[ModelConfig]:
        """返回所有已注册模型配置副本。"""
        return [m.model_copy(deep=True) for m in self._models.values()]

    def list_slots(self, scope_id: str | None = None) -> list[ModelSlotConfig]:
        """返回全部或指定作用域的模型槽位配置。"""
        if scope_id is None:
            return [s.model_copy(deep=True) for s in self._slots.values()]
        return [
            s.model_copy(deep=True)
            for (sc, _), s in self._slots.items()
            if sc == scope_id
        ]

    # --- 槽位解析与跨供应商切换检测 ---

    def resolve_slot(self, card_id: str | None, slot_name: SlotName) -> ResolvedSlot:
        """解析指定角色卡的模型槽位；未命中单卡覆写时自动回退至 __global__。

        规则：
        - 槽位 thinking_level 为 None 时继承模型 default_thinking_level；
        - 若模型不支持推理（supports_reasoning=False），最终 thinking_level 归一为 "off"；
        - 供应商未找到或 enabled=False 时抛出 SlotResolutionError。
        """
        slot: ModelSlotConfig | None = None
        if card_id and card_id != GLOBAL_SCOPE_ID:
            slot = self._slots.get((card_id, slot_name))
        if slot is None:
            slot = self._slots.get((GLOBAL_SCOPE_ID, slot_name))
        if slot is None:
            raise SlotResolutionError(
                f"未找到模型槽位配置: card_id={card_id!r}, slot_name={slot_name!r}（且无 __global__ 默认配置）"
            )

        model = self._models.get(slot.model_id)
        if model is None:
            raise SlotResolutionError(
                f"槽位 {slot.scope_id}/{slot_name} 指向的模型不存在: {slot.model_id}"
            )

        provider = self._providers.get(model.provider_id)
        if provider is None:
            raise SlotResolutionError(
                f"模型 {model.id} 所属供应商不存在: {model.provider_id}"
            )
        if not provider.enabled:
            raise SlotResolutionError(
                f"模型 {model.id} 所属供应商已禁用: {provider.id}"
            )

        effective_thinking: ThinkingLevel = (
            slot.thinking_level if slot.thinking_level is not None else model.default_thinking_level
        )
        if not model.supports_reasoning:
            effective_thinking = "off"

        return ResolvedSlot(
            scope_id=slot.scope_id,
            slot_name=slot_name,
            provider=provider.model_copy(deep=True),
            model=model.model_copy(deep=True),
            temperature=slot.temperature,
            thinking_level=effective_thinking,
        )

    def resolve_model(
        self,
        model_id: str,
        *,
        temperature: float = 0.7,
        thinking_level: ThinkingLevel | None = None,
        slot_name: SlotName = "architect",
    ) -> ResolvedSlot:
        """直接按已注册 model_id 解析所属供应商与模型配置（供构建师工作台自由切换模型）。"""
        cleaned_id = (model_id or "").strip()
        if not cleaned_id:
            raise SlotResolutionError("未指定有效的 model_id")

        model = self._models.get(cleaned_id)
        if model is None:
            raise SlotResolutionError(f"指定的模型不存在: {cleaned_id}")

        provider = self._providers.get(model.provider_id)
        if provider is None:
            raise SlotResolutionError(
                f"模型 {model.id} 所属供应商不存在: {model.provider_id}"
            )
        if not provider.enabled:
            raise SlotResolutionError(
                f"模型 {model.id} 所属供应商已禁用: {provider.id}"
            )

        effective_thinking: ThinkingLevel = (
            thinking_level if thinking_level is not None else model.default_thinking_level
        )
        if not model.supports_reasoning:
            effective_thinking = "off"

        return ResolvedSlot(
            scope_id=GLOBAL_SCOPE_ID,
            slot_name=slot_name,
            provider=provider.model_copy(deep=True),
            model=model.model_copy(deep=True),
            temperature=temperature,
            thinking_level=effective_thinking,
        )

    def resolve_provider_key(self, provider: ProviderConfig) -> str:
        """解析供应商明文 API Key，优先采用运行态已注入的 provider.api_key。"""
        if provider.api_key is not None:
            return provider.api_key
        return resolve_api_key_secret(
            provider.api_key_enc,
            fernet=self._fernet,
            environ=self._environ,
        )

    def iter_decrypted_api_keys(self) -> list[str]:
        """返回所有已注册且可成功解密的非空供应商 API Key（保序去重，供流式前置脱敏使用）。"""
        keys: list[str] = []
        seen: set[str] = set()
        for provider in self._providers.values():
            try:
                resolved = self.resolve_provider_key(provider)
            except Exception:
                continue
            cleaned = (resolved or "").strip()
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                keys.append(cleaned)
        return keys

    async def fetch_remote_models(
        self,
        provider_id: str,
        *,
        existing_model_names: set[str] | None = None,
        timeout_seconds: float = 30.0,
    ) -> dict[str, Any]:
        """通过上游供应商的 /models（或对应协议端点）拉取远端可用模型清单。"""
        provider = self._providers.get(provider_id)
        if provider is None:
            raise SlotResolutionError(f"供应商不存在: {provider_id}")

        api_key = self.resolve_provider_key(provider)
        base = provider.base_url.strip().rstrip("/")
        if not base:
            raise LLMRegistryError(f"供应商 {provider_id} 未配置有效的 base_url")

        headers: dict[str, str] = {"Accept": "application/json"}
        for k, v in (provider.extra_headers or {}).items():
            if isinstance(k, str) and v is not None:
                headers[k] = str(v)

        candidate_urls: list[str] = []
        if provider.api_type in ("openai-completions", "openai-responses"):
            headers.setdefault("Authorization", f"Bearer {api_key}")
            candidate_urls.append(f"{base}/models")
            if not base.endswith("/v1") and "/v1/" not in base:
                candidate_urls.append(f"{base}/v1/models")
        elif provider.api_type == "anthropic-messages":
            headers.setdefault("x-api-key", api_key)
            headers.setdefault("anthropic-version", "2023-06-01")
            if base.endswith("/v1") or "/v1/" in base:
                candidate_urls.append(f"{base}/models")
            else:
                candidate_urls.append(f"{base}/v1/models")
                candidate_urls.append(f"{base}/models")
        elif provider.api_type == "google-genai":
            headers.setdefault("x-goog-api-key", api_key)
            if base.endswith("/v1beta") or base.endswith("/v1") or "/v1beta/" in base:
                candidate_urls.append(f"{base}/models")
            else:
                candidate_urls.append(f"{base}/v1beta/models")
                candidate_urls.append(f"{base}/models")
        else:
            headers.setdefault("Authorization", f"Bearer {api_key}")
            candidate_urls.append(f"{base}/models")

        client = self._get_or_create_client()
        last_error_detail = ""
        used_url = candidate_urls[0]
        payload: Any = None

        for idx, url in enumerate(candidate_urls):
            used_url = url
            try:
                resp = await client.get(url, headers=headers, timeout=timeout_seconds)
            except httpx.TimeoutException as exc:
                raise LLMRegistryError(f"请求上游模型列表超时（{url}）: {exc}") from exc
            except httpx.HTTPError as exc:
                raise LLMRegistryError(f"连接上游接口失败（{url}）: {exc}") from exc

            if resp.status_code == 404 and idx + 1 < len(candidate_urls):
                last_error_detail = f"HTTP 404 ({url})"
                continue

            if resp.status_code >= 400:
                snippet = (resp.text or "").strip()[:240]
                raise LLMRegistryError(
                    f"上游模型列表接口返回 HTTP {resp.status_code}（{url}）: {snippet or '请求被拒绝'}"
                )

            try:
                payload = resp.json()
            except ValueError as exc:
                raise LLMRegistryError(f"上游模型列表返回内容不是有效 JSON（{url}）") from exc
            break

        if payload is None:
            raise LLMRegistryError(f"无法获取上游模型列表: {last_error_detail or used_url}")

        # 统一提取列表项（兼容 OpenAI data / Gemini models / 顶层数组）
        raw_items: list[Any] = []
        if isinstance(payload, list):
            raw_items = payload
        elif isinstance(payload, dict):
            if isinstance(payload.get("data"), list):
                raw_items = payload["data"]
            elif isinstance(payload.get("models"), list):
                raw_items = payload["models"]
            elif isinstance(payload.get("items"), list):
                raw_items = payload["items"]

        existing_names = existing_model_names
        if existing_names is None:
            existing_names = {
                m.model_name for m in self._models.values() if m.provider_id == provider_id
            }

        seen: set[str] = set()
        models_out: list[dict[str, Any]] = []
        for item in raw_items:
            if isinstance(item, str):
                raw_name = item.strip()
                item_map: Mapping[str, Any] = {}
            elif isinstance(item, Mapping):
                # Gemini 过滤非对话生成模型（如纯 embedding）
                if provider.api_type == "google-genai":
                    methods = item.get("supportedGenerationMethods")
                    if isinstance(methods, list) and methods and "generateContent" not in methods:
                        continue
                raw_id = item.get("id") or item.get("name") or item.get("model")
                raw_name = str(raw_id).strip() if raw_id else ""
                item_map = item
            else:
                continue

            if not raw_name:
                continue
            if provider.api_type == "google-genai" and raw_name.startswith("models/"):
                raw_name = raw_name[len("models/") :]
            if not raw_name or raw_name in seen:
                continue
            seen.add(raw_name)

            meta = _infer_model_metadata(raw_name, item_map)
            meta["already_added"] = raw_name in existing_names
            models_out.append(meta)

        models_out.sort(key=lambda m: str(m["model_name"]).lower())
        return {
            "provider_id": provider_id,
            "endpoint": used_url,
            "count": len(models_out),
            "models": models_out,
        }

    def is_cross_provider_switch(
        self,
        previous_model_id: str | None,
        current_model_id: str | ModelConfig | None,
        *,
        previous_api_type: str | None = None,
    ) -> bool:
        """判定上一轮使用的 model_id 与当前目标模型是否发生了跨供应商、跨协议或跨模型切换。

        兼容传入 ModelConfig 或 model_id 字符串；解决 OpenRouter/OneAPI 等聚合中转商在同
        provider_id 下切换不同底层模型时的漏判问题，编排层可据此决定是否将 cards.prefix_dirty 置为 1。
        """
        if not previous_model_id or current_model_id is None:
            return False

        if isinstance(current_model_id, ModelConfig):
            curr_id = current_model_id.id
            curr_provider_id = current_model_id.provider_id
            curr_model_name = current_model_id.model_name
        else:
            curr_id = current_model_id.strip()
            if not curr_id:
                return False
            curr_model = self._models.get(curr_id)
            if curr_model is not None:
                curr_provider_id = curr_model.provider_id
                curr_model_name = curr_model.model_name
            elif "/" in curr_id:
                curr_provider_id, curr_model_name = curr_id.split("/", 1)
            else:
                curr_provider_id, curr_model_name = curr_id, ""

        prev_id = previous_model_id.strip()
        if not prev_id:
            return False
        prev_model = self._models.get(prev_id)
        if prev_model is not None:
            prev_provider_id = prev_model.provider_id
            prev_model_name = prev_model.model_name
        elif "/" in prev_id:
            prev_provider_id, prev_model_name = prev_id.split("/", 1)
        else:
            prev_provider_id, prev_model_name = prev_id, ""

        # 1. 不同供应商
        if prev_provider_id != curr_provider_id:
            return True

        # 2. 不同底层协议（含显式历史 api_type 与当前供应商配置比对）
        prev_provider = self._providers.get(prev_provider_id)
        curr_provider = self._providers.get(curr_provider_id)
        if previous_api_type is not None and curr_provider is not None:
            if previous_api_type != curr_provider.api_type:
                return True
        if prev_provider is not None and curr_provider is not None:
            if prev_provider.api_type != curr_provider.api_type:
                return True

        # 3. 模型级切换（解决同 provider_id 聚合商下不同底层模型切换漏判）
        if prev_id != curr_id:
            return True
        if prev_model_name and curr_model_name and prev_model_name != curr_model_name:
            return True
        return False

    def is_cross_model_switch(
        self,
        previous_model_id: str | None,
        current_model_id: str | ModelConfig | None,
        *,
        previous_api_type: str | None = None,
    ) -> bool:
        """is_cross_provider_switch 的模型级切换语义别名。"""
        return self.is_cross_provider_switch(
            previous_model_id,
            current_model_id,
            previous_api_type=previous_api_type,
        )

    # --- 统一流式与非流式调用入口 ---

    async def stream(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """直接按指定 ProviderConfig 与 ModelConfig 发起流式调用。

        所有鉴权、配置、网络、协议及中断异常均统一收口为流内 StreamErrorEvent。
        """
        opts = options or StreamOptions()
        try:
            if not provider.enabled:
                raise SlotResolutionError(f"供应商已禁用: {provider.id}")
            driver = self.get_driver(provider.api_type)
            resolved_key = self.resolve_provider_key(provider)
            runtime_provider = provider.model_copy(update={"api_key": resolved_key})
        except Exception as exc:
            err_msg = str(exc) or exc.__class__.__name__
            err_assistant = AssistantMessage(
                provider_id=provider.id,
                api_type=provider.api_type,
                model_name=model.model_name,
                stop_reason="error",
                error_message=err_msg,
            )
            yield StreamErrorEvent(
                stop_reason="error",
                error_message=err_msg,
                message=err_assistant,
            )
            return

        effective_context = context
        if opts.prompt_agent is not None and opts.apply_pinned_prompt is not False:
            effective_prompt = self.apply_pinned_system_prompt(
                opts.prompt_agent,
                context.system_prompt,
            )
            if effective_prompt != context.system_prompt:
                effective_context = context.model_copy(update={"system_prompt": effective_prompt})

        # 若调用方未显式传入 timeout，则自动应用全局运行时默认超时时间
        effective_opts = (
            opts
            if (options is not None and "timeout" in options.model_fields_set)
            else opts.model_copy(update={"timeout": self.default_timeout_seconds})
        )

        client = self._get_or_create_client()
        async for event in driver.stream(
            runtime_provider,
            model,
            effective_context,
            effective_opts,
            client=client,
        ):
            yield event

    async def complete(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions | None = None,
    ) -> AssistantMessage:
        """聚合 stream() 全部事件并返回最终 AssistantMessage。"""
        final_message: AssistantMessage | None = None
        async for event in self.stream(provider, model, context, options):
            if event.type in ("done", "error"):
                final_message = event.message
        if final_message is None:
            return AssistantMessage(
                provider_id=provider.id,
                api_type=provider.api_type,
                model_name=model.model_name,
                stop_reason="error",
                error_message="流结束但未产出终态事件",
            )
        return final_message

    async def stream_for_slot(
        self,
        card_id: str | None,
        slot_name: SlotName,
        context: LLMContext,
        options: StreamOptions | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """按 (card_id, slot_name) 自动解析槽位并发起流式调用。"""
        try:
            resolved = self.resolve_slot(card_id, slot_name)
        except Exception as exc:
            err_msg = str(exc) or exc.__class__.__name__
            err_assistant = AssistantMessage(
                provider_id="",
                api_type="openai-completions",
                model_name="",
                stop_reason="error",
                error_message=err_msg,
            )
            yield StreamErrorEvent(
                stop_reason="error",
                error_message=err_msg,
                message=err_assistant,
            )
            return

        base_opts = options or StreamOptions()
        effective_apply_pinned = (
            base_opts.apply_pinned_prompt
            if base_opts.apply_pinned_prompt is not None
            else self.is_card_pinned_prompts_enabled(card_id)
        )
        merged_opts = base_opts.model_copy(
            update={
                "temperature": (
                    base_opts.temperature
                    if base_opts.temperature is not None
                    else resolved.temperature
                ),
                "thinking_level": (
                    base_opts.thinking_level
                    if base_opts.thinking_level is not None
                    else resolved.thinking_level
                ),
                "prompt_agent": base_opts.prompt_agent or slot_name,
                "apply_pinned_prompt": effective_apply_pinned,
            }
        )
        async for event in self.stream(
            resolved.provider,
            resolved.model,
            context,
            merged_opts,
        ):
            yield event

    async def stream_for_model(
        self,
        model_id: str,
        context: LLMContext,
        options: StreamOptions | None = None,
        *,
        default_temperature: float = 0.7,
    ) -> AsyncIterator[StreamEvent]:
        """直接按已注册 model_id 发起流式调用（所有配置错误均收口为 StreamErrorEvent）。"""
        try:
            resolved = self.resolve_model(
                model_id,
                temperature=default_temperature,
            )
        except Exception as exc:
            err_msg = str(exc) or exc.__class__.__name__
            err_assistant = AssistantMessage(
                provider_id="",
                api_type="openai-completions",
                model_name="",
                stop_reason="error",
                error_message=err_msg,
            )
            yield StreamErrorEvent(
                stop_reason="error",
                error_message=err_msg,
                message=err_assistant,
            )
            return

        base_opts = options or StreamOptions()
        merged_opts = base_opts.model_copy(
            update={
                "temperature": (
                    base_opts.temperature
                    if base_opts.temperature is not None
                    else resolved.temperature
                ),
                "thinking_level": (
                    base_opts.thinking_level
                    if base_opts.thinking_level is not None
                    else resolved.thinking_level
                ),
            }
        )
        async for event in self.stream(
            resolved.provider,
            resolved.model,
            context,
            merged_opts,
        ):
            yield event

    async def complete_for_slot(
        self,
        card_id: str | None,
        slot_name: SlotName,
        context: LLMContext,
        options: StreamOptions | None = None,
    ) -> AssistantMessage:
        """按 (card_id, slot_name) 解析槽位并聚合返回最终 AssistantMessage。"""
        final_message: AssistantMessage | None = None
        async for event in self.stream_for_slot(card_id, slot_name, context, options):
            if event.type in ("done", "error"):
                final_message = event.message
        if final_message is None:
            return AssistantMessage(
                provider_id="",
                api_type="openai-completions",
                model_name="",
                stop_reason="error",
                error_message="槽位流结束但未产出终态事件",
            )
        return final_message

    async def probe_json_output_support(
        self,
        provider_id: str,
        model_name: str,
        *,
        timeout_seconds: float = 90.0,
    ) -> dict[str, Any]:
        """分级实测模型在当前协议下对强化 JSON 输出（json_schema / tool_forcing / json_object / prompt）的真实支持度。"""
        provider = self._providers.get(provider_id)
        if provider is None:
            raise SlotResolutionError(f"供应商不存在: {provider_id}")
        if not provider.enabled:
            raise SlotResolutionError(f"供应商已禁用: {provider_id}")

        model_id = f"{provider_id}/{model_name}"
        existing_model = self._models.get(model_id)
        probe_model = (
            existing_model.model_copy(deep=True)
            if existing_model is not None
            else ModelConfig(
                id=model_id,
                provider_id=provider_id,
                model_name=model_name,
                context_window=128000,
                max_output_tokens=4096,
                supports_vision=False,
                supports_reasoning=False,
                default_thinking_level="off",
                cache_retention="none",
            )
        )

        probe_schema: dict[str, Any] = {
            "type": "object",
            "properties": {
                "probe_status": {"type": "string", "enum": ["ok"]},
                "sum_value": {"type": "integer"},
                "verified": {"type": "boolean"},
            },
            "required": ["probe_status", "sum_value", "verified"],
            "additionalProperties": False,
        }

        def _validate_probe_obj(obj: Any) -> bool:
            if not isinstance(obj, dict):
                return False
            if set(obj.keys()) != {"probe_status", "sum_value", "verified"}:
                return False
            return (
                obj.get("probe_status") == "ok"
                and obj.get("sum_value") == 42
                and obj.get("verified") is True
            )

        def _parse_json_output(raw_text: str, *, strict_pure: bool) -> tuple[bool, str | None]:
            stripped = (raw_text or "").strip()
            if not stripped:
                return False, "模型返回空内容"
            if strict_pure:
                if stripped.startswith("```"):
                    return False, "输出包含 Markdown 代码块，未严格遵守纯 JSON 返回"
                try:
                    parsed = json.loads(stripped)
                except ValueError as exc:
                    return False, f"非纯 JSON 文本: {exc}"
                if not _validate_probe_obj(parsed):
                    return False, f"JSON 字段未严格匹配 Schema: {stripped[:160]}"
                return True, None
            # 容错解析（用于 prompt 兜底）
            candidate = stripped
            if "```" in candidate:
                parts = candidate.split("```")
                for idx in range(1, len(parts), 2):
                    seg = parts[idx].strip()
                    if seg.lower().startswith("json"):
                        seg = seg[4:].strip()
                    if seg:
                        candidate = seg
                        break
            try:
                parsed = parse_json_with_repair(candidate)
            except Exception as exc:
                return False, f"无法解析 JSON: {exc}"
            if not _validate_probe_obj(parsed):
                return False, f"JSON 字段不匹配: {candidate[:160]}"
            return True, None

        # 按协议决定检测优先级梯队
        if provider.api_type == "anthropic-messages":
            ladder: list[tuple[JsonOutputMode, str, bool]] = [
                (
                    "json_schema",
                    "请根据结构化输出 Schema 计算 17 + 25 并返回通过结果。",
                    True,
                ),
                (
                    "tool_forcing",
                    "请根据结构化输出 Schema 计算 17 + 25 并返回通过结果。",
                    True,
                ),
                (
                    "prompt",
                    '请仅返回一个 JSON 对象，精确包含三个字段：{"probe_status":"ok","sum_value":42,"verified":true}，不要输出任何额外文字。',
                    False,
                ),
            ]
        else:
            ladder = [
                (
                    "json_schema",
                    "请严格按照系统传入的结构化 JSON Schema，对 17 + 25 的计算结果返回通过状态。",
                    True,
                ),
                (
                    "json_object",
                    '请仅输出严格 JSON 对象，精确包含三个键且无多余键：{"probe_status":"ok","sum_value":42,"verified":true}，严禁使用 Markdown 代码块。',
                    True,
                ),
                (
                    "prompt",
                    '请仅输出 JSON 对象，精确包含三个键：{"probe_status":"ok","sum_value":42,"verified":true}，不要输出其他解释。',
                    False,
                ),
            ]

        attempts: list[dict[str, Any]] = []
        recommended: JsonOutputMode | None = None
        last_error: str | None = None

        for mode, user_text, strict_pure in ladder:
            t0 = time.monotonic()
            ctx = LLMContext(
                system_prompt="你是结构化 JSON 能力探针，只返回要求的 JSON 数据。",
                messages=[UserMessage(content=user_text)],
                tools=[],
            )
            opts = StreamOptions(
                temperature=0.0,
                max_tokens=512,
                thinking_level="off",
                cache_retention="none",
                json_schema=probe_schema,
                json_schema_name="json_capability_probe",
                json_output_mode_override=mode,
                timeout=timeout_seconds,
                max_retries=0,
            )
            msg = await self.complete(provider, probe_model, ctx, opts)
            elapsed_ms = int((time.monotonic() - t0) * 1000)

            if msg.stop_reason == "error":
                err_text = msg.error_message or "上游调用失败"
                last_error = err_text
                attempts.append(
                    {
                        "mode": mode,
                        "passed": False,
                        "elapsed_ms": elapsed_ms,
                        "error": err_text[:300],
                        "raw_preview": "",
                    }
                )
                # 明显属于鉴权/限额 429/401/403 或连接错误时直接中止后续无意义探测
                lower_err = err_text.lower()
                if any(tok in lower_err for tok in ("http 429", "http 401", "http 403", "rate_limit", "使用上限", "连接")):
                    break
                continue

            raw_text = "".join(b.text for b in msg.content if isinstance(b, TextBlock)).strip()
            ok, reason = _parse_json_output(raw_text, strict_pure=strict_pure)
            attempts.append(
                {
                    "mode": mode,
                    "passed": ok,
                    "elapsed_ms": elapsed_ms,
                    "error": reason,
                    "raw_preview": raw_text[:180],
                }
            )
            if ok:
                recommended = mode
                break
            last_error = reason

        mode_labels: dict[str, str] = {
            "json_schema": "原生强化 JSON Schema（最高优先）",
            "tool_forcing": "工具强制结构化 JSON Schema（高可靠）",
            "json_object": "原生 JSON Object 模式",
            "prompt": "仅提示词 JSON 引导（跳过原生约束防报错）",
        }
        if recommended is not None:
            return {
                "ok": True,
                "provider_id": provider_id,
                "model_id": model_id,
                "model_name": model_name,
                "api_type": provider.api_type,
                "recommended_mode": recommended,
                "supports_strict_json": recommended in ("json_schema", "tool_forcing"),
                "supports_native_json": recommended in ("json_schema", "tool_forcing", "json_object"),
                "summary": f"检测完成：支持 {mode_labels[recommended]}",
                "attempts": attempts,
            }
        return {
            "ok": False,
            "provider_id": provider_id,
            "model_id": model_id,
            "model_name": model_name,
            "api_type": provider.api_type,
            "recommended_mode": None,
            "supports_strict_json": False,
            "supports_native_json": False,
            "summary": f"检测未通过：{last_error or '未知错误'}",
            "attempts": attempts,
        }
