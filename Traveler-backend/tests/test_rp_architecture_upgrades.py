"""RP 引擎架构深度优化专项测试。

覆盖验证：
1. hidden_cast 隔离与全生命周期打通（Main 前缀零剧透、StateAgent 入场与专属状态更新、MemoryExtractor 实证留存与未出场拦截）；
2. 世界书「## 导演备注」与 `<!-- director-only -->` 自动剥离协议（保留 Back 原件、净化 Main 副本）；
3. 四层组合召回引擎（P0 导演解封/点名必达、P1 上轮对话窗口精准实体、P2 8 轮滑动冷却与截断重召、P3 冻结前缀公开目录零剧透）；
4. 多维触发器与事件冷却门禁（冷却期抑制高频关键词与轮次、state_watch_fields 与 watch_rules 边沿触发穿透冷却、pacing_style 差异化注入）；
5. 导演全局视野（压缩摘要 + 排期账本）与 Git Rewind 同步回退账本；
6. 构建师 read_raw_source 分页查阅与新静态审计规则（前台剧透、高频日常水词进 keywords、导演词条刷屏关键词）；
7. prose_error 第二人称玩家姓名精准防误杀与直称拦截；
8. Dreamer 超预算自动带超额反馈精简重试 1 次。
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest

from app.architect.tools import (
    ArchitectToolExecutor,
    audit_draft_workspace,
    sanitize_main_worldbook_markdown,
)
from app.config import Settings
from app.db.database import Database
from app.db.models import (
    ArchitectDraftFileRecord,
    ArchitectSessionRecord,
    CardRecord,
    CompactionRecord,
    ModelRecord,
    ModelSlotRecord,
    ProviderRecord,
    StateWatchRule,
    TriggerConfig,
    TurnRecord,
)
from app.db.repositories import Repository
from app.engine.back_agent import load_director_ledger
from app.engine.context_assembler import (
    assemble_main_context,
    build_back_system_prompt,
    build_main_system_prompt,
    extract_recalled_paths_from_snapshot,
    recall_main_worldbook,
)
from app.engine.orchestrator import TurnOrchestrator
from app.engine.trigger import evaluate_back_trigger
from app.llm.registry import LLMRegistry
from app.llm.types import (
    AssistantMessage,
    LLMContext,
    ModelConfig,
    ProviderConfig,
    StreamDoneEvent,
    StreamEvent,
    StreamOptions,
    TextBlock,
    TextDeltaEvent,
    ToolCallBlock,
    Usage,
)
from app.narrative import RoleSnapshot, prose_error, role_fields
from app.sandbox.script_runner import ScriptRunner
from app.sandbox.vfs import AgentRole, CardVFS
from app.state.schema import StateSchema, build_initial_state_current, validate_role_bindings
from app.state.validator import apply_state_patches
from app.transport.ws_manager import WSManager
from app.workers.dreamer import MemoryDreamer
from app.workers.facts import verified_facts
from app.workers.media_worker import MediaWorker


def _make_shuangcheng_contract():
    """构造含 hidden_cast（冷月）的双城视角角色契约。"""
    return role_fields(
        {
            "name": "裂痕与微光：双城之影",
            "narrative": {
                "mode": "third_person_limited",
                "viewpoint_character_id": "ruanning",
                "player_reference": "second_person",
                "allow_player_control": False,
                "allow_npc_inner_thoughts": False,
            },
            "cast": [
                {"id": "ruanning", "name": "阮宁", "role": "protagonist"},
                {"id": "liman", "name": "黎曼", "role": "supporting", "worldbook": "liman.md"},
            ],
            "hidden_cast": [
                {
                    "id": "lengyue",
                    "name": "冷月",
                    "role": "supporting",
                    "aliases": ["冷队"],
                    "worldbook": "lengyue.md",
                }
            ],
            "player": {"id": "player", "name": "林泽", "identity": "阮宁的丈夫"},
        }
    )["role_contract"]


async def _emit_scripted(
    provider: ProviderConfig,
    model: ModelConfig,
    *,
    text: str = "",
    tool_calls: list[ToolCallBlock] | None = None,
) -> AsyncIterator[StreamEvent]:
    """构造轻量脚本化流式事件。"""
    blocks: list[Any] = []
    if text:
        blocks.append(TextBlock(text=text))
        yield TextDeltaEvent(content_index=0, delta=text)
    if tool_calls:
        blocks.extend(tool_calls)
    usage = Usage(input=100, output=50, total_tokens=150)
    stop_reason = "tool_use" if tool_calls else "stop"
    msg = AssistantMessage(
        content=blocks,
        provider_id=provider.id,
        api_type=provider.api_type,
        model_name=model.model_name,
        stop_reason=stop_reason,  # type: ignore[arg-type]
        usage=usage,
    )
    yield StreamDoneEvent(stop_reason=stop_reason, usage=usage, message=msg)  # type: ignore[arg-type]


class _ScriptedDriver:
    """可记录全部入参并按回调生成流式响应的模拟驱动。"""

    def __init__(self, handler):
        self._handler = handler
        self.calls: list[dict[str, Any]] = []

    async def stream(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        *,
        client: Any = None,
    ) -> AsyncIterator[StreamEvent]:
        _ = client
        self.calls.append(
            {
                "model_id": f"{provider.id}/{model.model_name}",
                "system_prompt": context.system_prompt,
                "messages": list(context.messages),
                "options": options,
            }
        )
        async for ev in self._handler(provider, model, context, options):
            yield ev


# =============================================================================
# 1. hidden_cast 隔离与全生命周期打通（Main / State / Memory）
# =============================================================================


async def test_hidden_cast_isolation_state_and_memory_lifecycle(tmp_path: Path) -> None:
    """验证 hidden_cast 不泄露给 MainAgent，但可合法入场更新专属状态并落账长期记忆。"""
    roles = _make_shuangcheng_contract()

    # Main 侧渲染绝不含任何幕后人物，Back/State 侧渲染包含幕后人物
    main_rendered = roles.render(include_hidden=False)
    back_rendered = roles.render(include_hidden=True)
    assert "冷月" not in main_rendered and "lengyue" not in main_rendered
    assert "冷月" in back_rendered and "lengyue" in back_rendered

    # Schema 校验：隐藏字段允许绑定 hidden_cast.id；公开且对演员可见字段禁止绑定 hidden_cast；默认在场名单禁止含冷月
    schema_bad_public = StateSchema.model_validate(
        {
            "version": 1,
            "fields": [
                {
                    "key": "lengyue_public",
                    "label": "冷月公开态",
                    "type": "text",
                    "owner_id": "lengyue",
                    "default": "未登场",
                    "hidden": False,
                    "visible_to_main": True,
                }
            ],
        }
    )
    with pytest.raises(ValueError, match="幕后人物"):
        validate_role_bindings(schema_bad_public, roles)

    schema_bad_present_default = StateSchema.model_validate(
        {
            "version": 1,
            "fields": [
                {
                    "key": "present_characters",
                    "label": "在场",
                    "type": "tags",
                    "default": ["阮宁", "冷月"],
                    "hidden": False,
                    "visible_to_main": True,
                }
            ],
        }
    )
    with pytest.raises(ValueError, match="hidden_cast"):
        validate_role_bindings(schema_bad_present_default, roles)

    valid_schema = StateSchema.model_validate(
        {
            "version": 1,
            "fields": [
                {
                    "key": "present_characters",
                    "label": "在场",
                    "type": "tags",
                    "default": ["阮宁", "林泽"],
                    "hidden": False,
                    "visible_to_main": True,
                },
                {
                    "key": "lengyue_stance",
                    "label": "冷月立场",
                    "type": "text",
                    "owner_id": "lengyue",
                    "default": "未登场",
                    "hidden": True,
                    "visible_to_main": False,
                },
            ],
        }
    )
    cur = build_initial_state_current(valid_schema)
    validate_role_bindings(valid_schema, roles, cur)

    # 后期冷月登场：StateAgent 合法把冷月加入 present_characters 并更新其 owner_id 专属字段
    next_cur, applied = apply_state_patches(
        valid_schema,
        cur,
        [
            {"key": "present_characters", "owner_id": "", "op": "add", "value": ["冷队"], "reason": "冷月在支队门口迎出"},
            {"key": "lengyue_stance", "owner_id": "lengyue", "op": "set", "value": "谨慎观察", "reason": "听闻悬案线索"},
        ],
        turn_index=8,
        roles=roles,
    )
    assert "冷月" in next_cur.values["present_characters"]
    assert next_cur.values["lengyue_stance"] == "谨慎观察"
    assert len(applied) == 2

    # MemoryExtractor verified_facts：已出场的冷月事实可落账，未出场的臆测事实被拦截
    turn_with_lengyue = TurnRecord(
        card_id="c1",
        turn_index=8,
        user_content=[{"type": "text", "text": "我递上申海旧案的记录，请冷月核查。"}],
        assistant_content=[{"type": "text", "text": "冷月接过记录翻看两页，抬眼打量你：“这枚证物编号从哪来的？”"}],
        pre_turn_commit="a" * 40,
        post_back_commit="a" * 40,
        post_turn_commit="a" * 40,
        status="completed",
        role_snapshot=RoleSnapshot(
            contract=roles,
            present_before=["林泽", "阮宁"],
            present_after=["林泽", "阮宁", "冷月"],
        ),
    )
    turn_without_lengyue = TurnRecord(
        card_id="c1",
        turn_index=2,
        user_content=[{"type": "text", "text": "我倒了一杯温水。"}],
        assistant_content=[{"type": "text", "text": "阮宁轻声道谢，双手捧紧水杯。"}],
        pre_turn_commit="a" * 40,
        post_back_commit="a" * 40,
        post_turn_commit="a" * 40,
        status="completed",
        role_snapshot=RoleSnapshot(
            contract=roles,
            present_before=["林泽", "阮宁"],
            present_after=["林泽", "阮宁"],
        ),
    )
    accepted = verified_facts(
        [
            {
                "turn_index": 8,
                "subject_id": "lengyue",
                "action": "核查证物编号",
                "object_id": "player",
                "participants": ["lengyue", "player"],
                "visibility": "public",
                "kind": "event",
                "fact": "冷月接过记录翻看后询问用户证物编号来源。",
                "evidence": "冷月接过记录翻看两页，抬眼打量你",
            },
            {
                "turn_index": 2,
                "subject_id": "lengyue",
                "action": "暗中监视",
                "object_id": "player",
                "participants": ["lengyue", "player"],
                "visibility": "public",
                "kind": "event",
                "fact": "冷月在门外暗中观察用户。",
                "evidence": "阮宁轻声道谢",
            },
        ],
        [turn_without_lengyue, turn_with_lengyue],
        "public",
    )
    assert len(accepted) == 1
    assert accepted[0].subject_id == "lengyue" and accepted[0].turn_index == 8


# =============================================================================
# 2. 世界书导演备注自动剥离协议
# =============================================================================


def test_sanitize_worldbook_strips_director_only_sections_and_comments() -> None:
    """验证 sanitize_main_worldbook_markdown 自动剥离 ## 导演备注 与 <!-- director-only -->，保留公开正文。"""
    raw_md = """---
title: 角色：冷月
keywords:
  - 冷月
  - 刑侦队长
  - 查
constant: true
order: 100
---

冷月，31 岁，申海市刑侦支队副队长，冷静克制，说话直奔重点。

<!-- director-only -->
内部提示：她手里握着连环杀手案的半枚指纹记录，不可提前透露。
<!-- /director-only -->

约束：本条仅导演可读，解封前不得泄露。
状态联动：lengyue_stance 初始为未登场。

## 外貌与言行
短发干练，常穿深灰风衣，随身带黑色硬壳笔记。

## 导演备注
- 当 `world_city == "申海"` 且进入刑侦支队时由 `STATE_SHIFT` 解封。
- 关联字段：`lengyue_stance`、`case_progress`。

## 可见细节
左手虎口有一道旧伤疤。
"""
    cleaned, dropped_single = sanitize_main_worldbook_markdown(raw_md, "lengyue")
    assert dropped_single == ["查"]
    assert "constant:" not in cleaned
    assert "冷月，31 岁" in cleaned
    assert "短发干练" in cleaned
    assert "左手虎口有一道旧伤疤" in cleaned
    assert "director-only" not in cleaned
    assert "半枚指纹记录" not in cleaned
    assert "本条仅导演可读" not in cleaned
    assert "状态联动" not in cleaned
    assert "导演备注" not in cleaned
    assert "lengyue_stance" not in cleaned


