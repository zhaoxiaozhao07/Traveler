"""数据库初始化、WAL/FTS5、全表 CRUD 与回退事务单元测试。"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from app.db.database import Database
from app.db.models import (
    CardRecord,
    CompactionRecord,
    MediaAssetRecord,
    ModelRecord,
    ModelSlotRecord,
    ProviderRecord,
    ScheduledJobRecord,
    TurnRecord,
    new_uuid7,
)
from app.db.repositories import Repository
from tests.factories import make_role_contract


@pytest.fixture
async def repo(tmp_path: Path):
    """创建隔离的临时 SQLite 数据库与 Repository 实例。"""
    db = Database(tmp_path / "app.db")
    await db.connect()
    try:
        yield Repository(db)
    finally:
        await db.close()


async def test_wal_mode_foreign_keys_and_tables(repo: Repository) -> None:
    """验证 WAL 模式、外键开启以及规格书全部 10 张表初始化完成。"""
    mode_row = await repo.db.fetchone("PRAGMA journal_mode;")
    assert mode_row is not None and str(mode_row[0]).lower() == "wal"

    fk_row = await repo.db.fetchone("PRAGMA foreign_keys;")
    assert fk_row is not None and int(fk_row[0]) == 1

    tables = await repo.db.fetchall("SELECT name FROM sqlite_master WHERE type='table'")
    names = {r["name"] for r in tables}
    expected = {
        "providers",
        "models",
        "model_slots",
        "cards",
        "turns",
        "compactions",
        "scheduled_jobs",
        "media_assets",
        "fts_docs",
        "sync_events",
    }
    assert expected.issubset(names)


async def test_uuid7_monotonic_ordering() -> None:
    """验证 UUIDv7 在不同毫秒下保持字典序递增。"""
    u1 = new_uuid7()
    await asyncio.sleep(0.003)
    u2 = new_uuid7()
    assert len(u1) == 36
    assert u1[14] == "7"
    assert u2 > u1


async def test_providers_models_slots_and_fallback(repo: Repository) -> None:
    """验证供应商/模型 CRUD、槽位单卡覆写与 __global__ 回退，以及级联删除。"""
    p = await repo.upsert_provider(
        ProviderRecord(
            id="openai",
            display_name="OpenAI",
            api_type="openai-completions",
            base_url="https://api.openai.com/v1",
            api_key_enc="env:OPENAI_API_KEY",
            compat_json={"supports_developer_role": True},
        )
    )
    assert p.id == "openai"

    m1 = await repo.upsert_model(
        ModelRecord(
            id="openai/gpt-4o",
            provider_id="openai",
            model_name="gpt-4o",
            context_window=128000,
            supports_vision=True,
        )
    )
    m2 = await repo.upsert_model(
        ModelRecord(
            id="openai/gpt-4o-mini",
            provider_id="openai",
            model_name="gpt-4o-mini",
            context_window=128000,
        )
    )
    assert len(await repo.list_models(provider_id="openai")) == 2

    await repo.upsert_model_slot(
        ModelSlotRecord(scope_id="__global__", slot_name="main", model_id=m1.id, temperature=0.7)
    )
    await repo.upsert_model_slot(
        ModelSlotRecord(scope_id="Card_001", slot_name="main", model_id=m2.id, temperature=0.9)
    )

    # 单卡覆写优先
    resolved_card = await repo.resolve_model_slot("Card_001", "main")
    assert resolved_card is not None and resolved_card.model_id == m2.id

    # 未配置覆写的卡片回退全局
    resolved_other = await repo.resolve_model_slot("Card_999", "main")
    assert resolved_other is not None and resolved_other.model_id == m1.id

    # 清除槽位后删除 provider 应级联删除 models
    await repo.delete_model_slot("__global__", "main")
    await repo.delete_model_slot("Card_001", "main")
    assert await repo.delete_provider("openai") is True
    assert await repo.list_models() == []


async def test_turns_compaction_and_rewind_consistency(repo: Repository) -> None:
    """验证轮次递增、压缩归档以及 Rewind 时失效压缩的原子回滚与轮次解封。"""
    card = await repo.upsert_card(CardRecord(id="Card_001", name="艾琳", role_contract=make_role_contract("艾琳")))
    assert card.prefix_dirty is True

    updated = await repo.save_frozen_system_prompt("Card_001", "Frozen prompt v1")
    assert updated is not None
    assert updated.frozen_prompt_version == 1
    assert updated.prefix_dirty is False

    # 写入 5 轮对话
    for idx in range(1, 6):
        assert await repo.get_next_turn_index("Card_001") == idx
        await repo.create_turn(
            TurnRecord(
                card_id="Card_001",
                turn_index=idx,
                user_content=[{"type": "text", "text": f"用户消息 {idx}"}],
                assistant_content=[{"type": "text", "text": f"角色回复 {idx}"}],
                pre_turn_commit=f"pre_{idx}",
                post_back_commit=f"back_{idx}",
                post_turn_commit=f"post_{idx}",
                status="completed",
            )
        )

    # 折叠第 1~3 轮
    await repo.create_compaction_and_mark_turns(
        CompactionRecord(
            card_id="Card_001",
            from_turn_index=1,
            to_turn_index=3,
            summary_text="前3轮摘要",
            token_estimate=120,
        )
    )
    active = await repo.list_active_turns("Card_001")
    assert [t.turn_index for t in active] == [4, 5]

    # 回退到第 2 轮：应删掉第 3~5 轮、删掉覆盖到 3 的压缩摘要，并将 1~2 轮恢复为活跃未压缩
    deleted = await repo.rewind_turns_and_compactions("Card_001", target_turn_index=2)
    assert deleted == 3
    assert await repo.list_compactions("Card_001") == []

    active_after = await repo.list_active_turns("Card_001")
    assert [t.turn_index for t in active_after] == [1, 2]

    card_after = await repo.get_card("Card_001")
    assert card_after is not None and card_after.prefix_dirty is True


async def test_fts5_trigram_chinese_and_short_query_fallback(repo: Repository) -> None:
    """验证 FTS5 trigram 中文模糊检索、短词降级匹配、作用域隔离与增量更新删除。"""
    await repo.upsert_fts_doc(
        card_id="Card_001",
        scope="main_worldbook",
        rel_path="Worldbook/clocktower.md",
        title="银钟塔传说",
        keywords="钟塔,午夜,怀表",
        content="传说在暴雨倾盆的午夜，银钟塔顶层的古老怀表会逆向转动。",
    )
    await repo.upsert_fts_doc(
        card_id="Card_001",
        scope="back_worldbook",
        rel_path="Worldbook/secret.md",
        title="幕后隐藏真相",
        keywords="银钟塔,幕后",
        content="银钟塔真正的主人是时间观测局。",
    )

    # 中文长词走 FTS5 trigram，且作用域严格隔离（MainAgent 搜不到 back_worldbook）
    hits = await repo.search_fts_docs("Card_001", "银钟塔 怀表", scopes=["main_worldbook"])
    assert len(hits) == 1
    assert hits[0].rel_path == "Worldbook/clocktower.md"

    # 仅 2 字中文短词降级 LIKE，仍可稳定命中
    short_hits = await repo.search_fts_docs("Card_001", "午夜", scopes=["main_worldbook"])
    assert len(short_hits) == 1
    assert short_hits[0].title == "银钟塔传说"

    # 带特殊 FTS5 符号的输入不应抛语法错误
    safe_hits = await repo.search_fts_docs("Card_001", '"""银钟塔* AND (NOT)??', scopes=["main_worldbook"])
    assert len(safe_hits) == 1

    # 增量覆写更新与删除
    await repo.upsert_fts_doc(
        card_id="Card_001",
        scope="main_worldbook",
        rel_path="Worldbook/clocktower.md",
        title="新标题",
        keywords="灯塔",
        content="已替换为海岸灯塔设定。",
    )
    assert await repo.search_fts_docs("Card_001", "古老怀表", scopes=["main_worldbook"]) == []
    assert len(await repo.search_fts_docs("Card_001", "海岸灯塔", scopes=["main_worldbook"])) == 1

    await repo.delete_fts_doc(
        card_id="Card_001", scope="main_worldbook", rel_path="Worldbook/clocktower.md"
    )
    assert await repo.search_fts_docs("Card_001", "海岸灯塔", scopes=["main_worldbook"]) == []


