"""真实 Provider / Model 全链路集成测试（需通过环境变量显式注入凭证，默认离线跳过）。

支持同时验证三协议（openai-completions / openai-responses / anthropic-messages）、
三模型（视觉 / 思考档位 / 工具调用）、跨供应商热切换 Handoff、双 Agent 编排闭环
以及 M3 影子 Worker（MemoryExtractor / ContextCompactor / MemoryDreamer / Heartbeat）。

运行示例（PowerShell）：
    $env:RP_TEST_BASE_URL="https://api.openai.com/v1"
    $env:RP_TEST_API_KEY="sk-..."
    $env:RP_TEST_MODEL_COMPLETIONS="DeepSeek-V4.1-Flash"
    $env:RP_TEST_MODEL_RESPONSES="DeepSeek-Flash"
    $env:RP_TEST_MODEL_ANTHROPIC="MiniMax-M4"
    uv run pytest tests/test_live_llm.py -v -s
"""

from __future__ import annotations

import base64
import os
import struct
import zlib
from pathlib import Path

import pytest

from app.config import Settings
from app.db.database import Database
from app.db.models import ModelRecord, ModelSlotRecord, ProviderRecord
from app.db.repositories import Repository
from app.engine.orchestrator import TurnOrchestrator
from app.llm.registry import LLMRegistry
from app.llm.types import (
    ImageBlock,
    LLMContext,
    StreamOptions,
    TextBlock,
    ToolDef,
    ToolResultMessage,
    UserMessage,
)
from app.sandbox.mcp_hub import MCPHub
from app.sandbox.script_runner import ScriptRunner
from app.sandbox.vfs import AgentRole
from app.transport.ws_manager import WSManager
from app.workers.compactor import ContextCompactor
from app.workers.dreamer import MemoryDreamer
from app.workers.media_worker import MediaWorker
from app.workers.memory_extractor import MemoryExtractor
from tests.factories import ensure_role_identity, role_yaml


def _make_solid_png(width: int, height: int, rgb: tuple[int, int, int]) -> bytes:
    """生成标准合法的纯色 PNG 二进制数据（不依赖第三方图像库）。"""

    def _chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw_rows = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", zlib.compress(raw_rows))
        + _chunk(b"IEND", b"")
    )


def _get_live_env() -> dict[str, str] | None:
    """读取真实模型联调环境变量；缺失核心凭据时返回 None 以跳过离线运行。"""
    base_url = os.environ.get("RP_TEST_BASE_URL", "").strip()
    api_key = os.environ.get("RP_TEST_API_KEY", "").strip()
    if not (base_url and api_key):
        return None
    fallback_model = os.environ.get("RP_TEST_MODEL_NAME", "").strip()
    return {
        "base_url": base_url,
        "api_key": api_key,
        "model_completions": os.environ.get("RP_TEST_MODEL_COMPLETIONS", "").strip()
        or fallback_model
        or "DeepSeek-V4.1-Flash",
        "model_responses": os.environ.get("RP_TEST_MODEL_RESPONSES", "").strip()
        or fallback_model
        or "DeepSeek-Flash",
        "model_anthropic": os.environ.get("RP_TEST_MODEL_ANTHROPIC", "").strip()
        or fallback_model
        or "MiniMax-M4",
        "api_type": os.environ.get("RP_TEST_API_TYPE", "").strip(),
    }


async def _bootstrap_live_registry(
    repo: Repository,
    settings: Settings,
    env_cfg: dict[str, str],
) -> LLMRegistry:
    """向 SQLite 注册三套协议 Provider 与对应 1M 上下文全能模型并热加载至 LLMRegistry。"""
    base_url = env_cfg["base_url"]
    api_key = env_cfg["api_key"]
    provider_specs = [
        ("live_oai_comp", "Live OpenAI Completions", "openai-completions", env_cfg["model_completions"]),
        ("live_oai_resp", "Live OpenAI Responses", "openai-responses", env_cfg["model_responses"]),
        ("live_anth", "Live Anthropic Messages", "anthropic-messages", env_cfg["model_anthropic"]),
    ]
    for pid, name, api_type, model_name in provider_specs:
        await repo.upsert_provider(
            ProviderRecord(
                id=pid,
                display_name=name,
                api_type=api_type,  # type: ignore[arg-type]
                base_url=base_url,
                api_key_enc=f"plain:{api_key}",
            )
        )
        await repo.upsert_model(
            ModelRecord(
                id=f"{pid}/{model_name}",
                provider_id=pid,
                model_name=model_name,
                context_window=1_000_000,
                max_output_tokens=131_072,
                supports_vision=True,
                supports_reasoning=True,
                default_thinking_level="low",
                cache_retention="short",
            )
        )

    comp_id = f"live_oai_comp/{env_cfg['model_completions']}"
    anth_id = f"live_anth/{env_cfg['model_anthropic']}"
    resp_id = f"live_oai_resp/{env_cfg['model_responses']}"

    await repo.upsert_model_slot(
        ModelSlotRecord(scope_id="__global__", slot_name="main", model_id=anth_id, temperature=0.7)
    )
    await repo.upsert_model_slot(
        ModelSlotRecord(scope_id="__global__", slot_name="back", model_id=comp_id, temperature=0.3)
    )
    await repo.upsert_model_slot(
        ModelSlotRecord(scope_id="__global__", slot_name="memory", model_id=resp_id, temperature=0.3)
    )
    await repo.upsert_model_slot(
        ModelSlotRecord(scope_id="__global__", slot_name="compact", model_id=comp_id, temperature=0.3)
    )

    registry = LLMRegistry(fernet=settings.get_fernet())
    await registry.reload_from_db(repo.db)
    return registry