# =============================================================================
# 3. 四层组合召回引擎 + 8 轮滑动冷却 + 截断重召 + 冻结前缀公开目录
# =============================================================================


async def test_four_layer_combined_recall_and_public_catalog(tmp_path: Path) -> None:
    """验证 P0 必达、P1 上轮上下文精准实体、P2 8 轮滑动冷却、截断重召及冻结前缀公开世界书目录零剧透。"""
    db = Database(tmp_path / "app.db")
    await db.connect()
    try:
        repo = Repository(db)
        global_skills = tmp_path / "Skills"
        global_skills.mkdir()
        card_dir = tmp_path / "CharacterCards" / "Card_Recall"
        vfs = CardVFS(card_dir=card_dir, global_skills_dir=global_skills, card_id="Card_Recall", repo=repo)
        await vfs.ensure_card_workspace_scaffold("阮宁")

        await vfs.write_file(
            AgentRole.ADMIN,
            "MainAgentWorkSpace/Worldbook/liman.md",
            "---\ntitle: 黎曼\nkeywords:\n  - 黎曼\n  - 闺蜜\n---\n黎曼是阮宁的大学闺蜜，在临江老街经营花店。",
        )
        await vfs.write_file(
            AgentRole.ADMIN,
            "MainAgentWorkSpace/Worldbook/laojie.md",
            "---\ntitle: 临江老街\nkeywords:\n  - 临江老街\n  - 青石巷\n---\n临江老街是城南一条潮湿的青石巷，夜市九点收摊。",
        )
        await vfs.write_file(
            AgentRole.ADMIN,
            "MainAgentWorkSpace/Worldbook/lengyue.md",
            "---\ntitle: 冷月\nkeywords:\n  - 冷月\n---\n冷月，申海刑侦支队副队长，冷静果决。",
        )
        await vfs.write_file(
            AgentRole.ADMIN,
            "BackAgentWorkSpace/Worldbook/killer_secret.md",
            "---\ntitle: 真凶底牌\nkeywords:\n  - 真凶\n---\n仅导演可读：凶手藏在申海旧仓库。",
        )

        roles = _make_shuangcheng_contract()
        card = await repo.upsert_card(
            CardRecord(id="Card_Recall", name="双城测试", role_contract=roles, retain_director_notes=True)
        )

        # 1) 冻结系统前缀包含公开世界书参考目录，绝对不泄露导演独占 killer_secret.md
        main_prompt = await build_main_system_prompt(
            vfs=vfs,
            card_dir=card_dir,
            global_skills_dir=global_skills,
            card_name=card.name,
            roles=roles,
        )
        assert "## 公开世界书参考目录" in main_prompt
        assert "`Worldbook/liman.md`" in main_prompt
        assert "killer_secret" not in main_prompt and "真凶底牌" not in main_prompt

        # 2) P0 导演解封/点名必达：即使在 already_recalled_paths 中且用户话毫无关联，仍 100% 送达
        recalled_p0 = await recall_main_worldbook(
            repo=repo,
            card_id="Card_Recall",
            query_text="好，我们走吧",
            already_recalled_paths={"Worldbook/lengyue.md"},
            forced_worldbook_paths=["lengyue.md"],
            roles=roles,
        )
        assert "Worldbook/lengyue.md" in extract_recalled_paths_from_snapshot(recalled_p0)

        # 3) P1-b 上轮助手刚提及“临江老街”，本轮用户仅回“走，去看看” -> 精准命中 laojie.md
        recalled_p1b = await recall_main_worldbook(
            repo=repo,
            card_id="Card_Recall",
            query_text="走，去看看",
            recent_context_text="阮宁小声说：“听说临江老街那边今晚有夜市。”",
            roles=roles,
        )
        assert "Worldbook/laojie.md" in extract_recalled_paths_from_snapshot(recalled_p1b)

        # 4) 截断过的旧召回（末尾 ...）在 complete_only=True 时不计入已完整召回
        trunc_snap = "### 黎曼 (Worldbook/liman.md)\n黎曼是阮宁的大...\n\n### 临江老街 (Worldbook/laojie.md)\n临江老街是城南一条潮湿的青石巷。"
        assert extract_recalled_paths_from_snapshot(trunc_snap, complete_only=False) == {
            "Worldbook/liman.md",
            "Worldbook/laojie.md",
        }
        assert extract_recalled_paths_from_snapshot(trunc_snap, complete_only=True) == {
            "Worldbook/laojie.md",
        }

        # 5) 滑动冷却窗口去重：第 1 轮完整召回 laojie.md，经过 8 轮其他对话后，第 10 轮允许状态锚点重新补召回
        schema = StateSchema.model_validate(
            {
                "version": 1,
                "fields": [
                    {
                        "key": "location",
                        "label": "当前地点",
                        "type": "text",
                        "default": "临江老街",
                        "visible_to_main": True,
                        "hidden": False,
                    }
                ],
            }
        )
        state_dir = card_dir / "State"
        state_dir.mkdir(parents=True, exist_ok=True)
        (state_dir / "schema.json").write_text(json.dumps(schema.model_dump(), ensure_ascii=False), encoding="utf-8")
        (state_dir / "current.json").write_text(
            json.dumps(build_initial_state_current(schema).model_dump(), ensure_ascii=False),
            encoding="utf-8",
        )
        await repo.create_turn(
            TurnRecord(
                card_id="Card_Recall",
                turn_index=1,
                user_content=[{"type": "text", "text": "去临江老街逛逛"}],
                assistant_content=[{"type": "text", "text": "青石巷飘着桂花味。"}],
                tool_trace=[
                    {
                        "type": "world_recall_snapshot",
                        "content": "### 临江老街 (Worldbook/laojie.md)\n临江老街是城南一条潮湿的青石巷，夜市九点收摊。",
                    }
                ],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="completed",
            )
        )
        # 在冷却窗口内（仅过 1 轮）：代词发言不重复召回 laojie.md
        asm_within = await assemble_main_context(
            repo=repo,
            card=card,
            vfs=vfs,
            card_dir=card_dir,
            global_skills_dir=global_skills,
            current_user_blocks=[{"type": "text", "text": "继续走吧"}],
            recall_dedup_window_turns=8,
        )
        assert "Worldbook/laojie.md" not in extract_recalled_paths_from_snapshot(asm_within.world_recall_text)

        # 再写入 8 轮无召回对话，将第 1 轮推到 8 轮窗口之外 -> 自动重新补召回 laojie.md
        for idx in range(2, 10):
            await repo.create_turn(
                TurnRecord(
                    card_id="Card_Recall",
                    turn_index=idx,
                    user_content=[{"type": "text", "text": f"日常对话第{idx}轮"}],
                    assistant_content=[{"type": "text", "text": f"平静回复第{idx}轮"}],
                    tool_trace=[],
                    pre_turn_commit="a" * 40,
                    post_back_commit="a" * 40,
                    post_turn_commit="a" * 40,
                    status="completed",
                )
            )
        asm_expired = await assemble_main_context(
            repo=repo,
            card=card,
            vfs=vfs,
            card_dir=card_dir,
            global_skills_dir=global_skills,
            current_user_blocks=[{"type": "text", "text": "继续走吧"}],
            recall_dedup_window_turns=8,
        )
        assert "Worldbook/laojie.md" in extract_recalled_paths_from_snapshot(asm_expired.world_recall_text)
    finally:
        await db.close()


