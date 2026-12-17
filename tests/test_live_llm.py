"""真实 Provider / Model 端到端集成测试（需通过环境变量显式注入凭证，默认离线跳过）。

运行示例（PowerShell）：
    $env:RP_TEST_API_TYPE="openai-completions"
    $env:RP_TEST_BASE_URL="https://api.openai.com/v1"
    $env:RP_TEST_API_KEY="sk-..."
    $env:RP_TEST_MODEL_NAME="gpt-4o-mini"
    uv run pytest tests/test_live_llm.py -v -s
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from app.config import Settings
from app.db.database import Database
from app.db.models import ModelRecord, ModelSlotRecord, ProviderRecord
from app.db.repositories import Repository
from app.engine.orchestrator import TurnOrchestrator
from app.llm.registry import LLMRegistry
from app.llm.types import LLMContext, StreamOptions, UserMessage
from app.sandbox.mcp_hub import MCPHub
from app.sandbox.script_runner import ScriptRunner
from app.transport.ws_manager import WSManager
from app.workers.media_worker import MediaWorker


def _get_live_config() -> tuple[str, str, str, str] | None:
    api_type = os.environ.get("RP_TEST_API_TYPE", "").strip()
    base_url = os.environ.get("RP_TEST_BASE_URL", "").strip()
    api_key = os.environ.get("RP_TEST_API_KEY", "").strip()
    model_name = os.environ.get("RP_TEST_MODEL_NAME", "").strip()
    if not (api_type and base_url and api_key and model_name):
        return None
    return api_type, base_url, api_key, model_name


async def test_live_provider_stream_and_dual_agent_turn(tmp_path: Path) -> None:
    """使用用户提供的真实 Provider/Model 验证流式协议、BackAgent 四档结构化输出与 MainAgent 角色扮演闭环。"""
    live = _get_live_config()
    if live is None:
        pytest.skip("未设置 RP_TEST_API_TYPE/RP_TEST_BASE_URL/RP_TEST_API_KEY/RP_TEST_MODEL_NAME，跳过真实模型测试")

    api_type, base_url, api_key, model_name = live
    settings = Settings(workspace_dir=tmp_path / "MainWorkSpace", enable_scheduler=False)
    settings.ensure_workspace_layout()

    db = Database(settings.db_path)
    await db.connect()
    repo = Repository(db)

    await repo.upsert_provider(
        ProviderRecord(
            id="live",
            display_name="Live Test Provider",
            api_type=api_type,  # type: ignore[arg-type]
            base_url=base_url,
            api_key_enc=f"plain:{api_key}",
        )
    )
    model_id = f"live/{model_name}"
    await repo.upsert_model(
        ModelRecord(
            id=model_id,
            provider_id="live",
            model_name=model_name,
            context_window=128000,
            max_output_tokens=1024,
        )
    )
    for slot_name in ("main", "back", "memory", "compact"):
        await repo.upsert_model_slot(
            ModelSlotRecord(
                scope_id="__global__",
                slot_name=slot_name,  # type: ignore[arg-type]
                model_id=model_id,
                temperature=0.7 if slot_name == "main" else 0.3,
            )
        )

    registry = LLMRegistry(fernet=settings.get_fernet())
    await registry.reload_from_db(db)

    try:
        # 1. 验证基础流式响应与增量 delta
        deltas: list[str] = []
        done_msg = None
        async for ev in registry.stream_for_slot(
            None,
            "main",
            LLMContext(
                system_prompt="请用简短的一句话回答。",
                messages=[UserMessage(content="回复：连接测试成功")],
            ),
            StreamOptions(max_tokens=128),
        ):
            if ev.type == "text_delta":
                deltas.append(ev.delta)
            elif ev.type == "done":
                done_msg = ev.message
            elif ev.type == "error":
                pytest.fail(f"真实模型流式请求报错: {ev.error_message}")

        assert done_msg is not None
        assert "".join(deltas).strip()

        # 2. 验证完整双 Agent 闭环（BackAgent 4档 JSON + FTS5 召回 + MainAgent 沉浸回复 + 三点 Git 快照）
        card_dir = settings.cards_dir / "LiveCard"
        (card_dir / "MainAgentWorkSpace" / "Worldbook").mkdir(parents=True)
        (card_dir / "BackAgentWorkSpace").mkdir(parents=True)
        (card_dir / "card.yaml").write_text("id: LiveCard\nname: 艾琳\n", encoding="utf-8")
        (card_dir / "MainAgentWorkSpace" / "SOUL.md").write_text(
            "你是温柔的银钟塔守望者艾琳，回复简短自然（50字以内）。",
            encoding="utf-8",
        )
        (card_dir / "MainAgentWorkSpace" / "Worldbook" / "tower.md").write_text(
            "# 银钟塔\n雨夜里塔顶的旧怀表会发出轻微滴答声。",
            encoding="utf-8",
        )
        (card_dir / "BackAgentWorkSpace" / "SOUL.md").write_text(
            "你是克制的幕后导演，优先选 PASS 或 VIBE。",
            encoding="utf-8",
        )

        ws_manager = WSManager()
        mcp_hub = MCPHub(settings.mcp_config_path)
        media_worker = MediaWorker(settings=settings, repo=repo, mcp_hub=mcp_hub, ws_manager=ws_manager)
        orchestrator = TurnOrchestrator(
            settings=settings,
            repo=repo,
            llm_registry=registry,
            mcp_hub=mcp_hub,
            media_worker=media_worker,
            ws_manager=ws_manager,
            script_runner=ScriptRunner(),
        )
        await orchestrator.rescan_cards()

        turn = await orchestrator.submit_user_turn(
            "LiveCard",
            "外面下雨了，我们去银钟塔躲躲雨吧。",
            force_director=True,
        )
        assert turn.status == "completed"
        assert turn.director_tier in ("PASS", "VIBE", "NUDGE", "STATE_SHIFT")
        assert turn.assistant_content
        assert len(turn.pre_turn_commit) == 40
        assert len(turn.post_turn_commit) == 40
    finally:
        await registry.aclose()
        await db.close()