async def test_fts5_two_char_chinese_entity_and_boundary_safety(repo: Repository) -> None:
    """验证连续无空格中文长句中的二字实体词精准召回、作用域隔离、单字防误触与英文词边界安全。"""
    await repo.upsert_fts_doc(
        card_id="Card_Entity",
        scope="main_worldbook",
        rel_path="Worldbook/温酒.md",
        title="温酒",
        keywords="温酒,小酒",
        content="隔壁单元爱看书的初三女生。",
    )
    await repo.upsert_fts_doc(
        card_id="Card_Entity",
        scope="back_worldbook",
        rel_path="Worldbook/温酒_私密信息.md",
        title="温酒",
        keywords="温酒,私密",
        content="仅导演可见的温酒隐藏设定，严禁泄露给演员。",
    )
    await repo.upsert_fts_doc(
        card_id="Card_Entity",
        scope="main_worldbook",
        rel_path="Worldbook/张晨.md",
        title="张晨",
        keywords="张晨,室友",
        content="计算机系室友兼创业合伙人。",
    )
    await repo.upsert_fts_doc(
        card_id="Card_Entity",
        scope="main_worldbook",
        rel_path="Worldbook/江海大学.md",
        title="江海大学",
        keywords="江海大学,大学城",
        content="位于城南大学城的综合性高校。",
    )
    # 干扰词条：仅含单字关键词与酒馆卡残留空引号
    await repo.upsert_fts_doc(
        card_id="Card_Entity",
        scope="main_worldbook",
        rel_path="Worldbook/noise_single.md",
        title="x",
        keywords='家,"",她',
        content="不应被普通句子误触发的单字干扰词条。",
    )
    # 英文短关键词词条：验证单词边界防护
    await repo.upsert_fts_doc(
        card_id="Card_Entity",
        scope="main_worldbook",
        rel_path="Worldbook/ai_term.md",
        title="人工智能模块",
        keywords="AI",
        content="关于 AI 助手的技术文档。",
    )

    # 1. 连续无空格中文长句同时精准命中二字人名与四字地名，且不泄露 back_worldbook，也不误触单字干扰项
    hits = await repo.search_fts_docs(
        "Card_Entity",
        "我推门去问温酒和张晨在江海大学门口等谁回家",
        scopes=["main_worldbook"],
        limit=6,
    )
    hit_paths = {h.rel_path for h in hits}
    assert "Worldbook/温酒.md" in hit_paths
    assert "Worldbook/张晨.md" in hit_paths
    assert "Worldbook/江海大学.md" in hit_paths
    assert "Worldbook/温酒_私密信息.md" not in hit_paths
    assert "Worldbook/noise_single.md" not in hit_paths

    # 2. 纯英文短词边界保护："wait" / "said" 不应误命中 keywords="AI"，独立词 "AI" 应精准命中
    no_false_hits = await repo.search_fts_docs(
        "Card_Entity",
        "They said wait for five minutes",
        scopes=["main_worldbook"],
        limit=6,
    )
    assert all(h.rel_path != "Worldbook/ai_term.md" for h in no_false_hits)

    exact_en_hits = await repo.search_fts_docs(
        "Card_Entity",
        "Ask the AI assistant for help",
        scopes=["main_worldbook"],
        limit=6,
    )
    assert any(h.rel_path == "Worldbook/ai_term.md" for h in exact_en_hits)


