"""各 Agent 永久置顶 System Prompt 注入、回退隔离与 REST API 持久化测试。"""

from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.db.database import Database
from app.db.repositories import Repository
from app.llm.providers.base import BaseDriver
from app.llm.registry import (
    AGENT_PINNED_SYSTEM_PROMPTS_SETTING_KEY,
    GLOBAL_SCOPE_ID,
    LLMRegistry,
    normalize_pinned_system_prompts,
    prepend_pinned_system_prompt,
)
from app.llm.types import (
    ALL_SLOT_NAMES,
    AssistantMessage,
    LLMContext,
    ModelConfig,
    ModelSlotConfig,
    ProviderConfig,
    StreamDoneEvent,
    StreamEvent,
    StreamOptions,
    StreamStartEvent,
    TextBlock,
    Usage,
    UserMessage,
)
from app.main import create_app


class _CaptureDriver(BaseDriver):
    """记录每次实际发往底层驱动的 system_prompt。"""

    api_type = "openai-completions"

    def __init__(self) -> None:
        self.captured_prompts: list[str] = []

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        self.captured_prompts.append(context.system_prompt)
        yield StreamStartEvent()
        msg = AssistantMessage(
            content=[TextBlock(text="ok")],
            provider_id=provider.id,
            api_type=provider.api_type,
            model_name=model.model_name,
            stop_reason="stop",
            usage=Usage(input=10, output=2, total_tokens=12),
        )
        yield StreamDoneEvent(stop_reason="stop", message=msg, usage=msg.usage)


def _make_registry_with_capture() -> tuple[LLMRegistry, _CaptureDriver, ProviderConfig, ModelConfig]:
    driver = _CaptureDriver()
    registry = LLMRegistry(drivers={"openai-completions": driver})
    provider = ProviderConfig(
        id="p1",
        display_name="P1",
        api_type="openai-completions",
        base_url="https://example.com/v1",
        api_key_enc="plain:sk-test",
    )
    model = ModelConfig(
        id="p1/gpt-test",
        provider_id="p1",
        model_name="gpt-test",
    )
    slots = [
        ModelSlotConfig(scope_id=GLOBAL_SCOPE_ID, slot_name="main", model_id=model.id),
        ModelSlotConfig(scope_id=GLOBAL_SCOPE_ID, slot_name="back", model_id=model.id),
    ]
    registry.reload_from_records([provider], [model], slots)
    return registry, driver, provider, model


def test_prepend_pinned_system_prompt_rules() -> None:
    """验证置顶拼接规则：空值跳过、CRLF 规范化、尾部去空行并以双换行分隔。"""
    assert prepend_pinned_system_prompt("", "BASE") == "BASE"
    assert prepend_pinned_system_prompt("   \n\t ", "BASE") == "BASE"
    assert prepend_pinned_system_prompt("TOP\r\nLINE\r\n\r\n", "BASE") == "TOP\nLINE\n\nBASE"
    assert prepend_pinned_system_prompt("TOP ONLY\n", "") == "TOP ONLY"

    normalized = normalize_pinned_system_prompts({"main": "  hi  ", "back": "   "})
    assert set(normalized.keys()) == set(ALL_SLOT_NAMES)
    assert normalized["main"] == "  hi  "
    assert normalized["back"] == ""


