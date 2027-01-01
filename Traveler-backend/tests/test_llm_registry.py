"""app/llm/registry.py 注册表、密钥解析、槽位回退与 SQLite 热刷新单元测试。"""

from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import aiosqlite
import httpx
import pytest
from cryptography.fernet import Fernet

from app.db.database import Database
from app.llm.providers.base import BaseDriver
from app.llm.registry import (
    GLOBAL_SCOPE_ID,
    ApiKeyResolutionError,
    LLMRegistry,
    SlotResolutionError,
    build_fernet_from_secret,
    encrypt_api_key,
    resolve_api_key_secret,
)
from app.llm.types import (
    AssistantMessage,
    LLMContext,
    ModelConfig,
    ModelSlotConfig,
    ProviderConfig,
    StreamDoneEvent,
    StreamErrorEvent,
    StreamEvent,
    StreamOptions,
    StreamStartEvent,
    TextBlock,
    TextDeltaEvent,
    TextEndEvent,
    TextStartEvent,
    Usage,
    UserMessage,
)


class _FakeDriver(BaseDriver):
    """用于验证 registry 参数合并、密钥传递与驱动路由的测试假驱动。"""

    api_type = "openai-completions"

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        self.calls.append(
            {
                "provider": provider,
                "model": model,
                "context": context,
                "options": options,
                "client": client,
            }
        )
        yield StreamStartEvent()
        yield TextStartEvent(content_index=0)
        yield TextDeltaEvent(content_index=0, delta=f"echo:{model.model_name}")
        yield TextEndEvent(content_index=0)
        msg = AssistantMessage(
            content=[TextBlock(text=f"echo:{model.model_name}")],
            provider_id=provider.id,
            api_type=provider.api_type,
            model_name=model.model_name,
            stop_reason="stop",
            usage=Usage(input=10, output=5, total_tokens=15),
        )
        yield StreamDoneEvent(stop_reason="stop", message=msg, usage=msg.usage)


def test_resolve_api_key_secret_supports_env_plain_and_fernet() -> None:
    """验证 env:VAR_NAME、plain:... 与 Fernet 密文解析及异常诊断。"""
    assert resolve_api_key_secret("env:MY_KEY", environ={"MY_KEY": "sk-from-env"}) == "sk-from-env"
    with pytest.raises(ApiKeyResolutionError):
        resolve_api_key_secret("env:MISSING_KEY", environ={})

    assert resolve_api_key_secret("plain:sk-test-plain") == "sk-test-plain"
    assert resolve_api_key_secret("plain:") == ""

    fernet = build_fernet_from_secret("my-custom-master-secret")
    token = encrypt_api_key("sk-encrypted-secret", fernet)
    assert resolve_api_key_secret(token, fernet=fernet) == "sk-encrypted-secret"
    assert resolve_api_key_secret(f"enc:{token}", fernet=fernet) == "sk-encrypted-secret"

    with pytest.raises(ApiKeyResolutionError):
        resolve_api_key_secret(token, fernet=None)

    wrong_fernet = Fernet(Fernet.generate_key())
    with pytest.raises(ApiKeyResolutionError):
        resolve_api_key_secret(token, fernet=wrong_fernet)


