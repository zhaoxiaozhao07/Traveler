"""上下文装配器（Frozen Prefix 保活、FTS5 召回与尾部 XML 注入）单元测试。"""

from __future__ import annotations

from pathlib import Path

from app.db.database import Database
from app.db.models import CardRecord, CompactionRecord, TurnRecord
from app.db.repositories import Repository
from app.engine.context_assembler import (
    assemble_main_context,
    ensure_frozen_system_prompt,
    estimate_tokens,
    format_user_turn_xml,
    recall_main_worldbook,
)
from app.sandbox.vfs import AgentRole, CardVFS


async def test_frozen_prefix_cache_stability_and_xml_assembly(tmp_path: Path) -> None:
    """验证 Frozen Prefix 不因 prefix_dirty 热刷、FTS5 仅查 main_worldbook 以及 retain_director_notes 开关。"""
    db = Database(tmp_path / "app.db")
    await db.connect()
    repo = Repository(db)

    global_skills = tmp_path / "Skills"
    global_skills.mkdir()
    card_dir = tmp_path / "CharacterCards" / "Card_001"
    vfs = CardVFS(card_dir=card_dir, global_skills_dir=global_skills, card_id="Card_001", repo=repo)
    await vfs.ensure_card_workspace_scaffold("艾琳")

    await vfs.write_file(AgentRole.MAIN, "IDENTITY.md", "我是银钟塔守望者艾琳。")
    await vfs.write_file(AgentRole.MAIN, "SOUL.md", "温柔而克制。")
    await vfs.write_file(
        AgentRole.MAIN,
        "Worldbook/clock.md",
        "# 银钟塔\n午夜钟声响起时，时间会在雨幕中停滞三秒。",
    )
    await vfs.write_file(
        AgentRole.BACK,
        "BackAgentWorkSpace/Worldbook/hidden.md",
        "# 银钟塔终极秘密\n不可剧透给演员：主角其实是时间观测员。",
    )

    card = await repo.upsert_card(CardRecord(id="Card_001", name="艾琳", retain_director_notes=True))

    # 首次装配自动冻结 Frozen System Prompt
    assembled1 = await assemble_main_context(
        repo=repo,
        card=card,
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=global_skills,
        current_user_blocks=[{"type": "text", "text": "带我去看看银钟塔吧"}],
        director_note="营造细雨敲打青石板的氛围。",
    )
    frozen_v1 = assembled1.frozen_system_prompt
    assert "银钟塔守望者艾琳" in frozen_v1
    # FTS5 只应召回 main_worldbook，绝不能泄露 back_worldbook 秘密
    assert "午夜钟声响起" in assembled1.world_recall_text
    assert "不可剧透给演员" not in assembled1.world_recall_text

    last_user = assembled1.llm_context.messages[-1]
    assert last_user.role == "user"
    assert isinstance(last_user.content, str)
    assert '<world_recall visibility="internal">' in last_user.content
    assert '<director_note visibility="internal">' in last_user.content
    assert "<user_input>\n带我去看看银钟塔吧\n</user_input>" in last_user.content

    # 模拟 STATE_SHIFT 改写了磁盘并置 prefix_dirty=1，普通对话仍必须逐字节复用 frozen_v1
    await vfs.write_file(AgentRole.MAIN, "SOUL.md", "觉醒了全新记忆。")
    await repo.mark_prefix_dirty("Card_001")
    card_dirty = await repo.get_card("Card_001")
    assert card_dirty is not None and card_dirty.prefix_dirty is True

    prompt_still_frozen, _ = await ensure_frozen_system_prompt(
        repo=repo,
        card=card_dirty,
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=global_skills,
        force_rebuild=False,
    )
    assert prompt_still_frozen == frozen_v1

    # 写入第 1 轮历史（含 world_recall 快照与 director_note）+ 压缩摘要，验证历史重放开关
    await repo.create_compaction_and_mark_turns(
        CompactionRecord(
            card_id="Card_001",
            from_turn_index=0,
            to_turn_index=0,
            summary_text="初次相遇摘要",
            token_estimate=20,
        )
    )
    await repo.create_turn(
        TurnRecord(
            card_id="Card_001",
            turn_index=1,
            user_content=[{"type": "text", "text": "上一轮发言"}],
            director_tier="VIBE",
            director_note="上一轮导演建议",
            assistant_content=[{"type": "text", "text": "上一轮角色回复"}],
            tool_trace=[{"type": "world_recall_snapshot", "content": "上一轮世界书快照"}],
            pre_turn_commit="a" * 40,
            post_back_commit="a" * 40,
            post_turn_commit="a" * 40,
            status="completed",
            model_used_main="openai/gpt-4o",
        )
    )

    # retain_director_notes=True：历史轮次完整保留上次快照与导演建议
    assembled2 = await assemble_main_context(
        repo=repo,
        card=card_dirty,
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=global_skills,
        current_user_blocks=[{"type": "text", "text": "继续聊天"}],
    )
    # messages: [summary_u, summary_a, turn1_u, turn1_a, curr_u]
    hist_user_msg = assembled2.llm_context.messages[2]
    assert "上一轮世界书快照" in str(hist_user_msg.content)
    assert "上一轮导演建议" in str(hist_user_msg.content)

    # retain_director_notes=False：历史轮次剥离内部标签
    card_strip = await repo.update_card_fields("Card_001", retain_director_notes=False)
    assert card_strip is not None
    assembled3 = await assemble_main_context(
        repo=repo,
        card=card_strip,
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=global_skills,
        current_user_blocks=[{"type": "text", "text": "继续聊天"}],
        force_rebuild_prefix=True,
    )
    assert "觉醒了全新记忆" in assembled3.frozen_system_prompt
    hist_user_stripped = assembled3.llm_context.messages[2]
    assert "上一轮导演建议" not in str(hist_user_stripped.content)
    assert "上一轮世界书快照" not in str(hist_user_stripped.content)
    assert "<user_input>\n上一轮发言\n</user_input>" in str(hist_user_stripped.content)

    await db.close()


async def test_worldbook_recall_token_budget_and_xml_omission(tmp_path: Path) -> None:
    """验证 FTS5 召回严格遵守 max_tokens 上限，以及无召回/PASS 时省略空标签。"""
    xml_plain = format_user_turn_xml("去看电影", world_recall="", director_note=None)
    assert xml_plain == "<user_input>\n去看电影\n</user_input>"

    db = Database(tmp_path / "app.db")
    await db.connect()
    repo = Repository(db)
    await repo.upsert_fts_doc(
        card_id="Card_001",
        scope="main_worldbook",
        rel_path="Worldbook/long.md",
        title="超长设定",
        keywords="古堡",
        content="古堡历史记录。" * 1000,
    )
    recalled = await recall_main_worldbook(
        repo=repo,
        card_id="Card_001",
        query_text="古堡历史",
        max_tokens=200,
    )
    assert recalled
    assert estimate_tokens(recalled) <= 200
    await db.close()
