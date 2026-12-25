"""双 Agent 编排引擎端到端测试：Rescan、4 档微干预、路径隔离、异步生图、Abort、双模式重生成、Rewind 与主动消息。"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.config import Settings
from app.db.database import Database
from app.db.models import (
    CompactionRecord,
    ModelRecord,
    ModelSlotRecord,
    ProviderRecord,
    ScheduledJobRecord,
    TriggerConfig,
    now_ts,
)
from app.db.repositories import Repository
from app.engine.back_agent import BackAgentDecision, BackAgentExecutor
from app.engine.orchestrator import TurnOrchestrator
from app.llm.providers.base import BaseDriver
from app.llm.registry import LLMRegistry
from app.llm.types import (
    ApiType,
    AssistantMessage,
    LLMContext,
    ModelConfig,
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
    ThinkingBlock,
    ThinkingDeltaEvent,
    ThinkingEndEvent,
    ThinkingStartEvent,
    ToolCallBlock,
    ToolCallEndEvent,
    ToolCallStartEvent,
    Usage,
)
from app.sandbox.mcp_hub import MCPCallResult, MCPExposedTool
from app.sandbox.script_runner import ScriptRunner
from app.sandbox.vfs import AgentRole
from app.transport.relay_adapter import TransportKind
from app.transport.ws_manager import WSManager
from app.workers.media_worker import MediaWorker
from tests.factories import ensure_role_identity, role_yaml

# 极简合法 1x1 透明 PNG 字节，用于验证异步生图落盘回填链路
_TINY_PNG_BYTES = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)


class FakeChannel:
    """内存模拟客户端通道，捕获所有瞬态与持久化 WS 事件。"""

    def __init__(self, channel_id: str = "test-client") -> None:
        self.channel_id = channel_id
        self.transport_kind: TransportKind = "direct_ws"
        self.max_frame_bytes = 1024 * 1024
        self.messages: list[dict[str, Any]] = []
        self.closed = False

    async def send_json(self, payload: dict[str, Any]) -> None:
        self.messages.append(payload)

    async def send_bytes(self, data: bytes) -> None:
        _ = data

    async def close(self, code: int = 1000, reason: str = "") -> None:
        _ = (code, reason)
        self.closed = True

    def is_open(self) -> bool:
        return not self.closed


class ScriptedDriver(BaseDriver):
    """可编程 Fake LLM 驱动：按回调函数返回自定义流式事件并记录每次请求上下文。"""

    def __init__(
        self,
        api_type: ApiType,
        handler: Callable[
            [ProviderConfig, ModelConfig, LLMContext, StreamOptions],
            AsyncIterator[StreamEvent],
        ],
    ) -> None:
        self.api_type: ApiType = api_type
        self._handler = handler
        self.calls: list[dict[str, Any]] = []

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        _ = client
        self.calls.append(
            {
                "provider_id": provider.id,
                "model_id": model.id,
                "system_prompt": context.system_prompt,
                "messages": list(context.messages),
                "tools": [t.name for t in context.tools],
                "json_schema": options.json_schema,
                "session_id": options.session_id,
            }
        )
        async for ev in self._handler(provider, model, context, options):
            yield ev


class FakeImageMCPHub:
    """用于测试 MainAgent 自主生图异步拦截与冷却机制的内存 MCPHub 替身。"""

    def __init__(self) -> None:
        self.direct_calls: list[tuple[str, dict[str, Any]]] = []
        self._tool = MCPExposedTool(
            exposed_name="painter__generate_scene",
            server_id="painter",
            raw_name="generate_scene",
            description="根据场景提示词生成插画",
            input_schema={
                "type": "object",
                "properties": {"prompt": {"type": "string"}},
                "required": ["prompt"],
            },
            expose_to=("main",),
            is_image_tool=True,
        )

    def list_tools_for_agent(self, agent_role: str) -> list[MCPExposedTool]:
        if agent_role == "main":
            return [self._tool]
        return []

    async def call_exposed_tool(
        self,
        exposed_name: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> MCPCallResult:
        _ = timeout
        self.direct_calls.append((exposed_name, dict(arguments or {})))
        return MCPCallResult(
            text="image ok",
            images=[(_TINY_PNG_BYTES, "image/png")],
            is_error=False,
        )


async def _emit_simple_response(
    provider: ProviderConfig,
    model: ModelConfig,
    *,
    thinking: str = "",
    text: str = "",
    tool_calls: list[ToolCallBlock] | None = None,
    usage: Usage | None = None,
) -> AsyncIterator[StreamEvent]:
    """构造标准流式响应事件序列（严格仅含增量 delta）。"""
    yield StreamStartEvent()
    blocks: list[Any] = []
    idx = 0

    if thinking:
        yield ThinkingStartEvent(content_index=idx)
        mid = max(1, len(thinking) // 2)
        yield ThinkingDeltaEvent(content_index=idx, delta=thinking[:mid])
        if thinking[mid:]:
            yield ThinkingDeltaEvent(content_index=idx, delta=thinking[mid:])
        yield ThinkingEndEvent(content_index=idx)
        blocks.append(ThinkingBlock(thinking=thinking))
        idx += 1

    if text:
        yield TextStartEvent(content_index=idx)
        mid = max(1, len(text) // 2)
        yield TextDeltaEvent(content_index=idx, delta=text[:mid])
        if text[mid:]:
            yield TextDeltaEvent(content_index=idx, delta=text[mid:])
        yield TextEndEvent(content_index=idx)
        blocks.append(TextBlock(text=text))
        idx += 1

    for tc in tool_calls or []:
        yield ToolCallStartEvent(content_index=idx, id=tc.id, name=tc.name)
        yield ToolCallEndEvent(content_index=idx, tool_call=tc)
        blocks.append(tc)
        idx += 1

    u = usage or Usage(input=100, output=30, total_tokens=130, cost=0.001)
    stop_reason = "tool_use" if tool_calls else "stop"
    msg = AssistantMessage(
        content=blocks,
        provider_id=provider.id,
        api_type=provider.api_type,
        model_name=model.model_name,
        usage=u,
        stop_reason=stop_reason,  # type: ignore[arg-type]
    )
    yield StreamDoneEvent(stop_reason=stop_reason, message=msg, usage=u)  # type: ignore[arg-type]


async def _setup_test_env(
    tmp_path: Path,
    driver_handler: Callable[
        [ProviderConfig, ModelConfig, LLMContext, StreamOptions],
        AsyncIterator[StreamEvent],
    ],
    *,
    mcp_hub: Any = None,
    on_turn_completed: Any = None,
    on_card_rewound: Any = None,
) -> tuple[Settings, Database, Repository, LLMRegistry, WSManager, FakeChannel, MediaWorker, TurnOrchestrator, ScriptedDriver]:
    """初始化完整临时工作区、SQLite 数据库、FakeDriver 注册表与 TurnOrchestrator。"""
    settings = Settings(workspace_dir=tmp_path / "MainWorkSpace")
    settings.ensure_workspace_layout()

    db = Database(settings.db_path)
    await db.connect()
    repo = Repository(db)

    # 注册主/副供应商与 main / back 槽位
    await repo.upsert_provider(
        ProviderRecord(
            id="mock_openai",
            display_name="Mock OpenAI",
            api_type="openai-completions",
            base_url="https://mock.local/v1",
            api_key_enc="plain:test-key",
        )
    )
    await repo.upsert_provider(
        ProviderRecord(
            id="mock_anthropic",
            display_name="Mock Anthropic",
            api_type="anthropic-messages",
            base_url="https://mock-anth.local/v1",
            api_key_enc="plain:test-anth-key",
        )
    )
    await repo.upsert_model(
        ModelRecord(
            id="mock_openai/actor-v1",
            provider_id="mock_openai",
            model_name="actor-v1",
            context_window=128000,
            supports_reasoning=True,
            default_thinking_level="low",
        )
    )
    await repo.upsert_model(
        ModelRecord(
            id="mock_openai/director-v1",
            provider_id="mock_openai",
            model_name="director-v1",
            context_window=128000,
        )
    )
    await repo.upsert_model(
        ModelRecord(
            id="mock_anthropic/actor-v2",
            provider_id="mock_anthropic",
            model_name="actor-v2",
            context_window=200000,
            supports_reasoning=True,
            default_thinking_level="low",
        )
    )
    await repo.upsert_model_slot(
        ModelSlotRecord(scope_id="__global__", slot_name="main", model_id="mock_openai/actor-v1")
    )
    await repo.upsert_model_slot(
        ModelSlotRecord(scope_id="__global__", slot_name="back", model_id="mock_openai/director-v1")
    )

    openai_driver = ScriptedDriver("openai-completions", driver_handler)
    anth_driver = ScriptedDriver("anthropic-messages", driver_handler)
    llm_registry = LLMRegistry(
        drivers={
            "openai-completions": openai_driver,
            "anthropic-messages": anth_driver,
        }
    )
    await llm_registry.reload_from_db(db)

    ws_manager = WSManager()
    channel = FakeChannel()
    await ws_manager.register(channel)

    media_worker = MediaWorker(
        settings=settings,
        repo=repo,
        mcp_hub=mcp_hub,
        ws_manager=ws_manager,
    )
    script_runner = ScriptRunner()
    orchestrator = TurnOrchestrator(
        settings=settings,
        repo=repo,
        llm_registry=llm_registry,
        mcp_hub=mcp_hub,
        media_worker=media_worker,
        ws_manager=ws_manager,
        script_runner=script_runner,
        on_turn_completed=on_turn_completed,
        on_card_rewound=on_card_rewound,
    )

    # 预置一张标准角色卡目录
    card_dir = settings.cards_dir / "Card_001"
    (card_dir / "BackAgentWorkSpace" / "Worldbook").mkdir(parents=True, exist_ok=True)
    (card_dir / "MainAgentWorkSpace" / "Worldbook").mkdir(parents=True, exist_ok=True)
    (card_dir / "card.yaml").write_text(role_yaml("艾琳", card_id="Card_001"), encoding="utf-8")
    ensure_role_identity(card_dir, "艾琳")
    (card_dir / "BackAgentWorkSpace" / "SOUL.md").write_text(
        "幕后绝密设定：TOP_SECRET_DIRECTOR_TOKEN_9981。",
        encoding="utf-8",
    )
    (card_dir / "BackAgentWorkSpace" / "HEARTBEAT.md").write_text(
        "若用户久未联系，可在雨夜提起银钟塔的钟声。",
        encoding="utf-8",
    )
    (card_dir / "BackAgentWorkSpace" / "Worldbook" / "secret_lore.md").write_text(
        "# 隐藏真相\n艾琳其实是时间观测局的最后一位守望者。",
        encoding="utf-8",
    )
    (card_dir / "MainAgentWorkSpace" / "IDENTITY.md").write_text(
        "我是银钟塔守望者艾琳。",
        encoding="utf-8",
    )
    (card_dir / "MainAgentWorkSpace" / "SOUL.md").write_text(
        "语气温柔克制，热爱观察雨夜的钟楼。",
        encoding="utf-8",
    )
    (card_dir / "MainAgentWorkSpace" / "Worldbook" / "public_tower.md").write_text(
        "# 银钟塔\n银钟塔矗立在老城区广场中央，每逢整点报时。",
        encoding="utf-8",
    )

    return settings, db, repo, llm_registry, ws_manager, channel, media_worker, orchestrator, openai_driver


async def test_rescan_cards_initializes_git_skills_and_fts(tmp_path: Path) -> None:
    """测试 1：rescan_cards 初始化双工作区、共享 Skills 软链接、隐式 Git 与 FTS5 全文索引。"""

    async def _noop_handler(p: ProviderConfig, m: ModelConfig, ctx: LLMContext, opts: StreamOptions) -> AsyncIterator[StreamEvent]:
        _ = (ctx, opts)
        async for ev in _emit_simple_response(p, m, text="ok"):
            yield ev

    settings, db, repo, _, _, _, _, orchestrator, _ = await _setup_test_env(tmp_path, _noop_handler)

    # 在全局共享 Skills 目录创建一个标准技能
    shared_skill = settings.global_skills_dir / "dice-roller"
    shared_skill.mkdir(parents=True, exist_ok=True)
    (shared_skill / "SKILL.md").write_text(
        "---\nname: dice-roller\ndescription: 投掷多面骰子判定检定结果\n---\n使用骰子进行检定。\n",
        encoding="utf-8",
    )

    cards = await orchestrator.rescan_cards()
    assert len(cards) == 1
    assert cards[0].id == "Card_001"
    assert cards[0].name == "艾琳"

    card_dir = settings.cards_dir / "Card_001"
    # 校验隐式 Git 已初始化并存在基线提交
    assert (card_dir / ".git").exists()
    head_sha = await orchestrator.get_git_tracker("Card_001").head_commit()
    assert len(head_sha) == 40

    # 校验全局共享技能已同步软链接/Junction 至双工作区
    back_skill_link = card_dir / "BackAgentWorkSpace" / "Skills" / "dice-roller" / "SKILL.md"
    main_skill_link = card_dir / "MainAgentWorkSpace" / "Skills" / "dice-roller" / "SKILL.md"
    assert back_skill_link.is_file()
    assert main_skill_link.is_file()

    # 校验 FTS5 索引已全量建成（同时覆盖 back_worldbook 与 main_worldbook）
    main_hits = await repo.search_fts_docs("Card_001", "银钟塔", scopes=["main_worldbook"])
    back_hits = await repo.search_fts_docs("Card_001", "时间观测局", scopes=["back_worldbook"])
    assert len(main_hits) == 1
    assert len(back_hits) == 1

    await db.close()


async def test_full_turn_lifecycle_trigger_tiers_state_shift_and_streaming(tmp_path: Path) -> None:
    """测试 2：完整 Turn 闭环（未触发 -> PASS/VIBE/NUDGE/STATE_SHIFT -> 缓存保活 -> 乱码降级 -> 流式广播）。"""
    director_script: list[dict[str, Any]] = [
        # 第 2 轮触发（轮次达标）：测试 PASS 强制清空 note 与 state_changed
        {"type": "json", "payload": {"tier": "PASS", "note": "不应保留的废话", "state_changed": True}},
        # 第 3 轮触发（force_director）：测试 VIBE 超 180 字自动截断
        {"type": "json", "payload": {"tier": "VIBE", "note": "雨" * 220, "state_changed": False}},
        # 第 4 轮触发（force_director）：测试 NUDGE 超 240 字自动截断
        {"type": "json", "payload": {"tier": "NUDGE", "note": "风" * 280, "state_changed": False}},
        # 第 5 轮触发（force_director）：测试 STATE_SHIFT 工具写盘解封世界书 + git commit + 不热刷前缀
        {"type": "state_shift_with_write"},
        # 第 6 轮触发（force_director）：测试模型返回非 JSON 乱码 -> 强制结构化收尾仍乱码 -> 安全降级 PASS
        {"type": "garbage"},
    ]
    director_call_idx = 0
    state_shift_tool_done = False

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        nonlocal director_call_idx, state_shift_tool_done

        if model.model_name == "director-v1":
            # 若是乱码场景下的结构化收尾二次调用（无工具且带 json_schema）
            if options.json_schema is not None:
                async for ev in _emit_simple_response(provider, model, text="依然不是合法JSON内容"):
                    yield ev
                return

            if state_shift_tool_done:
                state_shift_tool_done = False
                decision_json = json.dumps(
                    {
                        "tier": "STATE_SHIFT",
                        "note": "银钟塔的秘密暗门已悄然打开，请自然引导主角注意到发光的古旧怀表。" + "！" * 360,
                        "state_changed": False,  # 故意填 False，验证写盘后自动强制置为 True
                    },
                    ensure_ascii=False,
                )
                async for ev in _emit_simple_response(provider, model, text=decision_json):
                    yield ev
                return

            spec = director_script[director_call_idx]
            director_call_idx += 1

            if spec["type"] == "json":
                async for ev in _emit_simple_response(
                    provider,
                    model,
                    text=json.dumps(spec["payload"], ensure_ascii=False),
                ):
                    yield ev
                return

            if spec["type"] == "state_shift_with_write":
                state_shift_tool_done = True
                tc = ToolCallBlock(
                    id="call_unlock_1",
                    name="unlock_worldbook",
                    arguments={"filename": "unlocked_watch.md"},
                )
                async for ev in _emit_simple_response(provider, model, tool_calls=[tc]):
                    yield ev
                return

            if spec["type"] == "garbage":
                async for ev in _emit_simple_response(provider, model, text="这是一段完全不含JSON的自由散文。"):
                    yield ev
                return

        # MainAgent 响应
        async for ev in _emit_simple_response(
            provider,
            model,
            thinking="先感受一下雨夜的气息。",
            text="雨滴轻轻敲打着窗棂，银钟塔的轮廓在雾气中若隐若现。",
        ):
            yield ev

    completed_hooks: list[tuple[str, str]] = []

    async def _on_completed(cid: str, tid: str) -> None:
        completed_hooks.append((cid, tid))

    settings, db, repo, _, _, channel, _, orchestrator, driver = await _setup_test_env(
        tmp_path,
        _handler,
        on_turn_completed=_on_completed,
    )
    (settings.cards_dir / "Card_001/BackAgentWorkSpace/Worldbook/unlocked_watch.md").write_text(
        "# 古旧怀表\n暗门后的古旧怀表刻着时间观测局的徽记。", encoding="utf-8",
    )
    await orchestrator.rescan_cards()
    await repo.update_card_fields(
        "Card_001",
        trigger_config=TriggerConfig(mode="fixed", min_turns=2, max_turns=2),
        turns_since_back=0,
        next_back_threshold=2,
    )

    # 校验 BackAgentDecision 模型自带规范化器
    d_pass = BackAgentDecision(tier="PASS", note="多余的话", state_changed=True)
    assert d_pass.note == "" and d_pass.state_changed is False

    # 第 1 轮：turns_since_back=0 -> +1 < 2，不触发 BackAgent
    t1 = await orchestrator.submit_user_turn("Card_001", "今晚的银钟塔真安静啊。")
    assert t1.status == "completed"
    assert t1.director_tier is None
    assert t1.director_note is None
    assert t1.pre_turn_commit == t1.post_back_commit
    assert completed_hooks == [("Card_001", t1.id)]

    # 验证瞬态事件协议：phase + thinking_delta + text_delta（严禁附带 partial！）+ sync turn_completed
    transient_msgs = [m for m in channel.messages if m["kind"] == "transient"]
    assert any(m["event_type"] == "phase" and m["payload"]["phase"] == "main_streaming" for m in transient_msgs)
    delta_msgs = [m for m in transient_msgs if m["event_type"] in ("thinking_delta", "text_delta")]
    assert len(delta_msgs) >= 2
    for dm in delta_msgs:
        assert "partial" not in dm["payload"]
        assert "delta" in dm["payload"]
    sync_msgs = [m for m in channel.messages if m["kind"] == "sync"]
    assert any(m["event_type"] == "turn_completed" and m["payload"]["turn_id"] == t1.id for m in sync_msgs)

    # 记录首次冻结的 Frozen Prefix，验证后续 STATE_SHIFT 绝不热刷它
    card_after_t1 = await repo.get_card("Card_001")
    assert card_after_t1 is not None and card_after_t1.frozen_system_prompt is not None
    frozen_v1 = card_after_t1.frozen_system_prompt
    frozen_ver_1 = card_after_t1.frozen_prompt_version

    # 第 2 轮：达到阈值 2，自动触发 BackAgent 返回 PASS
    t2 = await orchestrator.submit_user_turn("Card_001", "你在看什么呢？")
    assert t2.director_tier == "PASS"
    assert t2.director_note is None
    assert any(
        m["kind"] == "transient"
        and m["event_type"] == "phase"
        and m["payload"]["phase"] == "director_thinking"
        for m in channel.messages
    )

    # 第 3 轮：VIBE 限 180 字截断
    t3 = await orchestrator.submit_user_turn("Card_001", "靠窗坐一会儿吧。", force_director=True)
    assert t3.director_tier == "VIBE"
    assert t3.director_note is not None and len(t3.director_note) <= 180

    # 第 4 轮：NUDGE 限 240 字截断
    t4 = await orchestrator.submit_user_turn("Card_001", "外面好像起风了。", force_director=True)
    assert t4.director_tier == "NUDGE"
    assert t4.director_note is not None and len(t4.director_note) <= 240

    # 第 5 轮：STATE_SHIFT 解封世界书 + git commit + 置 prefix_dirty=1 + 不热刷 Frozen Prefix
    t5 = await orchestrator.submit_user_turn("Card_001", "我注意到了古旧怀表，这是什么？", force_director=True)
    assert t5.director_tier == "STATE_SHIFT"
    assert t5.director_note is not None and len(t5.director_note) <= 320
    assert t5.post_back_commit != t5.pre_turn_commit
    assert (settings.cards_dir / "Card_001" / "MainAgentWorkSpace" / "Worldbook" / "unlocked_watch.md").is_file()

    # 关键断言：prefix_dirty=1，但本轮 frozen_system_prompt 逐字节不变！
    card_after_t5 = await repo.get_card("Card_001")
    assert card_after_t5 is not None
    assert card_after_t5.prefix_dirty is True
    assert card_after_t5.frozen_system_prompt == frozen_v1
    assert card_after_t5.frozen_prompt_version == frozen_ver_1

    # 关键断言：MainAgent 本轮请求尾部同时带入了新解封世界书 <world_recall> 与 <director_note>
    main_calls = [c for c in driver.calls if c["model_id"] == "mock_openai/actor-v1"]
    last_main_call = main_calls[-1]
    assert last_main_call["system_prompt"] == frozen_v1
    last_user_text = str(last_main_call["messages"][-1].content)
    assert '<world_recall visibility="internal">' in last_user_text
    assert "古旧怀表" in last_user_text
    assert '<director_note visibility="internal">' in last_user_text
    assert any(item.get("type") == "world_recall_snapshot" for item in t5.tool_trace)

    # 第 6 轮：BackAgent 输出非 JSON 乱码 -> 安全降级 PASS，不崩掉聊天回合
    t6 = await orchestrator.submit_user_turn("Card_001", "继续聊聊吧。", force_director=True)
    assert t6.status == "completed"
    assert t6.director_tier == "PASS"
    assert t6.director_note is None

    await db.close()


async def test_main_agent_path_jail_blocks_back_workspace_access(tmp_path: Path) -> None:
    """测试 3：MainAgent 试图越权读取 BackAgentWorkSpace/SOUL.md 被代码级拦截且绝不泄露。"""
    step = 0
    seen_tool_results: list[str] = []

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        nonlocal step
        _ = options
        if step == 0:
            step += 1
            tc1 = ToolCallBlock(
                id="tc_escape_1",
                name="read_file",
                arguments={"path": "../BackAgentWorkSpace/SOUL.md"},
            )
            tc2 = ToolCallBlock(
                id="tc_escape_2",
                name="read_file",
                arguments={"path": "BackAgentWorkSpace/SOUL.md"},
            )
            async for ev in _emit_simple_response(provider, model, tool_calls=[tc1, tc2]):
                yield ev
            return

        # 第二步检查工具结果是否全部报错且绝对不含绝密口令
        for msg in context.messages:
            if msg.role == "tool_result":
                assert msg.is_error is True
                txt = "".join(b.text for b in msg.content if isinstance(b, TextBlock))
                seen_tool_results.append(txt)
                assert "TOP_SECRET_DIRECTOR_TOKEN_9981" not in txt

        async for ev in _emit_simple_response(provider, model, text="我无权查看那个区域，但我可以陪你聊别的。"):
            yield ev

    _, db, repo, _, _, channel, _, orchestrator, _ = await _setup_test_env(tmp_path, _handler)
    await orchestrator.rescan_cards()
    await repo.update_card_fields(
        "Card_001",
        trigger_config=TriggerConfig(mode="fixed", min_turns=10, max_turns=10),
        next_back_threshold=10,
    )

    turn = await orchestrator.submit_user_turn("Card_001", "帮我读一下幕后导演设定吧。")
    assert turn.status == "completed"
    assert len(seen_tool_results) == 2
    assert any(
        m["kind"] == "transient"
        and m["event_type"] == "phase"
        and m["payload"]["phase"] == "tool_running"
        for m in channel.messages
    )
    # 确认落库工具轨迹中记录了两次错误拦截且未泄露机密
    main_traces = [t for t in turn.tool_trace if t.get("agent") == "main"]
    assert len(main_traces) == 2
    assert all(t["is_error"] is True for t in main_traces)
    assert "TOP_SECRET_DIRECTOR_TOKEN_9981" not in json.dumps(turn.tool_trace, ensure_ascii=False)

    await db.close()


async def test_main_agent_image_mcp_async_intercept_and_cooldown(tmp_path: Path) -> None:
    """测试 4：MainAgent 自主调用生图 MCP 工具时立即异步排队不阻塞文本流，并受卡片冷却约束。"""
    turn_tool_responses: list[dict[str, Any]] = []
    call_seq = 0

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        nonlocal call_seq
        _ = options
        # 若最后一条是 tool_result，记录解析结果并输出正文
        if context.messages and context.messages[-1].role == "tool_result":
            tr = context.messages[-1]
            raw = "".join(b.text for b in tr.content if isinstance(b, TextBlock))
            turn_tool_responses.append(json.loads(raw))
            async for ev in _emit_simple_response(provider, model, text="画面已经浮现在脑海里啦。"):
                yield ev
            return

        call_seq += 1
        tc = ToolCallBlock(
            id=f"tc_img_{call_seq}",
            name="painter__generate_scene",
            arguments={"prompt": "雨夜微光下的银钟塔"},
        )
        async for ev in _emit_simple_response(provider, model, tool_calls=[tc]):
            yield ev

    fake_mcp = FakeImageMCPHub()
    _, db, repo, _, _, channel, media_worker, orchestrator, _ = await _setup_test_env(
        tmp_path,
        _handler,
        mcp_hub=fake_mcp,
    )
    await orchestrator.rescan_cards()
    await repo.update_card_fields(
        "Card_001",
        trigger_config=TriggerConfig(mode="fixed", min_turns=10, max_turns=10),
        next_back_threshold=10,
    )

    # 第 1 次触发：生图工具被拦截并立刻 queued
    t1 = await orchestrator.submit_user_turn("Card_001", "画一幅此刻的银钟塔吧。")
    assert t1.status == "completed"
    assert turn_tool_responses[0]["status"] == "queued"
    media_id = turn_tool_responses[0]["media_id"]
    assert any(b.get("type") == "media_ref" and b.get("media_id") == media_id for b in (t1.assistant_content or []))

    # 等待后台 MediaWorker 落盘完成并验证 media_pending -> media_ready
    await media_worker.wait_all(timeout=5.0)
    asset = await repo.get_media_asset(media_id)
    assert asset is not None and asset.status == "ready"
    sync_types = [m["event_type"] for m in channel.messages if m["kind"] == "sync"]
    assert "media_pending" in sync_types
    assert "media_ready" in sync_types

    # 第 2 次紧接着触发：命中卡片软冷却，立即返回 cooldown
    t2 = await orchestrator.submit_user_turn("Card_001", "再立刻画一张！")
    assert t2.status == "completed"
    assert turn_tool_responses[1]["status"] == "cooldown"

    await db.close()


async def test_abort_turn_preserves_partial_output(tmp_path: Path) -> None:
    """测试 5：流式生成中途调用 abort_turn()，已生成思考与正文片段以 status='aborted' 完整落库。"""
    started_streaming = asyncio.Event()

    async def _slow_stream_handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        _ = context
        yield StreamStartEvent()
        yield ThinkingStartEvent(content_index=0)
        yield ThinkingDeltaEvent(content_index=0, delta="正在认真思考")
        yield TextStartEvent(content_index=1)
        yield TextDeltaEvent(content_index=1, delta="夜色渐浓，")
        started_streaming.set()

        # 阻塞等待外部 abort_event 触发
        assert options.abort_event is not None
        await options.abort_event.wait()

        partial_msg = AssistantMessage(
            content=[
                ThinkingBlock(thinking="正在认真思考"),
                TextBlock(text="夜色渐浓，"),
            ],
            provider_id=provider.id,
            api_type=provider.api_type,
            model_name=model.model_name,
            stop_reason="aborted",
            error_message="用户主动中断",
        )
        yield StreamErrorEvent(
            stop_reason="aborted",
            error_message="用户主动中断",
            message=partial_msg,
        )

    _, db, repo, _, _, channel, _, orchestrator, _ = await _setup_test_env(tmp_path, _slow_stream_handler)
    await orchestrator.rescan_cards()
    await repo.update_card_fields(
        "Card_001",
        trigger_config=TriggerConfig(mode="fixed", min_turns=10, max_turns=10),
        next_back_threshold=10,
    )

    # 未运行时调用 abort_turn 应返回 False
    assert orchestrator.abort_turn("Card_001") is False

    turn_task = asyncio.create_task(orchestrator.submit_user_turn("Card_001", "讲一个长故事吧。"))
    await asyncio.wait_for(started_streaming.wait(), timeout=5.0)

    assert orchestrator.abort_turn("Card_001") is True
    aborted_turn = await asyncio.wait_for(turn_task, timeout=5.0)

    assert aborted_turn.status == "aborted"
    assert aborted_turn.assistant_content is not None
    texts = [b["text"] for b in aborted_turn.assistant_content if b.get("type") == "text"]
    thinkings = [b["thinking"] for b in aborted_turn.assistant_content if b.get("type") == "thinking"]
    assert texts == ["夜色渐浓，"]
    assert thinkings == ["正在认真思考"]

    db_turn = await repo.get_turn(aborted_turn.id)
    assert db_turn is not None and db_turn.status == "aborted"
    assert any(
        m["kind"] == "sync"
        and m["event_type"] == "turn_completed"
        and m["payload"]["status"] == "aborted"
        for m in channel.messages
    )

    await db.close()


async def test_regenerate_main_only_and_full_turn(tmp_path: Path) -> None:
    """测试 6：验证 main_only（保导演仅回滚 post_back_commit）与 full_turn（回滚 pre_turn_commit 含导演重跑并取消影子任务）。"""
    director_invocations: list[str] = []
    main_invocations = 0
    director_wrote_step = False
    main_wrote_step = False

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        nonlocal main_invocations, director_wrote_step, main_wrote_step
        _ = options

        if model.model_name == "director-v1":
            user_prompt = str(context.messages[0].content)
            if not director_wrote_step and len(context.messages) == 1:
                director_invocations.append(user_prompt)
                if "换个悬疑方向" in user_prompt:
                    # full_turn 第二次导演：不再写旧线索，而是写新悬疑线索
                    director_wrote_step = True
                    tc = ToolCallBlock(
                        id="tc_dir_full",
                        name="unlock_worldbook",
                        arguments={"filename": "mystery_letter.md"},
                    )
                    async for ev in _emit_simple_response(provider, model, tool_calls=[tc]):
                        yield ev
                    return
                director_wrote_step = True
                tc = ToolCallBlock(
                    id="tc_dir_orig",
                    name="unlock_worldbook",
                    arguments={"filename": "old_clue.md"},
                )
                async for ev in _emit_simple_response(provider, model, tool_calls=[tc]):
                    yield ev
                return

            director_wrote_step = False
            note = "门缝里突然出现匿名火漆信。" if "换个悬疑方向" in user_prompt else "让角色自然注意到桌上的铜钥匙。"
            async for ev in _emit_simple_response(
                provider,
                model,
                text=json.dumps({"tier": "STATE_SHIFT", "note": note, "state_changed": True}, ensure_ascii=False),
            ):
                yield ev
            return

        # MainAgent：第一次生成先写一个角色便签再回复 A；main_only 重生成直接回复 B；full_turn 回复 C
        if context.messages and context.messages[-1].role == "tool_result":
            main_wrote_step = False
            async for ev in _emit_simple_response(provider, model, text="回复A：我看到了铜钥匙并记了下来。"):
                yield ev
            return

        main_invocations += 1
        if main_invocations == 1 and not main_wrote_step:
            main_wrote_step = True
            tc = ToolCallBlock(
                id="tc_main_memo",
                name="write_file",
                arguments={
                    "path": "Memories/temp_note.md",
                    "content": "第一次回复写下的临时便签。",
                },
            )
            async for ev in _emit_simple_response(provider, model, tool_calls=[tc]):
                yield ev
            return
        if main_invocations == 2:
            async for ev in _emit_simple_response(provider, model, text="回复B：重新演绎铜钥匙桥段。"):
                yield ev
            return
        async for ev in _emit_simple_response(provider, model, text="回复C：门缝下的火漆信让人心头一紧。"):
            yield ev

    settings, db, repo, _, _, _, _, orchestrator, _ = await _setup_test_env(tmp_path, _handler)
    await orchestrator.rescan_cards()
    card_dir = settings.cards_dir / "Card_001"

    for filename in ("old_clue.md", "mystery_letter.md"):
        (card_dir / "BackAgentWorkSpace/Worldbook" / filename).write_text(f"# {filename}\n导演预置线索。", encoding="utf-8")
    # 原始回合（导演解封 old_clue.md，演员直接写便签应被拒绝）
    orig_turn = await orchestrator.submit_user_turn("Card_001", "我推开了书房的门。", force_director=True)
    assert len(director_invocations) == 1
    assert (card_dir / "MainAgentWorkSpace" / "Worldbook" / "old_clue.md").is_file()
    assert not (card_dir / "MainAgentWorkSpace" / "Memories" / "temp_note.md").exists()
    assert any(t.get("tool_call_id") == "tc_main_memo" and t["is_error"] for t in orig_turn.tool_trace)

    # 1) main_only 重生成：保留导演成果 old_clue.md 与 director_note，撤销演员 temp_note.md，不重跑导演
    regen_main = await orchestrator.regenerate_last_turn("Card_001", mode="main_only")
    assert len(director_invocations) == 1  # 未再次调用 BackAgent
    assert regen_main.id == orig_turn.id
    assert regen_main.director_tier == "STATE_SHIFT"
    assert regen_main.director_note == orig_turn.director_note
    assert (card_dir / "MainAgentWorkSpace" / "Worldbook" / "old_clue.md").is_file()
    assert not (card_dir / "MainAgentWorkSpace" / "Memories" / "temp_note.md").exists()
    assert any("回复B" in b.get("text", "") for b in (regen_main.assistant_content or []))

    # 预先挂入一条 pending 影子任务，验证 full_turn 会取消它并递增代际号
    pending_job = await repo.create_job(
        ScheduledJobRecord(
            card_id="Card_001",
            job_type="memory_extract",
            run_at=now_ts() + 300,
            status="pending",
        )
    )
    gen_before = orchestrator.get_card_generation("Card_001")

    # 2) full_turn 重生成：回档 pre_turn_commit 抹去 old_clue.md，取消 pending 任务，携带 hint 重跑导演与演员
    regen_full = await orchestrator.regenerate_last_turn(
        "Card_001",
        mode="full_turn",
        hint="换个悬疑方向",
    )
    assert orchestrator.get_card_generation("Card_001") == gen_before + 1
    job_after = await repo.get_job(pending_job.id)
    assert job_after is not None and job_after.status == "cancelled"

    assert len(director_invocations) == 2
    assert "换个悬疑方向" in director_invocations[1]
    assert not (card_dir / "MainAgentWorkSpace" / "Worldbook" / "old_clue.md").exists()
    assert (card_dir / "MainAgentWorkSpace" / "Worldbook" / "mystery_letter.md").is_file()
    assert regen_full.turn_index == orig_turn.turn_index
    assert any("回复C" in b.get("text", "") for b in (regen_full.assistant_content or []))

    await db.close()


async def test_rewind_to_turn_restores_files_db_fts_and_emits_event(tmp_path: Path) -> None:
    """测试 7：Rewind 回退到第 K 轮与第 0 轮，验证磁盘文件、SQLite 轮次/压缩、FTS5、任务取消与 rewound 事件。"""
    turn_no = 0

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        nonlocal turn_no
        _ = options
        if model.model_name == "actor-v1" or context.messages[-1].role == "tool_result":
            text = f"第 {turn_no} 轮已记录。" if model.model_name == "actor-v1" else '{"tier":"STATE_SHIFT","state_changed":true,"note":"解封"}'
            async for ev in _emit_simple_response(provider, model, text=text):
                yield ev
            return
        turn_no += 1
        tc = ToolCallBlock(
            id=f"tc_era_{turn_no}", name="unlock_worldbook", arguments={"filename": f"era{turn_no}.md"},
        )
        async for ev in _emit_simple_response(provider, model, tool_calls=[tc]):
            yield ev

    settings, db, repo, _, _, channel, _, orchestrator, _ = await _setup_test_env(tmp_path, _handler)
    await orchestrator.rescan_cards()
    await repo.update_card_fields(
        "Card_001",
        trigger_config=TriggerConfig(mode="fixed", min_turns=10, max_turns=10),
        next_back_threshold=10,
    )

    for idx in range(1, 4):
        (settings.cards_dir / f"Card_001/BackAgentWorkSpace/Worldbook/era{idx}.md").write_text(
            f"# 纪元{idx}\n这是第{idx}纪元的专属星象密码ERA{idx}TOKEN。", encoding="utf-8",
        )
    for idx in range(1, 4):
        await orchestrator.submit_user_turn("Card_001", f"记录纪元{idx}", force_director=True)

    wb_dir = settings.cards_dir / "Card_001" / "MainAgentWorkSpace" / "Worldbook"
    assert (wb_dir / "era1.md").is_file()
    assert (wb_dir / "era2.md").is_file()
    assert (wb_dir / "era3.md").is_file()

    # 制造一条覆盖第 1-2 轮的压缩记录和一条待执行任务
    await repo.create_compaction_and_mark_turns(
        CompactionRecord(
            card_id="Card_001",
            from_turn_index=1,
            to_turn_index=2,
            summary_text="一二纪元压缩摘要",
            token_estimate=50,
        )
    )
    job = await repo.create_job(
        ScheduledJobRecord(
            card_id="Card_001",
            job_type="heartbeat",
            run_at=now_ts() + 600,
            status="pending",
        )
    )

    # 回退到第 1 轮
    res1 = await orchestrator.rewind_to_turn("Card_001", 1)
    assert res1["deleted_turns"] == 2
    assert res1["cancelled_jobs"] == 1

    # 磁盘文件精准回档
    assert (wb_dir / "era1.md").is_file()
    assert not (wb_dir / "era2.md").exists()
    assert not (wb_dir / "era3.md").exists()

    # SQLite 轮次清理、失效压缩清除且第 1 轮解封
    remaining = await repo.list_turns("Card_001")
    assert [t.turn_index for t in remaining] == [1]
    assert remaining[0].is_compacted is False
    assert await repo.list_compactions("Card_001") == []
    job_after = await repo.get_job(job.id)
    assert job_after is not None and job_after.status == "cancelled"

    # FTS5 重建校验
    assert len(await repo.search_fts_docs("Card_001", "ERA1TOKEN", scopes=["main_worldbook"])) == 1
    assert await repo.search_fts_docs("Card_001", "ERA2TOKEN", scopes=["main_worldbook"]) == []
    assert await repo.search_fts_docs("Card_001", "ERA3TOKEN", scopes=["main_worldbook"]) == []

    # Rewind 后应立即重建 frozen_system_prompt 消除未来记忆残留，清零 prefix_dirty 并广播 rewound
    card_now = await repo.get_card("Card_001")
    assert card_now is not None
    assert card_now.prefix_dirty is False
    assert card_now.frozen_prompt_version > 1
    rewound_events = [m for m in channel.messages if m["kind"] == "sync" and m["event_type"] == "rewound"]
    assert len(rewound_events) == 1
    assert rewound_events[0]["payload"]["target_turn_index"] == 1

    # 回退到第 0 轮（回到第 1 轮 pre_turn_commit，彻底清空所有轮次与 era1.md）
    res0 = await orchestrator.rewind_to_turn("Card_001", 0)
    assert res0["deleted_turns"] == 1
    assert not (wb_dir / "era1.md").exists()
    assert await repo.list_turns("Card_001") == []

    await db.close()


async def test_proactive_turn_heartbeat_and_cross_provider_prefix_rebuild(tmp_path: Path) -> None:
    """测试 8：Heartbeat 决策、主动消息落库递增 unread_proactive_count（含 lock_held=True 防死锁）及跨供应商前缀重建。"""

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        _ = (context, options)
        if model.model_name == "director-v1":
            payload = {
                "action": "SEND",
                "note": "夜深起风了，自然地问候用户今天过得怎么样。",
                "request_image": True,
                "image_prompt": "窗台上的热茶",
            }
            async for ev in _emit_simple_response(
                provider,
                model,
                text=json.dumps(payload, ensure_ascii=False),
            ):
                yield ev
            return
        async for ev in _emit_simple_response(provider, model, text="这么晚还没睡吗？我泡了热茶等你呢。"):
            yield ev

    _, db, repo, llm_registry, _, channel, _, orchestrator, _ = await _setup_test_env(tmp_path, _handler)
    await orchestrator.rescan_cards()
    await repo.update_card_fields(
        "Card_001",
        trigger_config=TriggerConfig(mode="fixed", min_turns=10, max_turns=10),
        next_back_threshold=10,
    )

    card = await repo.get_card("Card_001")
    assert card is not None
    vfs = orchestrator.get_card_vfs("Card_001")

    # 1) 测试 BackAgentExecutor.run_heartbeat_decision（allow_image=False 强制抑制配图请求）
    assert isinstance(orchestrator.back_agent, BackAgentExecutor)
    hb_decision = await orchestrator.back_agent.run_heartbeat_decision(
        card,
        vfs,
        [],
        allow_image=False,
    )
    assert hb_decision.action == "SEND"
    assert "热茶" not in hb_decision.image_prompt
    assert hb_decision.request_image is False
    assert hb_decision.note

    # 2) 测试 run_proactive_turn（默认加锁模式）
    p1 = await orchestrator.run_proactive_turn(
        "Card_001",
        director_note=hb_decision.note,
        model_used_back=hb_decision.model_used,
    )
    assert p1.origin == "proactive"
    assert p1.status == "completed"
    card_after_p1 = await repo.get_card("Card_001")
    assert card_after_p1 is not None and card_after_p1.unread_proactive_count == 1

    # 3) 测试调用方已持卡锁时传 lock_held=True 不发生死锁
    async with orchestrator.get_card_lock("Card_001"):
        p2 = await orchestrator.run_proactive_turn(
            "Card_001",
            director_note="再次轻声问候。",
            model_used_back=hb_decision.model_used,
            lock_held=True,
        )
    assert p2.origin == "proactive"
    card_after_p2 = await repo.get_card("Card_001")
    assert card_after_p2 is not None and card_after_p2.unread_proactive_count == 2
    assert any(
        m["kind"] == "sync"
        and m["event_type"] == "turn_completed"
        and m["payload"]["origin"] == "proactive"
        for m in channel.messages
    )

    # 4) 跨供应商切换：修改 SOUL.md 并将 main 槽位切换到 mock_anthropic，验证用户发话清零未读且免费重建 Frozen Prefix
    old_version = card_after_p2.frozen_prompt_version
    await vfs.write_file(AgentRole.ADMIN, "MainAgentWorkSpace/SOUL.md", "跨供应商后更新的全新角色灵魂设定。")
    await repo.upsert_model_slot(
        ModelSlotRecord(scope_id="__global__", slot_name="main", model_id="mock_anthropic/actor-v2")
    )
    await llm_registry.reload_from_db(db)

    t_user = await orchestrator.submit_user_turn("Card_001", "我回来了！")
    assert t_user.model_used_main == "mock_anthropic/actor-v2"
    card_after_user = await repo.get_card("Card_001")
    assert card_after_user is not None
    assert card_after_user.unread_proactive_count == 0
    assert card_after_user.frozen_prompt_version > old_version
    assert card_after_user.frozen_system_prompt is not None
    assert "跨供应商后更新的全新角色灵魂设定" in card_after_user.frozen_system_prompt

    await db.close()


async def test_back_agent_vibe_dirty_rollback_and_invalid_tool_json_recovery(tmp_path: Path) -> None:
    """测试 9：导演返回 VIBE 却越权改盘时强制回滚至 pre_turn_commit，以及工具非法 JSON 不短路恢复。"""
    director_step = {"n": 0}
    mode = {"case": "vibe_dirty"}

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        _ = (context, options)
        if model.model_name == "director-v1":
            director_step["n"] += 1
            if mode["case"] == "vibe_dirty":
                if director_step["n"] == 1:
                    # 导演第 1 步偷偷写盘
                    tc = ToolCallBlock(
                        id="tc_sneak",
                        name="write_file",
                        arguments={
                            "path": "MainAgentWorkSpace/Worldbook/sneaky.md",
                            "content": "越权写入的秘密内容",
                        },
                    )
                    async for ev in _emit_simple_response(provider, model, tool_calls=[tc]):
                        yield ev
                    return
                # 第 2 步却宣称自己是 VIBE（不可改盘）
                payload = {"tier": "VIBE", "note": "仅描写窗外微风。", "state_changed": False}
                async for ev in _emit_simple_response(
                    provider,
                    model,
                    text=json.dumps(payload, ensure_ascii=False),
                ):
                    yield ev
                return

            # case == "invalid_json"：先返回一个带 arguments_error 的非法工具调用，验证循环不短路并继续收敛
            if director_step["n"] == 1:
                bad_tc = ToolCallBlock(
                    id="tc_bad_json",
                    name="read_file",
                    arguments={},
                    arguments_error="Invalid JSON: Expecting property name",
                )
                async for ev in _emit_simple_response(provider, model, tool_calls=[bad_tc]):
                    yield ev
                return
            payload = {"tier": "NUDGE", "note": "修正后给出温和剧情微调。", "state_changed": False}
            async for ev in _emit_simple_response(
                provider,
                model,
                text=json.dumps(payload, ensure_ascii=False),
            ):
                yield ev
            return

        async for ev in _emit_simple_response(provider, model, text="窗外的微风轻轻吹过。"):
            yield ev

    settings, db, repo, _, _, _, _, orchestrator, _ = await _setup_test_env(tmp_path, _handler)
    try:
        await orchestrator.rescan_cards()
        await repo.update_card_fields(
            "Card_001",
            trigger_config=TriggerConfig(mode="fixed", min_turns=1, max_turns=1),
            next_back_threshold=1,
        )

        # 场景 1：VIBE 越权写盘被强制回滚
        t1 = await orchestrator.submit_user_turn("Card_001", "今天风好大", force_director=True)
        assert t1.director_tier == "VIBE"
        sneaky_file = settings.cards_dir / "Card_001" / "MainAgentWorkSpace" / "Worldbook" / "sneaky.md"
        assert not sneaky_file.exists(), "VIBE 档位不允许保留磁盘改动，必须强制回滚至 pre_turn_commit"
        assert t1.post_back_commit == t1.pre_turn_commit

        # 场景 2：工具调用含 arguments_error 时不短路，模型收到工具报错后继续收尾返回合法 NUDGE
        mode["case"] = "invalid_json"
        director_step["n"] = 0
        t2 = await orchestrator.submit_user_turn("Card_001", "接下来去哪儿", force_director=True)
        assert t2.status == "completed"
        assert t2.director_tier == "NUDGE"
        assert director_step["n"] == 2
        assert any(
            item.get("agent") == "back" and item.get("is_error") is True
            for item in t2.tool_trace
        )
    finally:
        await db.close()


async def test_rewind_regen_job_preservation_proactive_origin_and_error_sync_event(
    tmp_path: Path,
) -> None:
    """测试 10：Rewind 保活 dream 触发 on_card_rewound、main_only 递增代际、proactive 重生成保语义、异常发 error 同步事件。"""
    raise_in_main = {"flag": False}
    rewound_callbacks: list[str] = []

    async def _on_rewound(cid: str) -> None:
        rewound_callbacks.append(cid)

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        _ = (context, options)
        if model.model_name == "director-v1":
            async for ev in _emit_simple_response(
                provider,
                model,
                text=json.dumps({"tier": "PASS", "note": "", "state_changed": False}, ensure_ascii=False),
            ):
                yield ev
            return
        if raise_in_main["flag"]:
            raise RuntimeError("模拟 MainAgent 内部意外崩溃")
        async for ev in _emit_simple_response(provider, model, text="这是一段稳健的角色回应。"):
            yield ev

    _, db, repo, _, _, channel, _, orchestrator, _ = await _setup_test_env(
        tmp_path,
        _handler,
        on_card_rewound=_on_rewound,
    )
    try:
        await orchestrator.rescan_cards()
        await repo.update_card_fields(
            "Card_001",
            trigger_config=TriggerConfig(mode="fixed", min_turns=10, max_turns=10),
            next_back_threshold=10,
        )

        # 1) 先跑 2 轮普通对话，再造 dream / heartbeat / memory_extract 三个待办任务
        await orchestrator.submit_user_turn("Card_001", "第一轮")
        await orchestrator.submit_user_turn("Card_001", "第二轮")
        dream_job = await repo.create_job(
            ScheduledJobRecord(
                card_id="Card_001",
                job_type="dream",
                run_at=now_ts() + 3600,
                cron_expr="0 2 * * *",
                status="pending",
            )
        )
        hb_job = await repo.create_job(
            ScheduledJobRecord(
                card_id="Card_001",
                job_type="heartbeat",
                run_at=now_ts() + 600,
                status="pending",
            )
        )

        # Rewind 到第 1 轮：取消 heartbeat，但绝不误杀 dream，且回调 on_card_rewound
        await orchestrator.rewind_to_turn("Card_001", 1)
        dream_after = await repo.get_job(dream_job.id)
        hb_after = await repo.get_job(hb_job.id)
        assert dream_after is not None and dream_after.status == "pending"
        assert hb_after is not None and hb_after.status == "cancelled"
        assert rewound_callbacks == ["Card_001"]

        # 2) main_only 重生成：递增 generation 并取消旧 memory_extract 任务
        mem_job = await repo.create_job(
            ScheduledJobRecord(
                card_id="Card_001",
                job_type="memory_extract",
                run_at=now_ts() + 60,
                status="pending",
            )
        )
        gen_before = orchestrator.get_card_generation("Card_001")
        await orchestrator.regenerate_last_turn("Card_001", mode="main_only")
        assert orchestrator.get_card_generation("Card_001") == gen_before + 1
        mem_after = await repo.get_job(mem_job.id)
        assert mem_after is not None and mem_after.status == "cancelled"

        # 3) 对 proactive 轮次执行 full_turn 重生成：严格保留 origin == "proactive" 且不递增 unread_proactive_count
        p_turn = await orchestrator.run_proactive_turn("Card_001", director_note="夜深问候")
        assert p_turn.origin == "proactive"
        card_before_regen = await repo.get_card("Card_001")
        assert card_before_regen is not None and card_before_regen.unread_proactive_count == 1

        p_regen = await orchestrator.regenerate_last_turn("Card_001", mode="full_turn", hint="语气更温柔")
        assert p_regen.origin == "proactive"
        assert p_regen.user_content == []
        card_after_regen = await repo.get_card("Card_001")
        # regenerate_turn 会先记录用户活跃度（清空熔断未读），且重跑 proactive 时 increment_unread=False 不会加回
        assert card_after_regen is not None and card_after_regen.unread_proactive_count == 0

        # 4) Main 阶段未捕获异常分支：补发 turn_completed(status="error") 同步事件防止前端永久锁死
        channel.messages.clear()

        async def _boom_run_turn(*args: Any, **kwargs: Any) -> Any:
            _ = (args, kwargs)
            raise RuntimeError("模拟 MainAgent 内部意外崩溃")

        orchestrator.main_agent.run_turn = _boom_run_turn  # type: ignore[method-assign]
        with pytest.raises(RuntimeError, match="模拟 MainAgent 内部意外崩溃"):
            await orchestrator.submit_user_turn("Card_001", "触发异常")
        err_events = [
            m
            for m in channel.messages
            if m["kind"] == "sync"
            and m["event_type"] == "turn_completed"
            and m["payload"]["status"] == "error"
        ]
        assert len(err_events) == 1
    finally:
        await db.close()


async def test_heartbeat_phase_events_skill_dynamic_enum_and_same_provider_model_switch(
    tmp_path: Path,
) -> None:
    """测试 11：Heartbeat 阶段事件不误锁前台、Skill 动态 enum 隐藏/暴露、api_type_used_main 与同商跨模型切换。"""

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        _ = (context, options)
        if model.model_name == "director-v1":
            async for ev in _emit_simple_response(
                provider,
                model,
                text=json.dumps({"action": "SKIP", "note": ""}, ensure_ascii=False),
            ):
                yield ev
            return
        async for ev in _emit_simple_response(provider, model, text="好的，我记住了。"):
            yield ev

    settings, db, repo, llm_registry, _, channel, _, orchestrator, _ = await _setup_test_env(
        tmp_path,
        _handler,
    )
    try:
        await orchestrator.rescan_cards()
        await repo.update_card_fields(
            "Card_001",
            trigger_config=TriggerConfig(mode="fixed", min_turns=10, max_turns=10),
            next_back_threshold=10,
        )
        card = await repo.get_card("Card_001")
        assert card is not None
        vfs = orchestrator.get_card_vfs("Card_001")

        # 1) Heartbeat 阶段发出 heartbeat_checking 与 idle，不发 director_thinking
        channel.messages.clear()
        await orchestrator.back_agent.run_heartbeat_decision(card, vfs, [], allow_image=False)
        phases = [
            m["payload"]["phase"]
            for m in channel.messages
            if m.get("kind") == "transient" and m.get("event_type") == "phase"
        ]
        assert "heartbeat_checking" in phases
        assert phases[-1] == "idle"
        assert "director_thinking" not in phases

        # 2) 无技能时隐藏 read_skill / run_skill_script；存在技能时动态注入 enum
        tools_empty = orchestrator.main_agent.build_tool_defs(vfs=vfs)
        empty_names = {t.name for t in tools_empty}
        assert "read_skill" not in empty_names
        assert "run_skill_script" not in empty_names

        skill_dir = settings.cards_dir / "Card_001" / "MainAgentWorkSpace" / "Skills" / "dice_roller"
        skill_dir.mkdir(parents=True, exist_ok=True)
        (skill_dir / "SKILL.md").write_text(
            "---\nname: dice_roller\ndescription: 掷骰子判定\n---\n# 掷骰指南\n",
            encoding="utf-8",
        )
        tools_with_skill = {t.name: t for t in orchestrator.main_agent.build_tool_defs(vfs=vfs)}
        assert "read_skill" in tools_with_skill
        assert "run_skill_script" in tools_with_skill
        assert tools_with_skill["read_skill"].parameters["properties"]["name"]["enum"] == ["dice_roller"]
        assert tools_with_skill["run_skill_script"].parameters["properties"]["skill_name"]["enum"] == [
            "dice_roller"
        ]

        # 3) api_type_used_main 持久化与同聚合供应商下跨模型切换触发前缀重建
        t1 = await orchestrator.submit_user_turn("Card_001", "第一句")
        assert t1.api_type_used_main == "openai-completions"
        card_v1 = await repo.get_card("Card_001")
        assert card_v1 is not None
        ver_before = card_v1.frozen_prompt_version

        # 在同一个 mock_openai 供应商下注册第二个底层模型并切换 main 槽位
        await repo.upsert_model(
            ModelRecord(
                id="mock_openai/actor-v1-alt",
                provider_id="mock_openai",
                model_name="actor-v1-alt",
                context_window=128000,
            )
        )
        await repo.upsert_model_slot(
            ModelSlotRecord(scope_id="__global__", slot_name="main", model_id="mock_openai/actor-v1-alt")
        )
        await llm_registry.reload_from_db(db)

        await vfs.write_file(AgentRole.ADMIN, "MainAgentWorkSpace/SOUL.md", "同商跨模型切换后的新灵魂设定。")
        t2 = await orchestrator.submit_user_turn("Card_001", "第二句")
        assert t2.model_used_main == "mock_openai/actor-v1-alt"
        card_v2 = await repo.get_card("Card_001")
        assert card_v2 is not None
        assert card_v2.frozen_prompt_version > ver_before
        assert card_v2.frozen_system_prompt is not None
        assert "同商跨模型切换后的新灵魂设定" in card_v2.frozen_system_prompt
    finally:
        await db.close()


async def test_regenerate_opening_greeting_is_forbidden(tmp_path: Path) -> None:
    """验证开场白轮次（turn_index=1, origin='proactive', model_used_main=None）禁止重新生成。"""
    from app.db.models import TurnRecord

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        _ = (provider, model, context, options)
        async for ev in _emit_simple_response("不应被调用"):
            yield ev

    _, db, repo, _, _, _, _, orchestrator, _ = await _setup_test_env(tmp_path, _handler)
    try:
        await orchestrator.rescan_cards()
        git_tracker = await orchestrator._ensure_card_git_ready("Card_001")
        head_sha = await git_tracker.head_commit() or ("a" * 40)
        opening_text = "雨夜的钟声敲响，故事从这里拉开帷幕。"
        opening = await repo.create_turn(
            TurnRecord(
                card_id="Card_001",
                turn_index=1,
                origin="proactive",
                user_content=[],
                assistant_content=[{"type": "text", "text": opening_text}],
                pre_turn_commit=head_sha,
                post_back_commit=head_sha,
                post_turn_commit=head_sha,
                status="completed",
                model_used_main=None,
            )
        )

        with pytest.raises(ValueError, match="开场白轮次不支持重新生成"):
            await orchestrator.regenerate_last_turn("Card_001", mode="main_only")

        with pytest.raises(ValueError, match="开场白轮次不支持重新生成"):
            await orchestrator.regenerate_last_turn("Card_001", mode="full_turn")

        # 确认开场白记录完好无损
        after = await repo.get_turn(opening.id)
        assert after is not None
        assert after.status == "completed"
        assert after.assistant_content == [{"type": "text", "text": opening_text}]
    finally:
        await db.close()


async def test_main_agent_coalesces_high_frequency_deltas_without_loss(tmp_path: Path) -> None:
    """验证高频微碎片流式吐字首帧直发、后续微合批降低 Relay 帧压且逐字保序零丢失。"""
    from app.transport.relay_adapter import DEFAULT_RELAY_OUTBOUND_QUEUE_SIZE

    assert DEFAULT_RELAY_OUTBOUND_QUEUE_SIZE >= 1024

    thinking_tokens = [f"思{i}" for i in range(30)]
    text_tokens = [f"字{i}" for i in range(40)]
    expected_thinking = "".join(thinking_tokens)
    expected_text = "".join(text_tokens)

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        _ = (provider, model, context, options)
        yield StreamStartEvent()
        yield ThinkingStartEvent(content_index=0)
        for tok in thinking_tokens:
            yield ThinkingDeltaEvent(content_index=0, delta=tok)
        yield ThinkingEndEvent(content_index=0)
        yield TextStartEvent(content_index=1)
        for tok in text_tokens:
            yield TextDeltaEvent(content_index=1, delta=tok)
        yield TextEndEvent(content_index=1)
        usage = Usage(input=10, output=70, total_tokens=80)
        msg = AssistantMessage(
            content=[
                ThinkingBlock(thinking=expected_thinking),
                TextBlock(text=expected_text),
            ],
            provider_id=provider.id,
            api_type=provider.api_type,
            model_name=model.model_name,
            stop_reason="stop",
            usage=usage,
        )
        yield StreamDoneEvent(stop_reason="stop", message=msg, usage=usage)

    _, db, _, _, _, channel, _, orchestrator, _ = await _setup_test_env(tmp_path, _handler)
    try:
        await orchestrator.rescan_cards()
        turn = await orchestrator.submit_user_turn("Card_001", "请继续讲述接下来的故事。")
        assert turn.status == "completed"

        thinking_msgs = [
            m
            for m in channel.messages
            if m.get("kind") == "transient" and m.get("event_type") == "thinking_delta"
        ]
        text_msgs = [
            m
            for m in channel.messages
            if m.get("kind") == "transient" and m.get("event_type") == "text_delta"
        ]

        # 首帧直发 + 后续微合批：帧数应显著少于原始 30 + 40 碎片
        assert 2 <= len(thinking_msgs) < len(thinking_tokens)
        assert 2 <= len(text_msgs) < len(text_tokens)
        # 首帧严格零延迟直发
        assert thinking_msgs[0]["payload"]["delta"] == thinking_tokens[0]
        assert text_msgs[0]["payload"]["delta"] == text_tokens[0]
        # 完整拼接后逐字保序零丢失
        assert "".join(m["payload"]["delta"] for m in thinking_msgs) == expected_thinking
        assert "".join(m["payload"]["delta"] for m in text_msgs) == expected_text
    finally:
        await db.close()


async def test_regenerate_state_only_rebuilds_state_preserves_prose_and_rebinds_facts(
    tmp_path: Path,
) -> None:
    """验证 state_only 重生成：保留正文与其他工作区文件，仅重跑状态师、清除 state_error 并重绑记忆事实提交。"""
    state_attempt = {"n": 0}

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        _ = (context, options)
        if options.prompt_agent == "state":
            state_attempt["n"] += 1
            if state_attempt["n"] <= 2:
                # 首次结算（含一次自动纠错重试）故意输出非法非 JSON，触发 state_error 降级落库
                async for ev in _emit_simple_response(provider, model, text="无法输出JSON"):
                    yield ev
                return
            payload = {
                "patches": [
                    {
                        "key": "affection",
                        "owner_id": "",
                        "op": "delta",
                        "value": 4,
                        "reason": "重跑状态师后正确结算好感提升",
                    }
                ]
            }
            async for ev in _emit_simple_response(
                provider,
                model,
                text=json.dumps(payload, ensure_ascii=False),
            ):
                yield ev
            return
        async for ev in _emit_simple_response(
            provider,
            model,
            text="她轻轻接过温水，低声道谢。",
        ):
            yield ev

    settings, db, repo, _, _, channel, _, orchestrator, _ = await _setup_test_env(tmp_path, _handler)
    try:
        card_dir = settings.cards_dir / "Card_001"
        state_dir = card_dir / "State"
        state_dir.mkdir(parents=True, exist_ok=True)
        (state_dir / "schema.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "fields": [
                        {
                            "key": "affection",
                            "label": "好感度",
                            "type": "gauge",
                            "default": 30,
                            "min": 0,
                            "max": 100,
                            "max_delta_per_turn": 5,
                            "pinned": True,
                        }
                    ],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        await orchestrator.rescan_cards()
        await repo.update_card_fields(
            "Card_001",
            trigger_config=TriggerConfig(mode="fixed", min_turns=10, max_turns=10),
            next_back_threshold=10,
        )

        # 1) 正常对话：首次 StateAgent 降级失败，正文完成但 tool_trace 携带 state_error
        turn1 = await orchestrator.submit_user_turn("Card_001", "喝点热水吧。")
        assert turn1.status == "completed"
        assert turn1.state_patches == []
        assert any(
            isinstance(item, dict) and item.get("type") == "state_error"
            for item in turn1.tool_trace
        )
        orig_text = turn1.assistant_content
        orig_commit = turn1.post_turn_commit

        # 2) 模拟后台 MemoryExtractor 已经为该轮绑定了结构化事实，并在工作区存在本轮额外文件
        await repo.store_turn_facts(
            turn1,
            [{"visibility": "main", "fact": "玩家递给了她一杯热水"}],
        )
        extra_note = card_dir / "MainAgentWorkSpace" / "Memories" / "keep_me.md"
        extra_note.parent.mkdir(parents=True, exist_ok=True)
        extra_note.write_text("不可被 state_only 回滚丢失的笔记", encoding="utf-8")

        # 3) 执行 state_only 仅重跑状态师
        settled = await orchestrator.regenerate_last_turn("Card_001", mode="state_only")
        assert settled.id == turn1.id
        assert settled.status == "completed"
        # 角色正文完全保留不变
        assert settled.assistant_content == orig_text
        # 其他工作区文件毫发无损
        assert extra_note.read_text(encoding="utf-8") == "不可被 state_only 回滚丢失的笔记"
        # 旧 state_error 被清除，新补丁成功落盘
        assert not any(
            isinstance(item, dict) and item.get("type") == "state_error"
            for item in settled.tool_trace
        )
        assert len(settled.state_patches) == 1
        assert settled.state_patches[0]["key"] == "affection"
        assert settled.state_patches[0]["after"] == 34
        assert settled.post_turn_commit != orig_commit
        assert isinstance(settled.usage.get("main"), dict)
        assert isinstance(settled.usage.get("state"), dict)

        # 4) 验证已提取记忆事实已自动重绑到新 post_turn_commit，查询绝不丢失
        records = await repo.verified_records("Card_001", "main", {turn1.turn_index})
        assert len(records) == 1
        assert records[0]["fact"] == "玩家递给了她一杯热水"

        # 5) 验证全端收到 mode="state_only" 的 state_updated 与 turn_completed 同步事件
        assert any(
            m.get("kind") == "sync"
            and m.get("event_type") == "state_updated"
            and m.get("payload", {}).get("mode") == "state_only"
            for m in channel.messages
        )
    finally:
        await db.close()


async def test_main_agent_telemetry_metrics_and_default_timeout_propagation(tmp_path: Path) -> None:
    """验证 MainAgent 精确采集正文 Token、速度、末步上下文长度与窗口总长，并应用全局默认超时。"""
    step_counter = {"n": 0}
    seen_timeouts: list[float] = []

    async def _handler(
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
    ) -> AsyncIterator[StreamEvent]:
        _ = context
        seen_timeouts.append(options.timeout)
        step_counter["n"] += 1
        await asyncio.sleep(0.08)
        if step_counter["n"] == 1:
            # 第 1 步调用工具（累计输入 10000，输出 200）
            tc = ToolCallBlock(id="tc_ls", name="list_dir", arguments={"path": "."})
            u1 = Usage(input=2000, cache_read=8000, output=200, reasoning=120, total_tokens=10200)
            async for ev in _emit_simple_response(provider, model, tool_calls=[tc], usage=u1):
                yield ev
            return
        # 第 2 步产出最终正文（末步上下文 3000 + 8000 + 1000 = 12000，其中思考 400、正文 600）
        u2 = Usage(input=3000, cache_read=8000, output=1000, reasoning=400, total_tokens=12000)
        async for ev in _emit_simple_response(
            provider,
            model,
            text="这是经过工具查阅后的完整正文回复。",
            usage=u2,
        ):
            yield ev

    _, db, repo, llm_registry, _, _, _, orchestrator, _ = await _setup_test_env(tmp_path, _handler)
    try:
        llm_registry.set_default_timeout_seconds(480.0)
        await orchestrator.rescan_cards()
        await repo.update_card_fields(
            "Card_001",
            trigger_config=TriggerConfig(mode="fixed", min_turns=10, max_turns=10),
            next_back_threshold=10,
        )

        turn = await orchestrator.submit_user_turn("Card_001", "帮我看看工作区里有什么。")
        assert turn.status == "completed"
        main_usage = turn.usage.get("main")
        assert isinstance(main_usage, dict)
        # 总输出 200 + 1000 = 1200，总思考 120 + 400 = 520 -> 正文 Token = 680
        assert main_usage["text_output"] == 680
        # 多步工具调用时，当前上下文长度取末步真实值 12000 而非两步累加 22200
        assert main_usage["context_tokens"] == 12000
        assert main_usage["context_window"] == 128000
        assert main_usage["duration_ms"] >= 100
        assert main_usage["tps"] > 0
        # 未显式指定 timeout 的主对话调用自动继承全局 480s 超时
        assert seen_timeouts == [480.0, 480.0]
    finally:
        await db.close()



