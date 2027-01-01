"""纯玩家视角输入预测（输入框骰子代笔）全链路回归测试。

覆盖核心契约：
1. 角色卡默认关闭 player_assist_config（enabled=False, recent_turns_window=6），未启用时接口返回 400；
2. PATCH /api/v1/cards/{card_id}/config 开启开关与调整窗口轮数后同步持久化至数据库与 card.yaml；
3. 第 0 轮无对话历史时自动读取 player_brief 与当前选中的开场白完成破冰预测，并清洗冗余前缀/代码块；
4. 多轮对话下正确装配「远期 compactions 摘要 + 中期过渡摘录 + 最近 N 轮完整对话 + 公开状态」；
5. 严格防剧透红线：绝不泄露 hidden=True 状态、hidden_cast 幕后人物、<director_note> 导演指令、
   BackAgentWorkSpace 机密与角色 ThinkingBlock；
6. 模型槽位优先级（player -> main 回退且回退 main 时关闭深度思考）与 predict/expand/reroll 三模式。
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest
import yaml
from fastapi.testclient import TestClient

from app.config import Settings
from app.db.models import CompactionRecord, TurnRecord
from app.engine.player_predictor import clean_predicted_reply
from app.llm.providers.base import BaseDriver
from app.llm.registry import LLMRegistry
from app.llm.types import (
    AssistantMessage,
    LLMContext,
    ModelConfig,
    ProviderConfig,
    StreamDoneEvent,
    StreamEvent,
    StreamOptions,
    StreamStartEvent,
    TextBlock,
    TextDeltaEvent,
    Usage,
)
from app.main import create_app


class _PredictCaptureDriver(BaseDriver):
    """捕获每次发往底层 LLM 的完整上下文与选项，并返回可定制的假建议文本。"""

    api_type = "openai-completions"

    def __init__(self, responses: list[str] | None = None) -> None:
        self.responses = list(responses or ["我端起热茶抿了一口：“先把条件说清楚。”"])
        self.calls: list[dict[str, Any]] = []

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        user_text = ""
        if context.messages:
            first_msg = context.messages[0]
            if isinstance(first_msg.content, str):
                user_text = first_msg.content
        self.calls.append(
            {
                "model_id": model.id,
                "system_prompt": context.system_prompt,
                "user_prompt": user_text,
                "temperature": options.temperature,
                "max_tokens": options.max_tokens,
                "thinking_level": options.thinking_level,
                "cache_retention": options.cache_retention,
                "prompt_agent": options.prompt_agent,
            }
        )
        reply_text = self.responses.pop(0) if self.responses else "我微微点头：“那就按你说的办。”"
        yield StreamStartEvent()
        mid = max(1, len(reply_text) // 2)
        if reply_text[:mid]:
            yield TextDeltaEvent(content_index=0, delta=reply_text[:mid])
        if reply_text[mid:]:
            yield TextDeltaEvent(content_index=0, delta=reply_text[mid:])
        msg = AssistantMessage(
            content=[TextBlock(text=reply_text)],
            provider_id=provider.id,
            api_type=provider.api_type,
            model_name=model.model_name,
            stop_reason="stop",
            usage=Usage(input=120, output=28, total_tokens=148),
        )
        yield StreamDoneEvent(stop_reason="stop", message=msg, usage=msg.usage)


def _create_sample_card_on_disk(workspace_dir: Path, card_id: str = "card-predict") -> Path:
    """在临时工作区构造含公开/隐藏状态、前情背景、开场白与幕后黑幕的测试角色卡。"""
    card_dir = workspace_dir / "CharacterCards" / card_id
    (card_dir / "MainAgentWorkSpace").mkdir(parents=True, exist_ok=True)
    (card_dir / "BackAgentWorkSpace").mkdir(parents=True, exist_ok=True)
    (card_dir / "State").mkdir(parents=True, exist_ok=True)

    card_yaml = {
        "id": card_id,
        "name": "雾港档案",
        "narrative": {
            "mode": "third_person_limited",
            "viewpoint_character_id": "su_wan",
            "player_reference": "second_person",
        },
        "cast": [
            {"id": "su_wan", "name": "苏晚", "role": "protagonist"},
            {"id": "chen_mo", "name": "陈默", "role": "supporting"},
        ],
        "hidden_cast": [
            {"id": "shadow_boss", "name": "黑潮幕后人", "role": "supporting"},
        ],
        "player": {
            "id": "player",
            "name": "林川",
            "identity": "初到雾港的私家调查员",
        },
        "player_brief": "你带着一封未署名的汇款单来到雾港老码头，手里只剩三天房租。",
        "selected_greeting_index": 1,
        "greetings": [
            {"label": "默认开局", "content": "雨夜的码头空无一人。"},
            {"label": "茶馆初遇", "content": "苏晚推过一杯热茶，眼神警惕地打量着你：“你就是林川？”"},
        ],
        "initial_greeting": "雨夜的码头空无一人。",
        "state_config": {"enabled": True},
    }
    (card_dir / "card.yaml").write_text(
        yaml.safe_dump(card_yaml, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    (card_dir / "MainAgentWorkSpace" / "IDENTITY.md").write_text("苏晚是雾港当铺掌柜。", encoding="utf-8")
    (card_dir / "MainAgentWorkSpace" / "SOUL.md").write_text(
        "苏晚内心极度防备，绝不可暴露当铺地窖密道SECRET_CELLAR。",
        encoding="utf-8",
    )
    (card_dir / "MainAgentWorkSpace" / "AGENTS.md").write_text("保持第三人称限知叙事。", encoding="utf-8")
    (card_dir / "BackAgentWorkSpace" / "SOUL.md").write_text(
        "幕后终极秘密：BACK_SECRET_TRUE_CULPRIT 是黑潮幕后人。",
        encoding="utf-8",
    )

    schema_obj = {
        "version": 1,
        "groups": [{"id": "core", "label": "核心状态"}],
        "fields": [
            {
                "key": "present_characters",
                "label": "在场人物",
                "type": "tags",
                "group": "core",
                "default": ["苏晚", "林川"],
                "pinned": False,
                "hidden": False,
                "visible_to_main": True,
            },
            {
                "key": "location",
                "label": "地点",
                "type": "text",
                "group": "core",
                "default": "雾港茶馆",
                "pinned": True,
                "hidden": False,
                "visible_to_main": True,
            },
            {
                "key": "cash",
                "label": "现金",
                "type": "number",
                "group": "core",
                "default": 320,
                "min": 0,
                "pinned": True,
                "hidden": False,
                "visible_to_main": True,
            },
            {
                "key": "suspicion_hidden",
                "label": "暗线怀疑度",
                "type": "gauge",
                "group": "core",
                "default": 77,
                "min": 0,
                "max": 100,
                "max_delta_per_turn": 5,
                "pinned": False,
                "hidden": True,
                "visible_to_main": True,
            },
        ],
    }
    current_obj = {
        "values": {
            "present_characters": ["苏晚", "林川"],
            "location": "雾港茶馆二楼",
            "cash": 320,
            "suspicion_hidden": 88,
        },
        "last_turn_index": 0,
        "last_patches": [],
    }
    (card_dir / "State" / "schema.json").write_text(
        json.dumps(schema_obj, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (card_dir / "State" / "current.json").write_text(
        json.dumps(current_obj, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return card_dir


def _setup_models(client: TestClient) -> None:
    """注册测试供应商与两款模型（main 主模型与独立的 player 轻快模型）。"""
    resp = client.post(
        "/api/v1/providers",
        json={
            "id": "mock_p",
            "display_name": "Mock Provider",
            "api_type": "openai-completions",
            "base_url": "https://mock.example.test/v1",
            "api_key": "sk-test-key-123456",
        },
    )
    assert resp.status_code == 201, resp.text

    m_resp = client.post(
        "/api/v1/models/batch",
        json={
            "models": [
                {
                    "provider_id": "mock_p",
                    "model_name": "main-pro",
                    "context_window": 128000,
                    "supports_reasoning": True,
                    "default_thinking_level": "high",
                },
                {
                    "provider_id": "mock_p",
                    "model_name": "player-fast",
                    "context_window": 128000,
                    "supports_reasoning": True,
                    "default_thinking_level": "medium",
                },
            ]
        },
    )
    assert m_resp.status_code == 201, m_resp.text

    # 先仅绑定 main 槽位，不绑定 player 槽位，用于验证自动回退 main
    slot_resp = client.put(
        "/api/v1/model-slots/__global__",
        json={
            "slots": [
                {
                    "slot_name": "main",
                    "model_id": "mock_p/main-pro",
                    "temperature": 0.7,
                    "thinking_level": "high",
                }
            ]
        },
    )
    assert slot_resp.status_code == 200, slot_resp.text


def test_clean_predicted_reply_strips_wrappers_and_prefixes() -> None:
    """验证输出清洗剥离代码块、标签与说话人前缀，但不误伤正常第一人称文本。"""
    assert clean_predicted_reply("```text\n林川：我推开木门走了进去。\n```", "林川") == "我推开木门走了进去。"
    assert clean_predicted_reply("<user_input>玩家：先别急着下结论。</user_input>") == "先别急着下结论。"
    assert clean_predicted_reply("我叹了口气：“看来没那么简单。”", "林川") == "我叹了口气：“看来没那么简单。”"


def test_player_predictor_config_opening_and_fallback_flow(tmp_path: Path) -> None:
    """验证默认关闭拦截、开启配置写回 card.yaml、第 0 轮开场白预测与回退 main 槽位关闭思考。"""
    workspace_dir = tmp_path / "workspace"
    card_dir = _create_sample_card_on_disk(workspace_dir)

    driver = _PredictCaptureDriver(
        responses=[
            "```text\n林川：我接过茶杯，把那张汇款单推到她面前：“正是，我来查清这笔钱的来路。”\n```",
            "我摇了摇头，把风衣领子竖起来：“今晚风太大，明天一早我们再去码头核对账本。”",
            "我忽然笑了一声，把茶杯往桌沿一叩：“不如你先告诉我，是谁让你在这等我的？”",
            "苏晚垂眸看着桌上的汇款单，神色微沉：“这笔账不是我经手的，你找错地方了。”",
            '{"patches": []}',
        ]
    )
    settings = Settings(workspace_dir=workspace_dir, enable_scheduler=False)
    registry = LLMRegistry(fernet=settings.get_fernet(), drivers={"openai-completions": driver})
    app = create_app(settings=settings, llm_registry=registry)

    with TestClient(app) as client:
        _setup_models(client)
        rescan = client.post("/api/v1/cards/rescan")
        assert rescan.status_code == 200

        # 1. 默认应关闭 player_assist_config，直接预测必须返回 400
        card_res = client.get("/api/v1/cards/card-predict")
        assert card_res.status_code == 200
        assert card_res.json()["player_assist_config"] == {
            "enabled": False,
            "recent_turns_window": 6,
            "length_preset": "medium",
            "min_chars": 120,
            "max_chars": 260,
            "style_hint": "",
            "follow_player_length": False,
        }
        blocked = client.post("/api/v1/cards/card-predict/predict-input", json={})
        assert blocked.status_code == 400

        # 2. 通过 PATCH 开启并调整窗口为最近 3 轮，确认同步落盘至 card.yaml
        patched = client.patch(
            "/api/v1/cards/card-predict/config",
            json={"player_assist_config": {"enabled": True, "recent_turns_window": 3}},
        )
        assert patched.status_code == 200
        assert patched.json()["player_assist_config"] == {
            "enabled": True,
            "recent_turns_window": 3,
            "length_preset": "medium",
            "min_chars": 120,
            "max_chars": 260,
            "style_hint": "",
            "follow_player_length": False,
        }
        disk_yaml = yaml.safe_load((card_dir / "card.yaml").read_text(encoding="utf-8"))
        assert disk_yaml["player_assist_config"] == {
            "enabled": True,
            "recent_turns_window": 3,
            "length_preset": "medium",
            "min_chars": 120,
            "max_chars": 260,
            "style_hint": "",
            "follow_player_length": False,
        }

        # 3. 切换至索引 1 开场白后执行空框预测：未配 player 槽位应自动回退 main 且 thinking_level="off"，并注入前情背景与选中开场白
        sel = client.post(
            "/api/v1/cards/card-predict/greeting/select",
            json={"index": 1},
        )
        assert sel.status_code == 200, sel.text

        pred_res = client.post("/api/v1/cards/card-predict/predict-input", json={})
        assert pred_res.status_code == 200
        pred_data = pred_res.json()
        assert pred_data["mode"] == "predict"
        assert pred_data["slot_used"] == "main"
        assert pred_data["model_used"] == "mock_p/main-pro"
        assert pred_data["suggestion"] == "我接过茶杯，把那张汇款单推到她面前：“正是，我来查清这笔钱的来路。”"

        first_call = driver.calls[0]
        assert first_call["thinking_level"] == "off"
        assert first_call["cache_retention"] == "none"
        assert first_call["prompt_agent"] == "player"
        assert "你带着一封未署名的汇款单来到雾港老码头" in first_call["user_prompt"]
        assert "苏晚推过一杯热茶，眼神警惕地打量着你" in first_call["user_prompt"]
        assert "雾港茶馆" in first_call["user_prompt"]
        assert "320" in first_call["user_prompt"]
        # 防剧透硬断言：绝对不能包含隐藏状态、幕后角色、前台 SOUL 底牌或后台机密
        for forbidden in (
            "suspicion_hidden",
            "暗线怀疑度",
            "黑潮幕后人",
            "SECRET_CELLAR",
            "BACK_SECRET_TRUE_CULPRIT",
        ):
            assert forbidden not in first_call["user_prompt"]
            assert forbidden not in first_call["system_prompt"]

        # 4. 绑定独立 player 槽位后优先命中 player，且测试 expand 与 reroll 模式
        slot_put = client.put(
            "/api/v1/model-slots/card-predict",
            json={
                "slots": [
                    {
                        "slot_name": "player",
                        "model_id": "mock_p/player-fast",
                        "temperature": 0.95,
                        "thinking_level": "low",
                    }
                ]
            },
        )
        assert slot_put.status_code == 200

        expand_res = client.post(
            "/api/v1/cards/card-predict/predict-input",
            json={"draft_hint": "拒绝今晚出门，改约明早去码头"},
        )
        assert expand_res.status_code == 200
        expand_data = expand_res.json()
        assert expand_data["mode"] == "expand"
        assert expand_data["slot_used"] == "player"
        assert expand_data["model_used"] == "mock_p/player-fast"
        second_call = driver.calls[1]
        assert second_call["temperature"] == pytest.approx(0.95)
        assert second_call["thinking_level"] == "low"
        assert "<player_draft_intent>" in second_call["user_prompt"]
        assert "拒绝今晚出门，改约明早去码头" in second_call["user_prompt"]

        reroll_res = client.post(
            "/api/v1/cards/card-predict/predict-input",
            json={"exclude_previous": expand_data["suggestion"]},
        )
        assert reroll_res.status_code == 200
        assert reroll_res.json()["mode"] == "reroll"
        third_call = driver.calls[2]
        assert "<previous_suggestion_to_avoid>" in third_call["user_prompt"]
        assert expand_data["suggestion"] in third_call["user_prompt"]

        # 5. 验证预测完成后直接通过 POST /turns 正式发送用户消息可正常落库完成（防 SubmitTurnRequest 字段回归）
        send_res = client.post(
            "/api/v1/cards/card-predict/turns",
            json={
                "content": [{"type": "text", "text": pred_data["suggestion"]}],
                "force_director": False,
            },
        )
        assert send_res.status_code == 200, send_res.text
        assert send_res.json()["status"] == "completed"


def test_player_predictor_funnel_context_and_spoiler_isolation(tmp_path: Path) -> None:
    """验证三段式漏斗上下文（远期摘要 + 中期过渡 + 最近 N 轮完整对话）与内部标签/思考链剥离。"""
    workspace_dir = tmp_path / "workspace"
    _create_sample_card_on_disk(workspace_dir)

    driver = _PredictCaptureDriver(responses=["我压低声音问陈默：“账本最后一页是不是被撕掉了？”"])
    settings = Settings(workspace_dir=workspace_dir, enable_scheduler=False)
    registry = LLMRegistry(fernet=settings.get_fernet(), drivers={"openai-completions": driver})
    app = create_app(settings=settings, llm_registry=registry)

    with TestClient(app) as client:
        _setup_models(client)
        assert client.post("/api/v1/cards/rescan").status_code == 200
        assert (
            client.patch(
                "/api/v1/cards/card-predict/config",
                json={"player_assist_config": {"enabled": True, "recent_turns_window": 2}},
            ).status_code
            == 200
        )

        # 通过 runtime 仓储插入 1 条远期摘要（1-2 轮）与 4 条未压缩活跃轮次（3-6 轮）
        rt = app.state.runtime

        async def _seed_history() -> None:
            await rt.repo.create_compaction_and_mark_turns(
                CompactionRecord(
                    card_id="card-predict",
                    from_turn_index=1,
                    to_turn_index=2,
                    summary_text="林川在茶馆结识苏晚，并约定追查雾港旧账本。",
                    token_estimate=30,
                    importance=80,
                    variants={
                        "p1_detailed": "林川在茶馆结识苏晚，并约定追查雾港旧账本。",
                        "p2_compact": "林川与苏晚约定追查旧账本。",
                    },
                )
            )
            for idx in range(3, 7):
                await rt.repo.create_turn(
                    TurnRecord(
                        card_id="card-predict",
                        turn_index=idx,
                        origin="user",
                        user_content=[
                            {
                                "type": "text",
                                "text": f"<director_note>DIRECTOR_SECRET_{idx}</director_note>第{idx}轮玩家追问线索",
                            }
                        ],
                        director_tier="NUDGE",
                        director_note=f"幕后导演暗令_HIDDEN_DIR_{idx}",
                        assistant_content=[
                            {"type": "thinking", "thinking": f"角色内心思考_HIDDEN_THINK_{idx}"},
                            {"type": "text", "text": f"第{idx}轮苏晚与陈默给出表面线索_{idx}"},
                        ],
                        pre_turn_commit="c0",
                        post_back_commit="c0",
                        post_turn_commit="c0",
                        status="completed",
                        is_compacted=False,
                    )
                )

        assert client.portal is not None
        client.portal.call(_seed_history)

        res = client.post("/api/v1/cards/card-predict/predict-input", json={})
        assert res.status_code == 200
        prompt = driver.calls[0]["user_prompt"]

        # 远期摘要、中期过渡（3-4 轮）、近期完整对话（5-6 轮）均应分层命中
        assert "<conversation_summary>" in prompt
        assert "林川在茶馆结识苏晚" in prompt
        assert "<earlier_recent_turns>" in prompt
        assert "[第 3 轮]" in prompt and "[第 4 轮]" in prompt
        assert "<recent_dialogue>" in prompt
        assert "[第 5 轮]" in prompt and "[第 6 轮]" in prompt
        assert "<player_style_samples>" in prompt

        # 严格防剧透：历史导演指令、标签内嵌指令、思考链、隐藏状态与后台黑幕均不得出现
        for leaked in (
            "DIRECTOR_SECRET_3",
            "DIRECTOR_SECRET_6",
            "HIDDEN_DIR_5",
            "HIDDEN_THINK_6",
            "suspicion_hidden",
            "黑潮幕后人",
            "BACK_SECRET_TRUE_CULPRIT",
        ):
            assert leaked not in prompt


def test_player_predictor_length_presets_expand_antishrink_and_token_budget(tmp_path: Path) -> None:
    """验证帮写师四档篇幅控制、单次临时覆盖、扩写防缩水及思考模式动态 max_tokens 预算。"""
    from app.db.models import PlayerAssistConfig
    from app.engine.player_predictor import (
        compute_predictor_max_tokens,
        resolve_player_assist_length_bounds,
    )

    # 1. 单元测试：四档解析、扩写防缩水与动态 max_tokens（含思考预留）
    preset, lo, hi = resolve_player_assist_length_bounds(
        PlayerAssistConfig(enabled=True, length_preset="long")
    )
    assert (preset, lo, hi) == ("long", 260, 500)

    # 原草稿 200 字在 short 档位点扩写时，必须自动抬升目标区间防止越扩越短
    long_draft = "我沿着雨后的石板路快步走回老码头，推开铁门环顾四周" * 8
    _, exp_lo, exp_hi = resolve_player_assist_length_bounds(
        PlayerAssistConfig(enabled=True, length_preset="short"),
        draft_hint=long_draft,
        mode="expand",
    )
    assert exp_lo >= len(long_draft)
    assert exp_hi > exp_lo

    # 动态 max_tokens：长段 + 开启思考时必须明显大于旧硬编码 512，且受模型上限封顶
    budget_no_think = compute_predictor_max_tokens(
        target_max_chars=500,
        thinking_level="off",
        supports_reasoning=True,
        model_max_output_tokens=8192,
    )
    budget_high_think = compute_predictor_max_tokens(
        target_max_chars=500,
        thinking_level="high",
        supports_reasoning=True,
        model_max_output_tokens=8192,
    )
    assert budget_no_think >= 1200
    assert budget_high_think > budget_no_think + 3000
    assert (
        compute_predictor_max_tokens(
            target_max_chars=2000,
            thinking_level="high",
            supports_reasoning=True,
            model_max_output_tokens=4096,
        )
        == 4096
    )

    # 2. 端到端测试：单卡配置 custom 区间与 style_hint，再验证请求级临时覆盖 length_preset
    workspace_dir = tmp_path / "workspace"
    _create_sample_card_on_disk(workspace_dir)
    driver = _PredictCaptureDriver(
        responses=[
            "我慢慢放下瓷杯，指尖在温热的杯沿停顿了片刻，抬头直视着苏晚的眼睛，把整件事的来龙去脉细细道来。",
            "我微微颔首：“好，就按你说的办。”",
        ]
    )
    settings = Settings(workspace_dir=workspace_dir, enable_scheduler=False)
    registry = LLMRegistry(fernet=settings.get_fernet(), drivers={"openai-completions": driver})
    app = create_app(settings=settings, llm_registry=registry)

    with TestClient(app) as client:
        _setup_models(client)
        assert client.post("/api/v1/cards/rescan").status_code == 200
        patch_res = client.patch(
            "/api/v1/cards/card-predict/config",
            json={
                "player_assist_config": {
                    "enabled": True,
                    "length_preset": "custom",
                    "min_chars": 320,
                    "max_chars": 680,
                    "style_hint": "注重神态微表情与细腻内心独白",
                    "follow_player_length": False,
                }
            },
        )
        assert patch_res.status_code == 200, patch_res.text

        # 默认按单卡 custom 320~680 生成
        res1 = client.post("/api/v1/cards/card-predict/predict-input", json={})
        assert res1.status_code == 200, res1.text
        d1 = res1.json()
        assert d1["length_preset"] == "custom"
        assert d1["target_min_chars"] == 320
        assert d1["target_max_chars"] == 680
        call1 = driver.calls[0]
        assert "320~680 字" in call1["system_prompt"]
        assert "严禁模仿样本中偏短的回复字数" in call1["system_prompt"]
        assert "注重神态微表情与细腻内心独白" in call1["system_prompt"]
        assert call1["max_tokens"] > 1500

        # 单次请求临时覆盖为 short 档位
        res2 = client.post(
            "/api/v1/cards/card-predict/predict-input",
            json={"length_preset": "short"},
        )
        assert res2.status_code == 200, res2.text
        d2 = res2.json()
        assert d2["length_preset"] == "short"
        assert d2["target_min_chars"] == 50
        assert d2["target_max_chars"] == 120
        assert "50~120 字" in driver.calls[1]["system_prompt"]


def test_predict_directions_and_streaming_delta_broadcast(tmp_path: Path) -> None:
    """验证 /predict-directions 返回 3 条无剧透行动方向胶囊，以及 /predict-input 传入 request_id 时广播 player_predict_delta。"""
    workspace_dir = tmp_path / "workspace_dir_stream"
    _create_sample_card_on_disk(workspace_dir)
    driver = _PredictCaptureDriver(
        responses=[
            json.dumps(
                {
                    "directions": [
                        {"label": "温和安抚", "intent": "放轻语气递过纸巾，询问苏晚刚才看到了什么"},
                        {"label": "追问线索", "intent": "顺着她手里的旧照片，直接问起照片背面的日期"},
                        {"label": "转移注意", "intent": "先帮她续上一杯热茶，缓解紧绷的气氛"},
                    ]
                },
                ensure_ascii=False,
            ),
            "我伸手替她把微凉的茶水换掉，放轻声音道：“别急，慢慢说。”",
        ]
    )
    settings = Settings(workspace_dir=workspace_dir, enable_scheduler=False)
    registry = LLMRegistry(fernet=settings.get_fernet(), drivers={"openai-completions": driver})
    app = create_app(settings=settings, llm_registry=registry)

    with TestClient(app) as client:
        _setup_models(client)
        assert client.post("/api/v1/cards/rescan").status_code == 200
        assert (
            client.patch(
                "/api/v1/cards/card-predict/config",
                json={"player_assist_config": {"enabled": True}},
            ).status_code
            == 200
        )

        # 1) 请求 3 方向灵感胶囊
        dir_res = client.post("/api/v1/cards/card-predict/predict-directions")
        assert dir_res.status_code == 200, dir_res.text
        dir_body = dir_res.json()
        assert len(dir_body["directions"]) == 3
        assert dir_body["directions"][0]["label"] == "温和安抚"

        # 2) 连接 WebSocket 并传入 request_id 验证实时 player_predict_delta 广播
        with client.websocket_connect("/ws") as ws:
            ws.send_json({"type": "presence", "card_id": "card-predict"})
            pred_res = client.post(
                "/api/v1/cards/card-predict/predict-input",
                json={
                    "draft_hint": dir_body["directions"][0]["intent"],
                    "request_id": "req-stream-001",
                },
            )
            assert pred_res.status_code == 200, pred_res.text
            assert "慢慢说" in pred_res.json()["suggestion"]

            received_deltas: list[str] = []
            for _ in range(10):
                frame = ws.receive_json()
                if frame.get("kind") == "transient" and frame.get("event_type") == "player_predict_delta":
                    payload = frame.get("payload") or {}
                    if payload.get("request_id") == "req-stream-001":
                        received_deltas.append(str(payload.get("delta") or ""))
                        break
            assert len(received_deltas) >= 1