def test_registry_reload_from_records_and_slot_fallback_and_inheritance() -> None:
    """验证 reload_from_records、单卡槽位覆写、__global__ 回退与 thinking_level 继承逻辑。"""
    registry = LLMRegistry()
    registry.reload_from_records(
        providers=[
            {
                "id": "openai",
                "display_name": "OpenAI",
                "api_type": "openai-completions",
                "base_url": "https://api.openai.com/v1",
                "api_key_enc": "plain:sk-oai",
                "extra_headers": '{"X-Org": "demo"}',
                "compat_json": '{"supports_developer_role": true}',
                "enabled": 1,
            },
            {
                "id": "anthropic",
                "display_name": "Anthropic",
                "api_type": "anthropic-messages",
                "base_url": "https://api.anthropic.com",
                "api_key_enc": "plain:sk-ant",
                "enabled": 1,
            },
            {
                "id": "disabled_p",
                "display_name": "Disabled",
                "api_type": "openai-completions",
                "base_url": "https://disabled.local",
                "api_key_enc": "plain:none",
                "enabled": 0,
            },
        ],
        models=[
            {
                "id": "openai/gpt-4o",
                "provider_id": "openai",
                "model_name": "gpt-4o",
                "context_window": 128000,
                "supports_vision": 1,
                "supports_reasoning": 0,
                "default_thinking_level": "high",  # 非推理模型解析后应强制为 off
            },
            {
                "id": "anthropic/claude-sonnet-4-6",
                "provider_id": "anthropic",
                "model_name": "claude-sonnet-4-6",
                "context_window": 200000,
                "supports_vision": 1,
                "supports_reasoning": 1,
                "default_thinking_level": "medium",
            },
            {
                "id": "disabled_p/m1",
                "provider_id": "disabled_p",
                "model_name": "m1",
                "context_window": 32000,
            },
        ],
        slots=[
            {
                "scope_id": GLOBAL_SCOPE_ID,
                "slot_name": "main",
                "model_id": "anthropic/claude-sonnet-4-6",
                "temperature": 0.7,
                "thinking_level": None,  # 继承模型默认 medium
            },
            {
                "scope_id": "card_alice",
                "slot_name": "main",
                "model_id": "anthropic/claude-sonnet-4-6",
                "temperature": 0.9,
                "thinking_level": "high",  # 单卡覆写为 high
            },
            {
                "scope_id": GLOBAL_SCOPE_ID,
                "slot_name": "back",
                "model_id": "openai/gpt-4o",
                "temperature": 0.2,
                "thinking_level": "low",
            },
            {
                "scope_id": GLOBAL_SCOPE_ID,
                "slot_name": "compact",
                "model_id": "disabled_p/m1",
                "temperature": 0.3,
                "thinking_level": None,
            },
        ],
    )

    # 1. 命中单卡覆写
    alice_main = registry.resolve_slot("card_alice", "main")
    assert alice_main.scope_id == "card_alice"
    assert alice_main.temperature == pytest.approx(0.9)
    assert alice_main.thinking_level == "high"

    # 2. 未命中单卡时回退 __global__，且 thinking_level=None 继承模型默认 medium
    bob_main = registry.resolve_slot("card_bob", "main")
    assert bob_main.scope_id == GLOBAL_SCOPE_ID
    assert bob_main.temperature == pytest.approx(0.7)
    assert bob_main.thinking_level == "medium"

    # 3. 非推理模型强制 thinking_level="off"
    back_slot = registry.resolve_slot("card_bob", "back")
    assert back_slot.thinking_level == "off"
    assert back_slot.provider.extra_headers == {"X-Org": "demo"}

    # 4. 跨供应商切换检测
    assert registry.is_cross_provider_switch("openai/gpt-4o", bob_main.model) is True
    assert (
        registry.is_cross_provider_switch("anthropic/claude-sonnet-4-6", bob_main.model) is False
    )

    # 5. 禁用供应商与缺失槽位均抛 SlotResolutionError
    with pytest.raises(SlotResolutionError):
        registry.resolve_slot("card_bob", "compact")
    with pytest.raises(SlotResolutionError):
        registry.resolve_slot("card_bob", "heartbeat")