# =============================================================================
# 4. 多维触发器、事件冷却门禁与节奏档位协议
# =============================================================================


async def test_state_watchers_cooldown_gate_and_pacing_style_protocol(tmp_path: Path) -> None:
    """验证事件冷却期抑制普通关键词/轮次、状态边沿规则穿透冷却，以及 pacing_style 协议差异化注入。"""
    cfg = TriggerConfig(
        mode="fixed",
        min_turns=3,
        max_turns=3,
        pacing_style="slow_burn",
        min_event_cooldown=3,
        keywords=["高铁", "申海"],
        state_watch_fields=["world_city", "present_characters"],
        watch_rules=[
            StateWatchRule(
                field="cash_balance",
                op="lte",
                value=100,
                hint="玩家手头现金跌破 100 元，可适时安排生计或房租压力",
            )
        ],
    )

    # 1) 事件后第 1 轮（turns_since_event=1 < min_event_cooldown=3）：普通关键词与轮次阈值均被冷却抑制
    dec_cd = evaluate_back_trigger(
        user_text="明天坐高铁去申海看看吧",
        config=cfg,
        turns_since_back=5,
        next_back_threshold=3,
        turns_since_event=1,
        last_state_patches=[],
    )
    assert dec_cd.should_trigger is False
    assert dec_cd.in_cooldown is True
    assert dec_cd.reason == "cooldown"

    # 2) 冷却期内发生关键状态跃迁（world_city 变化）-> 穿透冷却触发并生成 watcher_hint
    dec_watch = evaluate_back_trigger(
        user_text="下车走出站口。",
        config=cfg,
        turns_since_back=0,
        next_back_threshold=3,
        turns_since_event=1,
        last_state_patches=[
            {"key": "world_city", "label": "所在城市", "before": "临江", "after": "申海"}
        ],
    )
    assert dec_watch.should_trigger is True
    assert dec_watch.reason == "state_watch:world_city"
    assert "申海" in dec_watch.watcher_hint

    # 3) 边沿阈值规则：现金从 150 跌到 80（穿越 <=100）立即触发；下轮从 80 跌到 60（早已 <=100）不再重复强触
    dec_edge_hit = evaluate_back_trigger(
        user_text="付完药费。",
        config=cfg,
        turns_since_back=0,
        next_back_threshold=3,
        turns_since_event=1,
        last_state_patches=[
            {"key": "cash_balance", "label": "现金", "before": 150, "after": 80}
        ],
    )
    assert dec_edge_hit.should_trigger is True
    assert dec_edge_hit.reason == "state_rule:cash_balance:lte"
    assert "跌破 100" in dec_edge_hit.watcher_hint

    dec_edge_no_repeat = evaluate_back_trigger(
        user_text="又买了瓶水。",
        config=cfg,
        turns_since_back=0,
        next_back_threshold=3,
        turns_since_event=1,
        last_state_patches=[
            {"key": "cash_balance", "label": "现金", "before": 80, "after": 75}
        ],
    )
    assert dec_edge_no_repeat.should_trigger is False

    # 4) 冷却期满（turns_since_event=3 >= 3）-> 恢复关键词与轮次触发
    dec_after_cd = evaluate_back_trigger(
        user_text="去申海查一下。",
        config=cfg,
        turns_since_back=0,
        next_back_threshold=3,
        turns_since_event=3,
    )
    assert dec_after_cd.should_trigger is True
    assert dec_after_cd.reason == "keyword:申海"

    # 5) pacing_style 协议差异化注入 BackAgent System Prompt
    card_dir = tmp_path / "Card_Style"
    global_skills = tmp_path / "Skills"
    global_skills.mkdir()
    vfs = CardVFS(card_dir=card_dir, global_skills_dir=global_skills, card_id="Card_Style")
    await vfs.ensure_card_workspace_scaffold("阮宁")
    roles = _make_shuangcheng_contract()

    slow_prompt = await build_back_system_prompt(
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=global_skills,
        card_name="双城",
        roles=roles,
        pacing_style="slow_burn",
    )
    fast_prompt = await build_back_system_prompt(
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=global_skills,
        card_name="双城",
        roles=roles,
        pacing_style="fast_paced",
    )
    assert "慢热治愈" in slow_prompt and "冷月" in slow_prompt
    assert "强剧情 / 快节奏" in fast_prompt