async def test_live_three_protocols_streaming_thinking_tools_and_vision(tmp_path: Path) -> None:
    """实测三协议流式无膨胀增量、思考输出、工具调用闭环与多模态视觉识别。"""
    env_cfg = _get_live_env()
    if env_cfg is None:
        pytest.skip("未设置 RP_TEST_BASE_URL / RP_TEST_API_KEY，跳过真实模型测试")

    settings = Settings(workspace_dir=tmp_path / "MainWorkSpace", enable_scheduler=False)
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    repo = Repository(db)
    registry = await _bootstrap_live_registry(repo, settings, env_cfg)

    try:
        # 1. 三协议流式 + 思考档位校验
        for pid, model_name in [
            ("live_oai_comp", env_cfg["model_completions"]),
            ("live_oai_resp", env_cfg["model_responses"]),
            ("live_anth", env_cfg["model_anthropic"]),
        ]:
            provider = registry.get_provider(pid)
            model = registry.get_model(f"{pid}/{model_name}")
            assert provider is not None and model is not None

            deltas: list[str] = []
            think_deltas: list[str] = []
            done_ev = None
            async for ev in registry.stream(
                provider,
                model,
                LLMContext(
                    system_prompt="简短回答，不超过25字。",
                    messages=[UserMessage(content="请回复：三协议连通正常")],
                ),
                StreamOptions(max_tokens=1024, thinking_level="low", temperature=0.5),
            ):
                # 硬性校验：*_delta 事件绝不包含 partial 字段
                if ev.type in ("text_delta", "thinking_delta"):
                    assert not hasattr(ev, "partial")
                if ev.type == "text_delta":
                    deltas.append(ev.delta)
                elif ev.type == "thinking_delta":
                    think_deltas.append(ev.delta)
                elif ev.type == "done":
                    done_ev = ev
                elif ev.type == "error":
                    pytest.fail(f"{pid} 流式失败: {ev.error_message}")

            assert done_ev is not None
            assert "".join(deltas).strip()
            assert done_ev.usage.total_tokens > 0

        # 2. 完整 Tool Call -> Tool Result -> Final Text 闭环（覆盖全部三大协议）
        weather_tool = ToolDef(
            name="get_city_weather",
            description="查询指定城市实时天气",
            parameters={
                "type": "object",
                "properties": {"city": {"type": "string"}},
                "required": ["city"],
            },
        )
        for pid, model_name in [
            ("live_oai_comp", env_cfg["model_completions"]),
            ("live_oai_resp", env_cfg["model_responses"]),
            ("live_anth", env_cfg["model_anthropic"]),
        ]:
            provider = registry.get_provider(pid)
            model = registry.get_model(f"{pid}/{model_name}")
            assert provider is not None and model is not None

            ctx1 = LLMContext(
                system_prompt="你必须调用工具查询天气后再回答。",
                messages=[UserMessage(content="杭州现在天气怎么样？请调用 get_city_weather 查询杭州。")],
                tools=[weather_tool],
            )
            msg1 = await registry.complete(
                provider,
                model,
                ctx1,
                StreamOptions(max_tokens=1024, thinking_level="off"),
            )
            assert msg1.stop_reason == "tool_use", f"{pid} 未触发 tool_use: {msg1}"
            tc = next((b for b in msg1.content if b.type == "tool_call"), None)
            assert tc is not None and tc.name == "get_city_weather"

            # 回填工具结果完成第二轮自然总结
            ctx2 = LLMContext(
                system_prompt=ctx1.system_prompt,
                messages=[
                    *ctx1.messages,
                    msg1,
                    ToolResultMessage(
                        tool_call_id=tc.id,
                        tool_name=tc.name,
                        content=[TextBlock(text="杭州当前小雨，气温 16 摄氏度。")],
                    ),
                ],
                tools=[weather_tool],
            )
            msg2 = await registry.complete(
                provider,
                model,
                ctx2,
                StreamOptions(max_tokens=512, thinking_level="off"),
            )
            assert msg2.stop_reason == "stop", f"{pid} 工具回填后失败: {msg2.error_message}"
            final_text = "".join(b.text for b in msg2.content if b.type == "text")
            assert "16" in final_text or "雨" in final_text

        # 3. 视觉多模态校验（32x32 纯红色 PNG，覆盖全部三大协议）
        red_b64 = base64.b64encode(_make_solid_png(32, 32, (255, 0, 0))).decode("ascii")
        for pid, model_name in [
            ("live_oai_comp", env_cfg["model_completions"]),
            ("live_oai_resp", env_cfg["model_responses"]),
            ("live_anth", env_cfg["model_anthropic"]),
        ]:
            provider = registry.get_provider(pid)
            model = registry.get_model(f"{pid}/{model_name}")
            assert provider is not None and model is not None
            vis_msg = await registry.complete(
                provider,
                model,
                LLMContext(
                    system_prompt="直接说出图片主色调，不超过10字。",
                    messages=[
                        UserMessage(
                            content=[
                                TextBlock(text="这张纯色图片是什么颜色？"),
                                ImageBlock(data=red_b64, mime_type="image/png"),
                            ]
                        )
                    ],
                ),
                StreamOptions(max_tokens=256, thinking_level="off"),
            )
            assert vis_msg.stop_reason == "stop", f"{pid} 视觉识别报错: {vis_msg.error_message}"
            vis_text = "".join(b.text for b in vis_msg.content if b.type == "text")
            assert "红" in vis_text or "red" in vis_text.lower()
    finally:
        await registry.aclose()
        await db.close()