async def test_registry_reload_from_sqlite_database_and_raw_aiosqlite() -> None:
    """验证直接从 app.db.database.Database 与原始 aiosqlite.Connection 加载并热刷新配置。"""
    db = Database(":memory:")
    await db.connect()
    try:
        await db.execute_write(
            "INSERT INTO providers (id, display_name, api_type, base_url, api_key_enc, extra_headers, compat_json, enabled, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "local_vllm",
                "Local vLLM",
                "openai-completions",
                "http://127.0.0.1:8001/v1",
                "plain:token-1",
                '{"X-Local": "1"}',
                '{"max_tokens_field": "max_tokens"}',
                1,
                1700000000,
            ),
        )
        await db.execute_write(
            "INSERT INTO models (id, provider_id, model_name, context_window, max_output_tokens, supports_vision, supports_reasoning, default_thinking_level, cache_retention, input_price_per_m, output_price_per_m) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "local_vllm/qwen3-32b",
                "local_vllm",
                "qwen3-32b",
                65536,
                4096,
                0,
                1,
                "low",
                "none",
                0.0,
                0.0,
            ),
        )
        await db.execute_write(
            "INSERT INTO model_slots (scope_id, slot_name, model_id, temperature, thinking_level, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            ("__global__", "main", "local_vllm/qwen3-32b", 0.75, None, 1700000000),
        )

        registry = LLMRegistry()
        await registry.reload_from_db(db)

        resolved = registry.resolve_slot("card_1", "main")
        assert resolved.provider.id == "local_vllm"
        assert resolved.model.model_name == "qwen3-32b"
        assert resolved.thinking_level == "low"
        assert resolved.temperature == pytest.approx(0.75)

        # 热修改数据库并刷新
        await db.execute_write(
            "UPDATE model_slots SET temperature = ?, thinking_level = ? WHERE scope_id = ? AND slot_name = ?",
            (0.4, "high", "__global__", "main"),
        )
        await registry.reload_from_db(db.conn)
        reloaded = registry.resolve_slot("card_1", "main")
        assert reloaded.temperature == pytest.approx(0.4)
        assert reloaded.thinking_level == "high"
    finally:
        await db.close()

    # 验证直接传入独立 aiosqlite.Connection 也能工作
    async with aiosqlite.connect(":memory:") as conn:
        await conn.executescript(
            """
            CREATE TABLE providers (id TEXT, display_name TEXT, api_type TEXT, base_url TEXT, api_key_enc TEXT, extra_headers TEXT, compat_json TEXT, enabled INTEGER);
            CREATE TABLE models (id TEXT, provider_id TEXT, model_name TEXT, context_window INTEGER, max_output_tokens INTEGER, supports_vision INTEGER, supports_reasoning INTEGER, default_thinking_level TEXT, cache_retention TEXT, input_price_per_m REAL, output_price_per_m REAL);
            CREATE TABLE model_slots (scope_id TEXT, slot_name TEXT, model_id TEXT, temperature REAL, thinking_level TEXT);
            """
        )
        registry2 = LLMRegistry()
        await registry2.reload_from_db(conn)
        assert registry2.list_providers() == []


