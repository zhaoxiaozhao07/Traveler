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
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from typing import Any, Protocol

import httpx
from cryptography.fernet import Fernet, InvalidToken

from app.llm.providers import BaseDriver, create_default_drivers
from app.llm.types import (
    ApiType,
    AssistantMessage,
    LLMContext,
    ModelConfig,
    ModelSlotConfig,
    ProviderConfig,
    ResolvedSlot,
    SlotName,
    StreamErrorEvent,
    StreamEvent,
    StreamOptions,
    ThinkingLevel,
)

GLOBAL_SCOPE_ID = "__global__"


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
    return ModelConfig.model_validate(data)


def _coerce_slot(item: Any) -> ModelSlotConfig:
    """将任意槽位记录归一化为 ModelSlotConfig。"""
    if isinstance(item, ModelSlotConfig):
        return item.model_copy(deep=True)
    data = _to_record_dict(item)
    if data.get("thinking_level") == "":
        data["thinking_level"] = None
    return ModelSlotConfig.model_validate(data)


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
    ) -> None:
        self._external_client = http_client is not None
        self._http_client = http_client
        self._fernet = fernet or (build_fernet_from_secret(secret_key) if secret_key else None)
        self._drivers: dict[ApiType, BaseDriver] = create_default_drivers()
        if drivers:
            self._drivers.update(drivers)
        self._config_loader = config_loader
        self._environ = environ

        self._providers: dict[str, ProviderConfig] = {}
        self._models: dict[str, ModelConfig] = {}
        self._slots: dict[tuple[str, SlotName], ModelSlotConfig] = {}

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

    def _get_or_create_client(self) -> httpx.AsyncClient:
        """延迟初始化共享 httpx.AsyncClient 连接池。"""
        if self._http_client is None:
            self._http_client = httpx.AsyncClient(
                timeout=httpx.Timeout(120.0, connect=20.0),
                limits=httpx.Limits(max_connections=100, max_keepalive_connections=20),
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
            "input_price_per_m, output_price_per_m FROM models"
        )
        slots_sql = (
            "SELECT scope_id, slot_name, model_id, temperature, thinking_level FROM model_slots"
        )

        if hasattr(db_or_conn, "fetchall") and callable(db_or_conn.fetchall):
            provider_rows = await db_or_conn.fetchall(providers_sql)
            model_rows = await db_or_conn.fetchall(models_sql)
            slot_rows = await db_or_conn.fetchall(slots_sql)
        else:
            # 兼容直接传入 aiosqlite.Connection
            async with db_or_conn.execute(providers_sql) as cur:
                p_cols = [d[0] for d in cur.description]
                provider_rows = [dict(zip(p_cols, row, strict=False)) for row in await cur.fetchall()]
            async with db_or_conn.execute(models_sql) as cur:
                m_cols = [d[0] for d in cur.description]
                model_rows = [dict(zip(m_cols, row, strict=False)) for row in await cur.fetchall()]
            async with db_or_conn.execute(slots_sql) as cur:
                s_cols = [d[0] for d in cur.description]
                slot_rows = [dict(zip(s_cols, row, strict=False)) for row in await cur.fetchall()]

        self.reload_from_records(provider_rows, model_rows, slot_rows)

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

    def resolve_provider_key(self, provider: ProviderConfig) -> str:
        """解析供应商明文 API Key，优先采用运行态已注入的 provider.api_key。"""
        if provider.api_key is not None:
            return provider.api_key
        return resolve_api_key_secret(
            provider.api_key_enc,
            fernet=self._fernet,
            environ=self._environ,
        )

    def is_cross_provider_switch(
        self,
        previous_model_id: str | None,
        target_model: ModelConfig,
    ) -> bool:
        """判定上一轮使用的 model_id 与当前目标模型是否发生了跨供应商或跨协议切换。

        编排层可据此决定是否将 cards.prefix_dirty 置为 1。
        """
        if not previous_model_id:
            return False
        prev_provider_id = (
            previous_model_id.split("/", 1)[0] if "/" in previous_model_id else previous_model_id
        )
        if prev_provider_id != target_model.provider_id:
            return True
        prev_model = self._models.get(previous_model_id)
        if prev_model is None:
            return False
        prev_provider = self._providers.get(prev_model.provider_id)
        curr_provider = self._providers.get(target_model.provider_id)
        if prev_provider and curr_provider and prev_provider.api_type != curr_provider.api_type:
            return True
        return False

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

        client = self._get_or_create_client()
        async for event in driver.stream(
            runtime_provider,
            model,
            context,
            opts,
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
