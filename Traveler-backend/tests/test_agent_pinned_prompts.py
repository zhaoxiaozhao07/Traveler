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


@pytest.mark.asyncio
async def test_per_card_pinned_prompt_explicit_propagation_across_workers_and_delete_cleanup(
    tmp_path: Path,
) -> None:
    """验证关闭单卡置顶开关后，即使未刷新 registry 缓存，各后台 Worker 仍显式跳过置顶，且删卡会清理缓存。"""
    from app.db.models import CardRecord, TurnRecord
    from app.engine.orchestrator import TurnOrchestrator
    from app.narrative import RoleSnapshot
    from app.sandbox.mcp_hub import MCPHub
    from app.sandbox.script_runner import ScriptRunner
    from app.state.schema import StateCurrent, StateField, StateSchema
    from app.state.state_agent import StateAgentExecutor
    from app.transport.ws_manager import WSManager
    from app.workers.compactor import ContextCompactor
    from app.workers.media_worker import MediaWorker
    from app.workers.memory_extractor import MemoryExtractor
    from tests.factories import make_role_contract

    cfg = Settings(workspace_dir=tmp_path, auth_token="", enable_scheduler=False)
    cfg.ensure_workspace_layout()
    db = Database(cfg.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        driver = _CaptureDriver()
        registry = LLMRegistry(drivers={"openai-completions": driver})
        provider = ProviderConfig(
            id="p1",
            display_name="P1",
            api_type="openai-completions",
            base_url="https://example.com/v1",
            api_key_enc="plain:sk-test",
        )
        model = ModelConfig(id="p1/m1", provider_id="p1", model_name="m1", context_window=32768)
        slots = [
            ModelSlotConfig(scope_id=GLOBAL_SCOPE_ID, slot_name=slot, model_id=model.id)
            for slot in ("main", "back", "state", "memory", "compact")
        ]
        registry.reload_from_records([provider], [model], slots)
        big_pinned = "PINNED_NOISE_" * 200
        registry.set_pinned_system_prompts(
            {
                "main": big_pinned,
                "state": "PINNED_STATE_HEADER",
                "memory": "PINNED_MEMORY_HEADER",
                "compact": "PINNED_COMPACT_HEADER",
            }
        )

        # 刻意不调用 registry.set_card_pinned_prompts_enabled("card_muted", False)，验证显式透传不依赖内存旁路缓存
        assert registry.is_card_pinned_prompts_enabled("card_muted") is True
        roles = make_role_contract("阿宁")
        card = await repo.upsert_card(
            CardRecord(
                id="card_muted",
                name="阿宁",
                role_contract=roles,
                use_pinned_system_prompts=False,
                frozen_system_prompt="SHORT_FROZEN_PROMPT",
            )
        )
        card_on = await repo.upsert_card(
            CardRecord(
                id="card_loud",
                name="阿宁开启",
                role_contract=roles,
                use_pinned_system_prompts=True,
                frozen_system_prompt="SHORT_FROZEN_PROMPT",
            )
        )

        ws_manager = WSManager()
        mcp_hub = MCPHub(cfg.mcp_config_path)
        script_runner = ScriptRunner()
        media_worker = MediaWorker(settings=cfg, repo=repo, mcp_hub=mcp_hub, ws_manager=ws_manager)
        orchestrator = TurnOrchestrator(
            settings=cfg,
            repo=repo,
            llm_registry=registry,
            mcp_hub=mcp_hub,
            media_worker=media_worker,
            ws_manager=ws_manager,
            script_runner=script_runner,
        )

        # 1. Compactor.should_compact 对关闭与开启的卡估算值应显著拉开差距
        compactor = ContextCompactor(
            settings=cfg,
            repo=repo,
            llm_registry=registry,
            runtime=orchestrator,
            ws_manager=ws_manager,
        )
        _, est_off, _ = await compactor.should_compact(card.id)
        _, est_on, _ = await compactor.should_compact(card_on.id)
        assert est_on - est_off >= 400

        # 2. StateAgent 显式 apply_pinned_prompt=False 跳过 PINNED_STATE_HEADER
        state_agent = StateAgentExecutor(llm_registry=registry)
        schema = StateSchema(
            fields=[
                StateField(
                    key="mood",
                    label="心绪",
                    type="text",
                    default="平静",
                    update_rule="记录当前心绪",
                )
            ]
        )
        await state_agent.settle_turn(
            card_id=card.id,
            schema=schema,
            current=StateCurrent(values={"mood": "平静"}),
            turn_index=1,
            user_text="你好",
            assistant_text="她点了点头。",
            apply_pinned_prompt=card.use_pinned_system_prompts,
        )
        assert "PINNED_STATE_HEADER" not in driver.captured_prompts[-1]

        # 3. MemoryExtractor 从 card.use_pinned_system_prompts 显式透传，跳过 PINNED_MEMORY_HEADER
        turn = await repo.create_turn(
            TurnRecord(
                card_id=card.id,
                turn_index=1,
                origin="user",
                user_content=[{"type": "text", "text": "早上好"}],
                assistant_content=[{"type": "text", "text": "早安。"}],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="completed",
                role_snapshot=RoleSnapshot(contract=roles, present_before=["用户", "阿宁"], present_after=["用户", "阿宁"], structured=True),
            )
        )
        extractor = MemoryExtractor(settings=cfg, repo=repo, llm_registry=registry, runtime=orchestrator)
        driver.captured_prompts.clear()
        await extractor.extract_for_turn(card.id, turn.id)
        assert len(driver.captured_prompts) == 2
        assert all("PINNED_MEMORY_HEADER" not in p for p in driver.captured_prompts)

        # 4. delete_card 必须清理 llm_registry 中该卡的开关缓存
        registry.set_card_pinned_prompts_enabled(card.id, False)
        assert registry.is_card_pinned_prompts_enabled(card.id) is False
        await orchestrator.delete_card(card.id)
        assert registry.is_card_pinned_prompts_enabled(card.id) is True
    finally:
        await registry.aclose()
        await db.close()