async def test_registry_stream_and_complete_for_slot_with_fake_driver_and_error_handling() -> None:
    """验证 stream_for_slot / complete_for_slot、Fake Driver 注入、密钥解析及异常流内收口。"""
    fernet = build_fernet_from_secret("unit-test-secret")
    enc_key = encrypt_api_key("sk-decrypted-ok", fernet)
    fake_driver = _FakeDriver()

    # 外部注入 client，验证 aclose() 不会误关外部 client
    external_client = httpx.AsyncClient(
        transport=httpx.MockTransport(lambda req: httpx.Response(200))
    )
    registry = LLMRegistry(
        http_client=external_client,
        fernet=fernet,
        drivers={"openai-completions": fake_driver},
        environ={"GOOD_KEY": "sk-env-ok"},
    )
    registry.reload_from_records(
        providers=[
            ProviderConfig(
                id="p1",
                display_name="P1",
                api_type="openai-completions",
                base_url="https://api.example.com/v1",
                api_key_enc=enc_key,
            ),
            ProviderConfig(
                id="p_bad_env",
                display_name="BadEnv",
                api_type="openai-completions",
                base_url="https://api.example.com/v1",
                api_key_enc="env:NOT_EXIST_SECRET",
            ),
        ],
        models=[
            ModelConfig(
                id="p1/model-a",
                provider_id="p1",
                model_name="model-a",
                context_window=64000,
                supports_reasoning=True,
                default_thinking_level="medium",
            ),
            ModelConfig(
                id="p_bad_env/model-b",
                provider_id="p_bad_env",
                model_name="model-b",
                context_window=64000,
            ),
        ],
        slots=[
            ModelSlotConfig(
                scope_id=GLOBAL_SCOPE_ID,
                slot_name="main",
                model_id="p1/model-a",
                temperature=0.65,
                thinking_level=None,
            ),
            ModelSlotConfig(
                scope_id=GLOBAL_SCOPE_ID,
                slot_name="back",
                model_id="p_bad_env/model-b",
                temperature=0.1,
            ),
        ],
    )

    try:
        # 1. 正常调用：继承槽位 temperature=0.65 与 thinking_level=medium，解密 api_key
        msg = await registry.complete_for_slot(
            "card_x",
            "main",
            LLMContext(messages=[UserMessage(content="你好")]),
        )
        assert msg.stop_reason == "stop"
        assert msg.content[0].text == "echo:model-a"
        assert len(fake_driver.calls) == 1
        assert fake_driver.calls[0]["provider"].api_key == "sk-decrypted-ok"
        assert fake_driver.calls[0]["options"].temperature == pytest.approx(0.65)
        assert fake_driver.calls[0]["options"].thinking_level == "medium"

        # 2. 单次 options 显式覆盖 temperature 与 thinking_level
        await registry.complete_for_slot(
            "card_x",
            "main",
            LLMContext(messages=[UserMessage(content="覆盖测试")]),
            StreamOptions(temperature=0.2, thinking_level="high"),
        )
        assert fake_driver.calls[1]["options"].temperature == pytest.approx(0.2)
        assert fake_driver.calls[1]["options"].thinking_level == "high"

        # 3. 环境变量缺失时 stream_for_slot 必须收口为 StreamErrorEvent 而非抛出异常
        bad_key_events = [
            ev
            async for ev in registry.stream_for_slot(
                "card_x",
                "back",
                LLMContext(messages=[UserMessage(content="测试缺密钥")]),
            )
        ]
        assert len(bad_key_events) == 1
        assert isinstance(bad_key_events[0], StreamErrorEvent)
        assert "NOT_EXIST_SECRET" in bad_key_events[0].error_message

        # 4. 槽位不存在时同样收口为 StreamErrorEvent
        missing_slot_events = [
            ev
            async for ev in registry.stream_for_slot(
                "card_x",
                "memory",
                LLMContext(messages=[UserMessage(content="测试缺槽位")]),
            )
        ]
        assert len(missing_slot_events) == 1
        assert isinstance(missing_slot_events[0], StreamErrorEvent)

        await registry.aclose()
        assert external_client.is_closed is False
    finally:
        await external_client.aclose()