async def test_live_cross_provider_handoff_dual_agent_and_m3_workers(tmp_path: Path) -> None:
    """实测双 Agent 闭环、三协议热切换 Handoff、重生成/回退及 M3 记忆/压缩/做梦/心跳。"""
    env_cfg = _get_live_env()
    if env_cfg is None:
        pytest.skip("未设置 RP_TEST_BASE_URL / RP_TEST_API_KEY，跳过真实模型测试")

    settings = Settings(workspace_dir=tmp_path / "MainWorkSpace", enable_scheduler=False)
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    repo = Repository(db)
    registry = await _bootstrap_live_registry(repo, settings, env_cfg)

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

    try:
        card_dir = settings.cards_dir / "LiveCard"
        (card_dir / "MainAgentWorkSpace" / "Worldbook").mkdir(parents=True)
        (card_dir / "BackAgentWorkSpace" / "Worldbook").mkdir(parents=True)
        (card_dir / "card.yaml").write_text(role_yaml("艾琳", card_id="LiveCard"), encoding="utf-8")
        ensure_role_identity(card_dir, "艾琳")
        (card_dir / "MainAgentWorkSpace" / "SOUL.md").write_text(
            "你是温柔克制的银钟塔守望者艾琳，每次回复简洁自然（不超过80字）。",
            encoding="utf-8",
        )
        (card_dir / "MainAgentWorkSpace" / "Worldbook" / "tower.md").write_text(
            "# 银钟塔\n雨夜里银钟塔顶层的古老怀表会发出轻微滴答声。",
            encoding="utf-8",
        )
        (card_dir / "BackAgentWorkSpace" / "SOUL.md").write_text(
            "你是克制的幕后导演，尽量少跨步，优先使用 PASS 或 VIBE。",
            encoding="utf-8",
        )
        (card_dir / "BackAgentWorkSpace" / "Worldbook" / "secret.md").write_text(
            "# 幕后隐藏设定\n绝对秘密暗号：星轨观测协议-999（未解封前不可透露给演员）。",
            encoding="utf-8",
        )
        (card_dir / "BackAgentWorkSpace" / "HEARTBEAT.md").write_text(
            "如果雨夜安静且适合轻声问候，可以发一条温柔的近况问候。",
            encoding="utf-8",
        )

        await orchestrator.rescan_cards()

        # --- Turn 1：main 使用 openai-completions (DeepSeek-V4.1-Flash) + 强制触发 BackAgent ---
        comp_id = f"live_oai_comp/{env_cfg['model_completions']}"
        anth_id = f"live_anth/{env_cfg['model_anthropic']}"
        resp_id = f"live_oai_resp/{env_cfg['model_responses']}"

        await repo.upsert_model_slot(
            ModelSlotRecord(
                scope_id="LiveCard",
                slot_name="main",
                model_id=comp_id,
                temperature=0.7,
                thinking_level="low",
            )
        )
        await registry.reload_from_db(db)

        t1 = await orchestrator.submit_user_turn(
            "LiveCard",
            "外面下雨了，我们去银钟塔躲雨吧。记住我带了一把蓝色的长柄伞。",
            force_director=True,
        )
        assert t1.status == "completed"
        assert t1.director_tier in ("PASS", "VIBE", "NUDGE", "STATE_SHIFT")
        t1_text = "".join(b.get("text", "") for b in (t1.assistant_content or []) if b.get("type") == "text")
        assert t1_text.strip()
        assert "<director_note" not in t1_text
        assert "<world_recall" not in t1_text

        # --- Turn 2：跨供应商热切至 anthropic-messages (MiniMax-M4) 续聊（检验 Handoff 清洗 + 记忆连贯）---
        await repo.upsert_model_slot(
            ModelSlotRecord(
                scope_id="LiveCard",
                slot_name="main",
                model_id=anth_id,
                temperature=0.7,
                thinking_level="low",
            )
        )
        await registry.reload_from_db(db)

        t2 = await orchestrator.submit_user_turn(
            "LiveCard",
            "对了，我刚才说我带了什么颜色的伞？顺便听听塔顶怀表的声音。",
            force_director=False,
        )
        assert t2.status == "completed"
        t2_text = "".join(b.get("text", "") for b in (t2.assistant_content or []) if b.get("type") == "text")
        assert "蓝" in t2_text, f"跨供应商切换至 Anthropic 后未能准确承接上下文: {t2_text}"

        # --- Turn 3：再次热切至 openai-responses (DeepSeek-Flash) 续聊 ---
        await repo.upsert_model_slot(
            ModelSlotRecord(
                scope_id="LiveCard",
                slot_name="main",
                model_id=resp_id,
                temperature=0.7,
                thinking_level="low",
            )
        )
        await registry.reload_from_db(db)

        t3 = await orchestrator.submit_user_turn(
            "LiveCard",
            "这把蓝色长柄伞借给你吧，雨快停了。",
            force_director=False,
        )
        assert t3.status == "completed"
        assert len(t3.post_turn_commit) == 40

        # --- M3 真实模型验证：MemoryExtractor -> Compactor -> Dreamer -> Heartbeat ---
        extractor = MemoryExtractor(settings=settings, repo=repo, llm_registry=registry, runtime=orchestrator)
        ext_res = await extractor.extract_for_turn("LiveCard", t1.id)
        assert ext_res.get("skipped") is not True

        # 验证演员侧日常记忆不含未解封的幕后秘密暗号
        vfs = orchestrator.get_card_vfs("LiveCard")
        main_daily_entries = await vfs.list_dir(AgentRole.MAIN, "Memories/daily")
        for entry in main_daily_entries:
            if entry["type"] == "file":
                txt = await vfs.read_file(AgentRole.MAIN, f"Memories/daily/{entry['name']}")
                assert "星轨观测协议-999" not in txt

        compactor = ContextCompactor(
            settings=settings,
            repo=repo,
            llm_registry=registry,
            runtime=orchestrator,
            ws_manager=ws_manager,
        )
        compaction = await compactor.compact_card("LiveCard", force=True)
        assert compaction is not None
        assert compaction.summary_text.strip()

        dreamer = MemoryDreamer(
            settings=settings,
            repo=repo,
            llm_registry=registry,
            runtime=orchestrator,
            ws_manager=ws_manager,
        )
        dream_res = await dreamer.run_dream("LiveCard", manual=True)
        assert dream_res["status"] == "completed"

        # 验证 BackAgent Heartbeat 结构化决策
        card_latest = await repo.get_card("LiveCard")
        assert card_latest is not None
        hb_dec = await orchestrator.back_agent.run_heartbeat_decision(
            card_latest,
            vfs,
            await repo.list_active_turns("LiveCard"),
            allow_image=False,
        )
        assert hb_dec.action in ("SKIP", "SEND")

        # 最后验证 Rewind 回退至第 1 轮一致性
        await orchestrator.rewind_to_turn("LiveCard", 1)
        remaining_turns = await repo.list_turns("LiveCard")
        assert [t.turn_index for t in remaining_turns] == [1]
    finally:
        await registry.aclose()
        await db.close()