# =============================================================================
# 5. 导演压缩摘要 + 排期账本 + STATE_SHIFT 当轮必达 + Rewind 同步回退账本
# =============================================================================


async def test_director_summary_ledger_forced_unlock_and_rewind(tmp_path: Path) -> None:
    """端到端验证：导演接收压缩摘要与排期账本、主机代写 ledger、解封自动剥离并当轮必达、Rewind 同步回退账本。"""
    settings = Settings(workspace_dir=tmp_path / "ws", enable_scheduler=False)
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        call_round = {"back": 0}

        async def _handler(
            provider: ProviderConfig,
            model: ModelConfig,
            context: LLMContext,
            options: StreamOptions,
        ) -> AsyncIterator[StreamEvent]:
            if model.model_name == "director-v1":
                call_round["back"] += 1
                if call_round["back"] == 1:
                    # 第 1 次唤醒（第 1 轮）：VIBE + 写入第 1 版排期账本
                    payload = {
                        "tier": "VIBE",
                        "note": "雨声渐密，楼梯口传来邻居收伞的轻响。",
                        "state_changed": False,
                        "pin_worldbooks": [],
                        "ledger_update": "账本V1：房东催租待机中，计划3轮后推出。",
                    }
                    async for ev in _emit_scripted(provider, model, text=json.dumps(payload, ensure_ascii=False)):
                        yield ev
                    return
                if call_round["back"] == 2:
                    # 第 2 次唤醒（第 2 轮）：先调 unlock_worldbook 解封 lengyue.md
                    tc = ToolCallBlock(
                        id="call_unlock_ly",
                        name="unlock_worldbook",
                        arguments={"filename": "lengyue.md"},
                    )
                    async for ev in _emit_scripted(provider, model, tool_calls=[tc]):
                        yield ev
                    return
                # 第 2 轮工具后给出 STATE_SHIFT + 新版排期账本
                payload = {
                    "tier": "STATE_SHIFT",
                    "note": "支队走廊灯光明亮，冷月合上案卷走上前询问来意。",
                    "state_changed": True,
                    "pin_worldbooks": [],
                    "ledger_update": "账本V2：冷月已正式登场，下一步切入旧案编号核验。",
                }
                async for ev in _emit_scripted(provider, model, text=json.dumps(payload, ensure_ascii=False)):
                    yield ev
                return

            if model.model_name == "state-v1":
                async for ev in _emit_scripted(provider, model, text='{"patches": []}'):
                    yield ev
                return

            # MainAgent
            async for ev in _emit_scripted(provider, model, text="走廊的日光灯微微发白，她抬起头看向你。"):
                yield ev

        driver = _ScriptedDriver(_handler)
        fernet = settings.get_fernet()
        registry = LLMRegistry(fernet=fernet, drivers={"openai-completions": driver})
        ws_manager = WSManager()
        media_worker = MediaWorker(settings=settings, repo=repo, ws_manager=ws_manager, mcp_hub=None)
        script_runner = ScriptRunner(sandbox_home=tmp_path / "sandbox")
        orchestrator = TurnOrchestrator(
            settings=settings,
            repo=repo,
            llm_registry=registry,
            mcp_hub=None,
            media_worker=media_worker,
            ws_manager=ws_manager,
            script_runner=script_runner,
        )

        # 注册模型与槽位
        await repo.upsert_provider(
            ProviderRecord(
                id="mock",
                display_name="Mock",
                api_type="openai-completions",
                base_url="https://mock.local/v1",
                api_key_enc="enc:" + fernet.encrypt(b"sk-test").decode("ascii"),
            )
        )
        for mname, slot in (("actor-v1", "main"), ("director-v1", "back"), ("state-v1", "state")):
            await repo.upsert_model(
                ModelRecord(id=f"mock/{mname}", provider_id="mock", model_name=mname, context_window=64000)
            )
            await repo.upsert_model_slot(
                ModelSlotRecord(scope_id="__global__", slot_name=slot, model_id=f"mock/{mname}")  # type: ignore[arg-type]
            )
        await registry.reload_from_db(db)

        # 准备角色卡
        card_dir = settings.cards_dir / "Card_Ledger"
        vfs = orchestrator.get_card_vfs("Card_Ledger")
        await vfs.ensure_card_workspace_scaffold("阮宁")
        await vfs.write_file(
            AgentRole.ADMIN,
            "card.yaml",
            (
                "id: Card_Ledger\nname: 双城账本测试\n"
                "narrative:\n  mode: third_person_limited\n  viewpoint_character_id: ruanning\n"
                "  player_reference: second_person\n  allow_player_control: false\n  allow_npc_inner_thoughts: false\n"
                "cast:\n  - {id: ruanning, name: 阮宁, role: protagonist}\n"
                "hidden_cast:\n  - {id: lengyue, name: 冷月, role: supporting, worldbook: lengyue.md}\n"
                "player:\n  id: player\n  name: 林泽\n  identity: 丈夫\n"
            ),
        )
        await vfs.write_file(AgentRole.ADMIN, "MainAgentWorkSpace/IDENTITY.md", "阮宁，25岁。")
        await vfs.write_file(
            AgentRole.ADMIN,
            "BackAgentWorkSpace/Worldbook/lengyue.md",
            "---\ntitle: 冷月\nkeywords:\n  - 冷月\n---\n冷月，31岁申海刑侦支队副队长。\n\n## 导演备注\n绝密字段 lengyue_stance 不可剧透。\n",
        )
        await orchestrator.rescan_cards()
        # 注入 1 条历史压缩摘要，验证 BackAgent 能看到它
        await repo.create_compaction_and_mark_turns(
            CompactionRecord(
                card_id="Card_Ledger",
                from_turn_index=0,
                to_turn_index=0,
                summary_text="早期历史：两人在临江城中村熬过了高烧之夜。",
                token_estimate=30,
            )
        )

        # Turn 1：VIBE + 写入账本 V1（即使非 STATE_SHIFT，主机代写的账本也不被回滚误清）
        t1 = await orchestrator.submit_user_turn("Card_Ledger", "外面下雨了吗？", force_director=True)
        assert t1.status == "completed"
        ledger_t1 = load_director_ledger(card_dir)
        assert ledger_t1 is not None and "账本V1" in ledger_t1["note"]

        # Turn 2：STATE_SHIFT 解封 lengyue.md + 更新账本 V2
        t2 = await orchestrator.submit_user_turn("Card_Ledger", "我走进大厅报到。", force_director=True)
        assert t2.status == "completed"
        assert t2.director_tier == "STATE_SHIFT"

        # 校验导演第 2 轮收到了压缩摘要与账本 V1
        back_calls = [c for c in driver.calls if c["model_id"] == "mock/director-v1"]
        second_back_prompt = str(back_calls[1]["messages"][0].content)
        assert "早期历史：两人在临江城中村熬过了高烧之夜" in second_back_prompt
        assert "账本V1：房东催租待机中" in second_back_prompt

        # 校验解封到前台的 lengyue.md 自动剥离了导演备注，且当轮即送达 MainAgent（用户根本没提“冷月”二字！）
        pub_lengyue = (card_dir / "MainAgentWorkSpace" / "Worldbook" / "lengyue.md").read_text(encoding="utf-8")
        assert "冷月，31岁申海刑侦支队副队长" in pub_lengyue
        assert "导演备注" not in pub_lengyue and "lengyue_stance" not in pub_lengyue

        main_calls = [c for c in driver.calls if c["model_id"] == "mock/actor-v1"]
        t2_main_user_msg = str(main_calls[-1]["messages"][-1].content)
        assert "冷月，31岁申海刑侦支队副队长" in t2_main_user_msg

        # 校验账本已推进为 V2
        ledger_t2 = load_director_ledger(card_dir)
        assert ledger_t2 is not None and "账本V2" in ledger_t2["note"]

        # Rewind 回第 1 轮 -> 排期账本随 Git 自动精准回退回 V1，且前台 lengyue.md 消失！
        await orchestrator.rewind_to_turn("Card_Ledger", 1)
        ledger_rewound = load_director_ledger(card_dir)
        assert ledger_rewound is not None and "账本V1" in ledger_rewound["note"]
        assert not (card_dir / "MainAgentWorkSpace" / "Worldbook" / "lengyue.md").exists()
    finally:
        await db.close()