async def test_registry_reload_from_db_preserves_json_output_mode_and_legacy_fallback() -> None:
    """验证 reload_from_db 完整读取 json_output_mode，并在旧库缺失该列时安全回退 'auto'。"""
    db = Database(":memory:")
    await db.connect()
    try:
        await db.execute_write(
            "INSERT INTO providers (id, display_name, api_type, base_url, api_key_enc, extra_headers, compat_json, enabled, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "p_json",
                "JSON Provider",
                "openai-completions",
                "https://api.example.com/v1",
                "plain:sk-json",
                "{}",
                "{}",
                1,
                1700000000,
            ),
        )
        await db.execute_write(
            "INSERT INTO models (id, provider_id, model_name, context_window, max_output_tokens, supports_vision, supports_reasoning, default_thinking_level, cache_retention, json_output_mode, input_price_per_m, output_price_per_m) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "p_json/m_obj",
                "p_json",
                "m_obj",
                128000,
                4096,
                0,
                0,
                "off",
                "auto",
                "json_object",
                0.0,
                0.0,
            ),
        )
        await db.execute_write(
            "INSERT INTO models (id, provider_id, model_name, context_window, max_output_tokens, supports_vision, supports_reasoning, default_thinking_level, cache_retention, json_output_mode, input_price_per_m, output_price_per_m) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "p_json/m_prompt",
                "p_json",
                "m_prompt",
                128000,
                4096,
                0,
                0,
                "off",
                "auto",
                "prompt",
                0.0,
                0.0,
            ),
        )

        registry = LLMRegistry()
        await registry.reload_from_db(db)
        m_obj = registry.get_model("p_json/m_obj")
        m_prompt = registry.get_model("p_json/m_prompt")
        assert m_obj is not None and m_obj.json_output_mode == "json_object"
        assert m_prompt is not None and m_prompt.json_output_mode == "prompt"

        # 原始 aiosqlite.Connection 路径同样保真
        registry_conn = LLMRegistry()
        await registry_conn.reload_from_db(db.conn)
        m_obj2 = registry_conn.get_model("p_json/m_obj")
        assert m_obj2 is not None and m_obj2.json_output_mode == "json_object"
    finally:
        await db.close()

    # 模拟缺失 json_output_mode 列的旧库，回退 'auto'
    async with aiosqlite.connect(":memory:") as legacy_conn:
        await legacy_conn.executescript(
            """
            CREATE TABLE providers (id TEXT, display_name TEXT, api_type TEXT, base_url TEXT, api_key_enc TEXT, extra_headers TEXT, compat_json TEXT, enabled INTEGER);
            CREATE TABLE models (id TEXT, provider_id TEXT, model_name TEXT, context_window INTEGER, max_output_tokens INTEGER, supports_vision INTEGER, supports_reasoning INTEGER, default_thinking_level TEXT, cache_retention TEXT, input_price_per_m REAL, output_price_per_m REAL);
            CREATE TABLE model_slots (scope_id TEXT, slot_name TEXT, model_id TEXT, temperature REAL, thinking_level TEXT);
            INSERT INTO providers VALUES ('old_p', 'Old', 'openai-completions', 'https://old.local/v1', 'plain:k', '{}', '{}', 1);
            INSERT INTO models VALUES ('old_p/m1', 'old_p', 'm1', 32000, 4096, 0, 0, 'off', 'none', 0.0, 0.0);
            """
        )
        legacy_registry = LLMRegistry()
        await legacy_registry.reload_from_db(legacy_conn)
        old_m = legacy_registry.get_model("old_p/m1")
        assert old_m is not None
        assert old_m.json_output_mode == "auto"