@pytest.mark.asyncio
async def test_registry_prepends_pinned_prompt_and_respects_prompt_agent_on_fallback() -> None:
    """验证普通调用、槽位回退（不串台）、Architect 直调与无 Agent 探针的隔离行为。"""
    registry, driver, provider, model = _make_registry_with_capture()
    registry.set_pinned_system_prompts(
        {
            "main": "[TOP-MAIN]",
            "back": "[TOP-BACK]",
            "state": "[TOP-STATE]",
            "heartbeat": "[TOP-HEARTBEAT]",
            "architect": "[TOP-ARCHITECT]",
        }
    )

    # 1. main 槽位自动使用 main 置顶（仅拼接一次）
    await registry.complete_for_slot(
        "card-1",
        "main",
        LLMContext(system_prompt="MAIN_BASE", messages=[UserMessage(content="hi")]),
    )
    assert driver.captured_prompts[-1] == "[TOP-MAIN]\n\nMAIN_BASE"

    # 2. state 回退到 main 槽位，但显式指定 prompt_agent="state"，绝不能串成 main 的置顶
    await registry.complete_for_slot(
        "card-1",
        "main",
        LLMContext(system_prompt="STATE_BASE", messages=[UserMessage(content="hi")]),
        StreamOptions(prompt_agent="state"),
    )
    assert driver.captured_prompts[-1] == "[TOP-STATE]\n\nSTATE_BASE"

    # 3. heartbeat 回退到 back 槽位，但显式指定 prompt_agent="heartbeat"
    await registry.complete_for_slot(
        "card-1",
        "back",
        LLMContext(system_prompt="HB_BASE", messages=[UserMessage(content="hi")]),
        StreamOptions(prompt_agent="heartbeat"),
    )
    assert driver.captured_prompts[-1] == "[TOP-HEARTBEAT]\n\nHB_BASE"

    # 4. architect 直接调用 stream() 并标记 prompt_agent="architect"
    await registry.complete(
        provider,
        model,
        LLMContext(system_prompt="ARCH_BASE", messages=[UserMessage(content="hi")]),
        StreamOptions(prompt_agent="architect"),
    )
    assert driver.captured_prompts[-1] == "[TOP-ARCHITECT]\n\nARCH_BASE"

    # 5. 无 prompt_agent 的内部探针直接调用 stream() 不受影响
    await registry.complete(
        provider,
        model,
        LLMContext(system_prompt="PROBE_BASE", messages=[UserMessage(content="hi")]),
        StreamOptions(),
    )
    assert driver.captured_prompts[-1] == "PROBE_BASE"


@pytest.mark.asyncio
async def test_registry_reload_from_db_restores_pinned_prompts(tmp_path: Path) -> None:
    """验证 reload_from_db 启动时自动从 app_settings 恢复置顶提示词。"""
    db = Database(tmp_path / "test.db")
    await db.connect()
    try:
        repo = Repository(db)
        await repo.set_app_setting(
            AGENT_PINNED_SYSTEM_PROMPTS_SETTING_KEY,
            {"main": "PIN_MAIN_DB", "architect": "PIN_ARCH_DB"},
        )
        registry = LLMRegistry()
        await registry.reload_from_db(db)
        assert registry.get_pinned_system_prompt("main") == "PIN_MAIN_DB"
        assert registry.get_pinned_system_prompt("architect") == "PIN_ARCH_DB"
        assert registry.get_pinned_system_prompt("back") == ""
    finally:
        await db.close()


def test_agent_pinned_prompts_rest_api_crud_and_apply_all(tmp_path: Path) -> None:
    """验证 GET/PATCH /api/v1/settings/agent-prompts 支持单独配置、应用全部与即时热同步。"""
    cfg = Settings(
        workspace_dir=tmp_path,
        auth_token="",
        enable_scheduler=False,
    )
    app = create_app(cfg)
    with TestClient(app) as client:
        # 初始全空
        resp = client.get("/api/v1/settings/agent-prompts")
        assert resp.status_code == 200
        prompts = resp.json()["prompts"]
        assert set(prompts.keys()) == set(ALL_SLOT_NAMES)
        assert all(v == "" for v in prompts.values())

        # 单独更新 main 和 state
        resp = client.patch(
            "/api/v1/settings/agent-prompts",
            json={"prompts": {"main": "顶层演员规则", "state": "顶层状态规则"}},
        )
        assert resp.status_code == 200
        data = resp.json()["prompts"]
        assert data["main"] == "顶层演员规则"
        assert data["state"] == "顶层状态规则"
        assert data["back"] == ""
        assert app.state.runtime.llm_registry.get_pinned_system_prompt("main") == "顶层演员规则"
        assert app.state.runtime.llm_registry.get_pinned_system_prompt("state") == "顶层状态规则"

        # 一键应用到全部 Agent
        resp = client.patch(
            "/api/v1/settings/agent-prompts",
            json={"apply_to_all": "全局最高优先级法则"},
        )
        assert resp.status_code == 200
        data = resp.json()["prompts"]
        for slot in ALL_SLOT_NAMES:
            assert data[slot] == "全局最高优先级法则"
            assert app.state.runtime.llm_registry.get_pinned_system_prompt(slot) == "全局最高优先级法则"

        # 单独清空 architect，其余保持不变
        resp = client.patch(
            "/api/v1/settings/agent-prompts",
            json={"prompts": {"architect": ""}},
        )
        assert resp.status_code == 200
        data = resp.json()["prompts"]
        assert data["architect"] == ""
        assert data["main"] == "全局最高优先级法则"