# =============================================================================
# 6. 构建师 read_raw_source 工具与新静态审计防线
# =============================================================================


async def test_architect_read_raw_source_and_new_audit_rules(tmp_path: Path) -> None:
    """验证 read_raw_source 分页查阅超长原卡字段，以及审计拦截前台世界书剧透与高频日常水词。"""
    db = Database(tmp_path / "app.db")
    await db.connect()
    try:
        repo = Repository(db)
        ws = WSManager()
        long_desc = "第一段背景。" * 400 + "【末尾关键秘密】" + "收尾。" * 100
        sess = ArchitectSessionRecord(
            mode="import_st",
            stage=2,
            raw_source={
                "fields": {"name": "测试大卡", "description": long_desc},
                "mvu_state_specs": [{"name": "[initvar]", "content": "A" * 12000}],
                "event_controllers": [{"name": "控制器1", "logic_text": "if (x > 1) getwi('秘密');"}],
                "disabled_worldbook_entries": [],
                "stripped_artifacts": [],
                "extra_fields": [],
            },
            greetings=[{"index": 0, "label": "主开场白", "cleaned_text": "开场正文"}],
        )
        await repo.upsert_architect_session(sess)
        executor = ArchitectToolExecutor(repo=repo, ws_manager=ws)

        # 分页读取超长 description
        res1 = await executor.execute(
            sess.id,
            "read_raw_source",
            {"section": "fields", "key_or_index": "description", "offset": 0, "limit": 1000},
        )
        assert not res1.is_error
        p1 = json.loads(res1.result_text)
        assert p1["total_chars"] == len(long_desc)
        assert p1["returned_chars"] == 1000
        assert p1["has_more"] is True

        res2 = await executor.execute(
            sess.id,
            "read_raw_source",
            {"section": "fields", "key_or_index": "description", "offset": 2000, "limit": 2000},
        )
        p2 = json.loads(res2.result_text)
        assert "【末尾关键秘密】" in p2["content"]
        assert p2["has_more"] is False

        # 验证新增审计：前台世界书剧透 + 高频日常水词进 keywords + 导演词条混写元信息与刷屏主角名
        drafts = [
            ArchitectDraftFileRecord(
                session_id=sess.id,
                rel_path="card.yaml",
                draft_content=(
                    "id: AuditNewTest\nname: 审计测试\n"
                    "narrative:\n  mode: third_person_limited\n  viewpoint_character_id: rn\n"
                    "  player_reference: second_person\n  allow_player_control: false\n  allow_npc_inner_thoughts: false\n"
                    "cast:\n  - {id: rn, name: 阮宁, role: protagonist}\n"
                    "hidden_cast:\n  - {id: ly, name: 冷月, role: supporting}\n"
                    "player:\n  id: player\n  name: 林泽\n  identity: 阮宁丈夫\n"
                    "player_brief: 简短公开前情。\n"
                    "trigger_config:\n  mode: random\n  min_turns: 3\n  max_turns: 5\n"
                    "  keywords: [热水, 做饭, 退烧药, 出门, 明天]\n"
                ),
            ),
            ArchitectDraftFileRecord(session_id=sess.id, rel_path="MainAgentWorkSpace/IDENTITY.md", draft_content="阮宁档案。"),
            ArchitectDraftFileRecord(session_id=sess.id, rel_path="MainAgentWorkSpace/SOUL.md", draft_content="阮宁性格。"),
            ArchitectDraftFileRecord(session_id=sess.id, rel_path="MainAgentWorkSpace/AGENTS.md", draft_content="第三人称限知写阮宁。"),
            ArchitectDraftFileRecord(session_id=sess.id, rel_path="MainAgentWorkSpace/USER.md", draft_content="林泽是丈夫。"),
            ArchitectDraftFileRecord(
                session_id=sess.id,
                rel_path="MainAgentWorkSpace/Worldbook/linze_shell.md",
                draft_content="---\ntitle: 林泽\nkeywords: [林泽]\n---\n真相：林泽是魂穿而来，前世在申海盲巷遇害。\n",
            ),
            ArchitectDraftFileRecord(session_id=sess.id, rel_path="BackAgentWorkSpace/IDENTITY.md", draft_content="导演身份。"),
            ArchitectDraftFileRecord(session_id=sess.id, rel_path="BackAgentWorkSpace/SOUL.md", draft_content="导演美学。"),
            ArchitectDraftFileRecord(session_id=sess.id, rel_path="BackAgentWorkSpace/AGENTS.md", draft_content="导演规程。"),
            ArchitectDraftFileRecord(session_id=sess.id, rel_path="BackAgentWorkSpace/HEARTBEAT.md", draft_content="心跳。"),
            ArchitectDraftFileRecord(session_id=sess.id, rel_path="BackAgentWorkSpace/USER.md", draft_content="偏好未确认。"),
            ArchitectDraftFileRecord(
                session_id=sess.id,
                rel_path="BackAgentWorkSpace/Worldbook/lengyue.md",
                draft_content="---\ntitle: 角色：冷月\nkeywords: [冷月, 阮宁, 林泽]\n---\n冷月在申海查案（本条仅导演可读，关联 State字段 lengyue_stance）。\n",
            ),
        ]
        report = audit_draft_workspace(sess, drafts)
        warnings_joined = "\n".join(report["warnings"])
        assert "高频日常词" in warnings_joined
        assert "高危幕后剧透词" in warnings_joined
        assert "## 导演备注" in warnings_joined
        assert "通用主角/玩家姓名" in warnings_joined
    finally:
        await db.close()