def test_registry_cross_model_switch_and_iter_decrypted_api_keys() -> None:
    """验证同聚合商模型级切换检测、previous_api_type 判定与 iter_decrypted_api_keys 脱敏密钥提取。"""
    fernet = build_fernet_from_secret("registry-keys-secret")
    enc_openrouter = encrypt_api_key("sk-or-secret-key", fernet)
    enc_dup = encrypt_api_key("sk-or-secret-key", fernet)

    registry = LLMRegistry(
        fernet=fernet,
        environ={"TEST_ENV_API_KEY": "sk-env-secret-key"},
    )
    registry.reload_from_records(
        providers=[
            ProviderConfig(
                id="openrouter",
                api_type="openai-completions",
                base_url="https://openrouter.ai/api/v1",
                api_key_enc=f"enc:{enc_openrouter}",
            ),
            ProviderConfig(
                id="openrouter_mirror",
                api_type="openai-completions",
                base_url="https://openrouter.ai/api/v1",
                api_key_enc=enc_dup,
            ),
            ProviderConfig(
                id="env_p",
                api_type="anthropic-messages",
                base_url="https://api.anthropic.com",
                api_key_enc="env:TEST_ENV_API_KEY",
            ),
            ProviderConfig(
                id="broken_p",
                api_type="google-genai",
                base_url="https://generativelanguage.googleapis.com",
                api_key_enc="env:MISSING_SECRET_VAR",
            ),
            ProviderConfig(
                id="empty_p",
                api_type="openai-completions",
                base_url="http://127.0.0.1:8000/v1",
                api_key_enc="plain:   ",
            ),
        ],
        models=[
            ModelConfig(
                id="openrouter/anthropic/claude-sonnet-4",
                provider_id="openrouter",
                model_name="anthropic/claude-sonnet-4",
            ),
            ModelConfig(
                id="openrouter/openai/gpt-4o",
                provider_id="openrouter",
                model_name="openai/gpt-4o",
            ),
        ],
        slots=[],
    )

    # 同聚合商不同底层模型必须判为切换（支持 str 与 ModelConfig 两种形态）
    gpt_model = registry.get_model("openrouter/openai/gpt-4o")
    assert gpt_model is not None
    assert (
        registry.is_cross_provider_switch(
            "openrouter/anthropic/claude-sonnet-4",
            "openrouter/openai/gpt-4o",
        )
        is True
    )
    assert (
        registry.is_cross_provider_switch(
            "openrouter/anthropic/claude-sonnet-4",
            gpt_model,
        )
        is True
    )
    assert (
        registry.is_cross_model_switch(
            "openrouter/anthropic/claude-sonnet-4",
            gpt_model,
        )
        is True
    )

    # 同模型同协议为 False；若历史 api_type 不同则为 True
    assert (
        registry.is_cross_provider_switch(
            "openrouter/openai/gpt-4o",
            "openrouter/openai/gpt-4o",
            previous_api_type="openai-completions",
        )
        is False
    )
    assert (
        registry.is_cross_provider_switch(
            "openrouter/openai/gpt-4o",
            "openrouter/openai/gpt-4o",
            previous_api_type="anthropic-messages",
        )
        is True
    )

    # iter_decrypted_api_keys 保序去重、跳过不可解密项与空白项
    decrypted_keys = registry.iter_decrypted_api_keys()
    assert decrypted_keys == ["sk-or-secret-key", "sk-env-secret-key"]


def test_default_thinking_level_high_and_custom_manual_level() -> None:
    """验证模型默认思考档位为 high，且支持手动输入自定义档位并在各驱动中安全透传。"""
    from app.llm.providers.google_genai import _map_google_thinking_level

    m_default = ModelConfig(
        id="p1/default-m",
        provider_id="p1",
        model_name="default-m",
        supports_reasoning=True,
    )
    assert m_default.default_thinking_level == "high"

    m_custom = ModelConfig(
        id="p1/custom-m",
        provider_id="p1",
        model_name="custom-m",
        supports_reasoning=True,
        default_thinking_level="  custom_effort  ",
    )
    assert m_custom.default_thinking_level == "custom_effort"

    slot_empty = ModelSlotConfig(
        scope_id="__global__",
        slot_name="main",
        model_id="p1/custom-m",
        thinking_level="   ",
    )
    assert slot_empty.thinking_level is None
    assert _map_google_thinking_level("custom_effort", "gemini-3-pro") == "CUSTOM_EFFORT"
    assert _map_google_thinking_level("HIGH", "gemini-3-pro") == "HIGH"