async def test_scheduled_jobs_media_and_sync_events(repo: Repository) -> None:
    """验证调度任务到期抢占/取消/恢复、多媒体冷却统计与离线同步事件顺序补拉。"""
    await repo.upsert_card(CardRecord(id="Card_001", name="林夕", role_contract=make_role_contract("林夕")))

    j1 = await repo.create_job(
        ScheduledJobRecord(card_id="Card_001", job_type="heartbeat", run_at=1000)
    )
    j2 = await repo.create_job(
        ScheduledJobRecord(card_id="Card_001", job_type="memory_extract", run_at=2000)
    )

    due = await repo.claim_due_jobs(now_epoch=1500)
    assert [j.id for j in due] == [j1.id]
    assert due[0].status == "running"

    # 二次抢占不应重复领取已 running 的任务
    assert await repo.claim_due_jobs(now_epoch=1500) == []

    # 模拟重启恢复 running -> pending
    recovered = await repo.recover_stale_running_jobs()
    assert recovered == 1

    cancelled = await repo.cancel_pending_jobs("Card_001", job_types=["heartbeat"])
    assert cancelled == 1
    assert (await repo.get_job(j1.id)).status == "cancelled"
    assert (await repo.get_job(j2.id)).status == "pending"

    # 多媒体记录与更新
    media = await repo.create_media_asset(
        MediaAssetRecord(
            card_id="Card_001",
            mime_type="image/png",
            rel_path="Card_001/202612/img1.png",
            prompt_used="雨夜咖啡馆",
            status="pending",
            created_at=1000,
        )
    )
    updated_media = await repo.update_media_asset(media.id, status="ready")
    assert updated_media is not None and updated_media.status == "ready"
    latest = await repo.get_latest_generated_media("Card_001")
    assert latest is not None and latest.id == media.id

    # Sync events 严格递增补拉
    e1 = await repo.append_sync_event(card_id="Card_001", event_type="turn_completed", payload={"t": 1})
    e2 = await repo.append_sync_event(card_id="Card_001", event_type="media_ready", payload={"m": media.id})
    assert e2.seq_id > e1.seq_id
    delta = await repo.list_sync_events(after_seq=e1.seq_id)
    assert len(delta) == 1 and delta[0].seq_id == e2.seq_id