# =============================================================================
# 7. prose_error 第二人称玩家姓名精准放行与直称拦截
# =============================================================================


def test_prose_error_second_person_player_name_precision() -> None:
    """验证第二人称下回忆/所属格/呼喊/署名放行，当前动作主语与直称替代“你”精准拦截。"""
    roles = _make_shuangcheng_contract()

    # 合法放行语境
    assert prose_error("记忆里那个林泽总爱摔酒瓶，眼前这一幕却安静得反常。", roles) is None
    assert prose_error("门外传来房东拍门声，嘴里大声喊着林泽的名字。", roles) is None
    assert prose_error("椅背上搭着林泽的旧衬衫，袖口已经磨毛了。", roles) is None
    assert prose_error("借条最下面写着林泽两个歪斜的字。", roles) is None
    assert prose_error("你不像以前的林泽那样暴躁。", roles) is None

    # 必须拦截的越权直称
    assert prose_error("林泽站起身走过去替她倒水。", roles) is not None
    assert prose_error("阮宁抬头看着林泽，肩膀微微发抖。", roles) is not None


# =============================================================================
# 8. Dreamer 超预算自动带超额反馈精简重试 1 次
# =============================================================================


async def test_dreamer_retries_once_on_over_budget_selection(tmp_path: Path) -> None:
    """验证 Dreamer 首次精选超出 memory_max_chars 时，带超额反馈重试 1 次并成功落盘。"""
    settings = Settings(workspace_dir=tmp_path / "ws", enable_scheduler=False)
    settings.ensure_workspace_layout()
    db = Database(settings.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        roles = _make_shuangcheng_contract()
        await repo.upsert_card(
            CardRecord(id="Card_Dream", name="做梦重试测试", role_contract=roles)
        )
        t1 = await repo.create_turn(
            TurnRecord(
                card_id="Card_Dream",
                turn_index=1,
                user_content=[{"type": "text", "text": "我买了一袋退烧药和小米粥放在桌上。"}],
                assistant_content=[{"type": "text", "text": "阮宁轻声道谢并收好了退烧药，又小心翼翼把保温桶放进柜子。"}],
                pre_turn_commit="a" * 40,
                post_back_commit="a" * 40,
                post_turn_commit="a" * 40,
                status="completed",
                role_snapshot=RoleSnapshot(contract=roles, present_before=["林泽", "阮宁"], present_after=["林泽", "阮宁"]),
            )
        )
        f1 = {
            "turn_index": 1,
            "subject_id": "ruanning",
            "action": "收好退烧药",
            "object_id": "player",
            "participants": ["ruanning", "player"],
            "visibility": "public",
            "kind": "event",
            "fact": "阮宁轻声道谢并收好了退烧药，" + "记录细节" * 15,
            "evidence": "阮宁轻声道谢并收好了退烧药",
        }
        f2 = {
            "turn_index": 1,
            "subject_id": "ruanning",
            "action": "放好保温桶",
            "object_id": "player",
            "participants": ["ruanning", "player"],
            "visibility": "public",
            "kind": "event",
            "fact": "阮宁把保温桶放进柜子。",
            "evidence": "把保温桶放进柜子",
        }
        await repo.store_turn_facts(t1, [f1, f2])

        # 写入每日日志
        card_dir = settings.cards_dir / "Card_Dream"
        vfs = CardVFS(card_dir=card_dir, global_skills_dir=settings.global_skills_dir, card_id="Card_Dream", repo=repo)
        await vfs.ensure_card_workspace_scaffold("阮宁")
        from app.workers.facts import MemoryFact

        m1 = MemoryFact.model_validate(f1).markdown()
        m2 = MemoryFact.model_validate(f2).markdown()
        await vfs.write_file(
            AgentRole.SHADOW_MEMORY_EXTRACTOR,
            "MainAgentWorkSpace/Memories/daily/2026-12-20.md",
            f"# 2026-12-20 每日增量记忆\n\n### Turn #1\n{m1}\n{m2}\n",
        )

        # 模拟 LLM：首次返回 [1, 2]（超 120 字预算），收到超预算重试反馈后返回 [2]（合规）
        attempts = {"count": 0}
        seen_feedback = {"flag": False}

        async def _handler(
            provider: ProviderConfig,
            model: ModelConfig,
            context: LLMContext,
            options: StreamOptions,
        ) -> AsyncIterator[StreamEvent]:
            attempts["count"] += 1
            prompt_text = str(context.messages[0].content)
            if "超预算重试要求" in prompt_text:
                seen_feedback["flag"] = True
                res = {"keep_ids": [2], "summary": "精简后仅保留核心条目", "conflicts_resolved": [], "expired_items": []}
            else:
                res = {"keep_ids": [1, 2], "summary": "保留两条", "conflicts_resolved": [], "expired_items": []}
            async for ev in _emit_scripted(provider, model, text=json.dumps(res, ensure_ascii=False)):
                yield ev

        driver = _ScriptedDriver(_handler)
        fernet = settings.get_fernet()
        registry = LLMRegistry(fernet=fernet, drivers={"openai-completions": driver})
        await repo.upsert_provider(
            ProviderRecord(
                id="mock",
                display_name="Mock",
                api_type="openai-completions",
                base_url="https://mock.local/v1",
                api_key_enc="enc:" + fernet.encrypt(b"sk-test").decode("ascii"),
            )
        )
        await repo.upsert_model(
            ModelRecord(id="mock/mem-v1", provider_id="mock", model_name="mem-v1", context_window=32000)
        )
        await repo.upsert_model_slot(
            ModelSlotRecord(scope_id="__global__", slot_name="memory", model_id="mock/mem-v1")
        )
        await registry.reload_from_db(db)

        ws_manager = WSManager()
        media_worker = MediaWorker(settings=settings, repo=repo, ws_manager=ws_manager, mcp_hub=None)
        script_runner = ScriptRunner(sandbox_home=tmp_path / "sandbox")
        orchestrator = TurnOrchestrator(
            settings=settings,
            repo=repo,
            llm_registry=registry,
            mcp_hub=None,
            media_worker=media_worker,
            ws_manager=ws_manager,
            script_runner=script_runner,
        )
        await orchestrator.get_git_tracker("Card_Dream").ensure_repo()

        dreamer = MemoryDreamer(
            settings=settings,
            repo=repo,
            llm_registry=registry,
            runtime=orchestrator,
            ws_manager=ws_manager,
            memory_max_chars=120,
            user_max_chars=200,
        )
        result = await dreamer.run_dream("Card_Dream", manual=True)
        assert result["status"] == "completed"
        assert result["rejected"] is False
        assert attempts["count"] == 2
        assert seen_feedback["flag"] is True
        assert "MainAgentWorkSpace/Memories/MEMORY.md" in result["written_files"]
    finally:
        await db.close()