async def test_per_card_pinned_system_prompts_toggle_and_db_reload(tmp_path: Path) -> None:
    """验证角色卡级 use_pinned_system_prompts 开关：默认开启、关闭后跳过置顶前缀、从 DB 重载一致。"""
    db = Database(tmp_path / "card_pinned_toggle.db")
    await db.connect()
    try:
        await db.execute_write(
            "INSERT INTO providers (id, display_name, api_type, base_url, api_key_enc, extra_headers, compat_json, enabled, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ("p1", "P1", "openai-completions", "http://127.0.0.1:9999/v1", "plain:sk-test", "{}", "{}", 1, 1700000000),
        )
        await db.execute_write(
            "INSERT INTO models (id, provider_id, model_name, context_window, max_output_tokens, supports_vision, supports_reasoning, default_thinking_level, cache_retention, input_price_per_m, output_price_per_m) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ("p1/m1", "p1", "m1", 32768, 4096, 0, 0, "off", "none", 0.0, 0.0),
        )
        await db.execute_write(
            "INSERT INTO model_slots (scope_id, slot_name, model_id, temperature, thinking_level, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            ("__global__", "main", "p1/m1", 0.7, None, 1700000000),
        )
        await db.execute_write(
            "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
            ("agent_pinned_system_prompts", '{"main": "PINNED_HEADER"}', 1700000000),
        )
        role_json = '{"narrative":{"mode":"first_person","viewpoint_character_id":"a","player_reference":"second_person","allow_player_control":false,"allow_npc_inner_thoughts":false},"cast":[{"id":"a","name":"阿宁","role":"protagonist","aliases":[]}],"player":{"id":"player","name":"用户","identity":"访客"}}'
        for cid, flag in (("card_on", 1), ("card_off", 0)):
            await db.execute_write(
                "INSERT INTO cards (id, name, role_contract_json, trigger_config_json, heartbeat_config_json, use_pinned_system_prompts, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (cid, cid, role_json, "{}", "{}", flag, 1700000000, 1700000000),
            )

        fake_driver = _FakeDriver()
        registry = LLMRegistry(drivers={"openai-completions": fake_driver})
        await registry.reload_from_db(db)

        assert registry.is_card_pinned_prompts_enabled("card_on") is True
        assert registry.is_card_pinned_prompts_enabled("card_off") is False
        assert registry.is_card_pinned_prompts_enabled("unknown_card") is True

        ctx = LLMContext(system_prompt="CARD_BASE_PROMPT", messages=[UserMessage(content="hi")])
        await registry.complete_for_slot("card_on", "main", ctx)
        assert fake_driver.calls[-1]["context"].system_prompt == "PINNED_HEADER\n\nCARD_BASE_PROMPT"

        await registry.complete_for_slot("card_off", "main", ctx)
        assert fake_driver.calls[-1]["context"].system_prompt == "CARD_BASE_PROMPT"

        # 运行时动态切换开关立即生效
        registry.set_card_pinned_prompts_enabled("card_off", True)
        await registry.complete_for_slot("card_off", "main", ctx)
        assert fake_driver.calls[-1]["context"].system_prompt == "PINNED_HEADER\n\nCARD_BASE_PROMPT"

        # 显式 StreamOptions.apply_pinned_prompt 优先覆写卡级缓存默认值
        await registry.complete_for_slot(
            "card_on",
            "main",
            ctx,
            StreamOptions(apply_pinned_prompt=False),
        )
        assert fake_driver.calls[-1]["context"].system_prompt == "CARD_BASE_PROMPT"

        registry.set_card_pinned_prompts_enabled("card_off", False)
        await registry.complete_for_slot(
            "card_off",
            "main",
            ctx,
            StreamOptions(apply_pinned_prompt=True),
        )
        assert fake_driver.calls[-1]["context"].system_prompt == "PINNED_HEADER\n\nCARD_BASE_PROMPT"

        # 删卡清理缓存后恢复默认 True，防止同名重建残留旧 False
        registry.remove_card_pinned_prompts_flag("card_off")
        assert registry.is_card_pinned_prompts_enabled("card_off") is True
    finally:
        await db.close()


def test_parse_optional_bool_handles_yaml_string_values() -> None:
    """验证 parse_optional_bool 不会将字符串 'false'/'0' 误判为 True。"""
    from app.db.models import parse_optional_bool

    assert parse_optional_bool(False, default=True) is False
    assert parse_optional_bool(True, default=False) is True
    assert parse_optional_bool("false", default=True) is False
    assert parse_optional_bool("False", default=True) is False
    assert parse_optional_bool("0", default=True) is False
    assert parse_optional_bool("true", default=False) is True
    assert parse_optional_bool(None, default=True) is True
    assert parse_optional_bool("invalid", default=False) is False

