"""构建师四大防线（机制护栏、跨文件确定性审计、merged_delete 防误删、阶段 4 独立 Critic 复核）测试。"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest

from app.architect.service import ArchitectService
from app.architect.tools import ArchitectToolExecutor, audit_draft_workspace
from app.config import Settings
from app.db.database import Database
from app.db.models import ArchitectDraftFileRecord, ArchitectSessionRecord
from app.db.repositories import Repository
from app.engine.orchestrator import TurnOrchestrator
from app.llm.providers.base import BaseDriver
from app.llm.registry import GLOBAL_SCOPE_ID, LLMRegistry
from app.llm.types import (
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
    TextDeltaEvent,
    TextEndEvent,
    TextStartEvent,
    Usage,
)
from app.sandbox.mcp_hub import MCPHub
from app.sandbox.script_runner import ScriptRunner
from app.transport.ws_manager import WSManager
from app.workers.media_worker import MediaWorker


def _make_base_session_and_clean_drafts() -> tuple[ArchitectSessionRecord, list[ArchitectDraftFileRecord]]:
    session = ArchitectSessionRecord(
        id="sess-guardrails",
        mode="import_st",
        stage=4,
        status="drafting",
        raw_source={
            "fields": {
                "name": "测试双城卡",
                "description": "主角阮宁，严重PTSD，遇到激烈场面会抓衣角躲身后流泪。",
                "system_prompt": "1. 严格慢热；2. 反派逐一错峰登场。",
            }
        },
        selected_greeting="雨敲在窗上。阮宁低着头，不敢看你。",
    )
    schema = {
        "version": 1,
        "groups": [{"id": "scene", "label": "场景"}],
        "fields": [
            {
                "key": "present_characters",
                "label": "在场",
                "type": "tags",
                "group": "scene",
                "default": ["林泽", "阮宁"],
                "pinned": True,
                "hidden": False,
                "visible_to_main": True,
                "update_rule": "当前场景内的在场人物姓名。",
            },
            {
                "key": "liman_stance",
                "label": "黎曼立场",
                "type": "text",
                "group": "scene",
                "owner_id": "liman",
                "default": "未登场",
                "pinned": False,
                "hidden": True,
                "visible_to_main": True,
                "update_rule": "取值：未登场 / 敌对 / 同盟。",
            },
            {
                "key": "shenhai_case_stage",
                "label": "案件进度",
                "type": "text",
                "group": "scene",
                "default": "未触及",
                "pinned": False,
                "hidden": True,
                "visible_to_main": False,
                "update_rule": "取值：未触及 / 见过新闻 / 锁定真凶。",
            },
        ],
    }
    current = {
        "values": {
            "present_characters": ["林泽", "阮宁"],
            "liman_stance": "未登场",
            "shenhai_case_stage": "未触及",
        },
        "last_turn_index": 0,
        "last_patches": [],
    }
    card_yaml = (
        "id: ShuangchengTest\n"
        "name: 测试双城卡\n"
        "narrative:\n"
        "  mode: third_person_limited\n"
        "  viewpoint_character_id: ruanning\n"
        "  player_reference: second_person\n"
        "  allow_player_control: false\n"
        "  allow_npc_inner_thoughts: false\n"
        "cast:\n"
        "  - id: ruanning\n"
        "    name: 阮宁\n"
        "    role: protagonist\n"
        "  - id: liman\n"
        "    name: 黎曼\n"
        "    role: supporting\n"
        "    worldbook: 角色：黎曼.md\n"
        "hidden_cast:\n"
        "  - id: lengyue\n"
        "    name: 冷月\n"
        "    role: supporting\n"
        "    worldbook: 角色：冷月.md\n"
        "player:\n"
        "  id: player\n"
        "  name: 林泽\n"
        "  identity: 阮宁的丈夫，城中村住户\n"
        "player_brief: |\n"
        "  ### 你的来历与处境\n"
        "  你在申海市遇害后魂穿至半小时高铁外的津港市，接管了林泽的躯壳。目前失业断粮，仅剩几十元现金。\n"
        "  ### 已知人物\n"
        "  - 阮宁：你的妻子，长期受林泽家暴而极度恐惧。\n"
        "  - 黎曼：阮宁的闺蜜，对林泽极为敌视。\n"
        "initial_greeting: 雨敲在窗上。阮宁低着头，不敢看你。\n"
        "state_config:\n"
        "  enabled: true\n"
    )
    files = {
        "card.yaml": card_yaml,
        "MainAgentWorkSpace/IDENTITY.md": "# 阮宁\n阮宁，25 岁，林泽的妻子。",
        "MainAgentWorkSpace/SOUL.md": "# 灵魂\n阮宁怯懦且共情能力极强。",
        "MainAgentWorkSpace/AGENTS.md": "# 演出纪律\n本 Agent 以第三人称限知写阮宁，按需调用授权工具。",
        "MainAgentWorkSpace/USER.md": "# 阮宁眼中的林泽\n林泽是阮宁的丈夫。",
        "MainAgentWorkSpace/Worldbook/角色：黎曼.md": "---\ntitle: 角色：黎曼\nkeywords:\n- 黎曼\n- 闺蜜\n---\n黎曼是阮宁的闺蜜，对林泽保持警惕。",
        "BackAgentWorkSpace/IDENTITY.md": "# 导演\n本 Agent 是幕后导演，不直接修改 State 文件。",
        "BackAgentWorkSpace/SOUL.md": "# 美学\n克制留白。",
        "BackAgentWorkSpace/AGENTS.md": (
            "# 导演规程\n"
            "- 严禁把机密档案或凶手视角写进 `VIBE` note。\n"
            "- 本 Agent 不直接修改 State，由 StateAgent 自动结算。\n"
            "- 当 `shenhai_case_stage` 为见过新闻时，调用 `unlock_worldbook('角色：冷月.md')` 解封。\n"
        ),
        "BackAgentWorkSpace/HEARTBEAT.md": "# 心跳\n安静日常时才发问候。",
        "BackAgentWorkSpace/USER.md": "# 玩家画像\n真实玩家偏好：尚未确认。剧中玩家为魂穿者。",
        "BackAgentWorkSpace/Worldbook/角色：冷月.md": "---\ntitle: 角色：冷月\nkeywords:\n- 冷月\n- 刑侦队长\n---\n冷月负责调查悬案，当前阶段看 `shenhai_case_stage`。",
        "State/schema.json": json.dumps(schema, ensure_ascii=False, indent=2),
        "State/current.json": json.dumps(current, ensure_ascii=False, indent=2),
    }
    drafts = [
        ArchitectDraftFileRecord(
            session_id=session.id,
            rel_path=path,
            draft_content=content,
            source_type="ai_supplemented",
        )
        for path, content in files.items()
    ]
    return session, drafts


def test_audit_passes_clean_workspace_without_false_positives() -> None:
    """验证规范干净的草稿（含明确禁止条款）在增强审计下 0 Errors / 0 Warnings。"""
    session, drafts = _make_base_session_and_clean_drafts()
    res = audit_draft_workspace(session, drafts)
    assert res["errors"] == []
    assert res["warnings"] == []


def test_audit_catches_all_cross_file_and_spoiler_defects() -> None:
    """验证 6 项新增确定性跨文件审计能精准拦截这次实战中暴露的全部缺陷。"""
    session, drafts = _make_base_session_and_clean_drafts()
    by_path = {d.rel_path: d for d in drafts}

    # 1. 注入 card.yaml 非 ASCII id + player.identity 魂穿剧透
    by_path["card.yaml"] = by_path["card.yaml"].model_copy(
        update={
            "draft_content": by_path["card.yaml"]
            .draft_content.replace("id: ShuangchengTest", "id: 裂痕与微光_测试")
            .replace(
                "identity: 阮宁的丈夫，城中村住户",
                "identity: 占据林泽躯壳的魂穿者，前世遇害",
            )
        }
    )
    # 2. 前台世界书残留第四面墙剧透词「原主」
    by_path["MainAgentWorkSpace/Worldbook/角色：黎曼.md"] = by_path[
        "MainAgentWorkSpace/Worldbook/角色：黎曼.md"
    ].model_copy(
        update={
            "draft_content": "---\ntitle: 角色：黎曼\nkeywords:\n- 黎曼\n---\n黎曼非常讨厌原主林泽。"
        }
    )
    # 3. Back 世界书引用不存在的 State 字段 lengyue_stance
    by_path["BackAgentWorkSpace/Worldbook/角色：冷月.md"] = by_path[
        "BackAgentWorkSpace/Worldbook/角色：冷月.md"
    ].model_copy(
        update={
            "draft_content": "---\ntitle: 角色：冷月\nkeywords:\n- 冷月\n---\n当 `lengyue_stance` 未达同盟时不可读。"
        }
    )
    # 4. Back/AGENTS.md 引用不存在的解封文件 + 误把机密档案写进 VIBE + 误写同步更新 State
    by_path["BackAgentWorkSpace/AGENTS.md"] = by_path[
        "BackAgentWorkSpace/AGENTS.md"
    ].model_copy(
        update={
            "draft_content": (
                "# 导演规程\n"
                "- 触发时调用 `unlock_worldbook('不存在的词条.md')` 解封。\n"
                "- 机密档案每 4 轮随 `VIBE` 输出。\n"
                "- 解封后须同步更新 State 中的在场人物。\n"
            )
        }
    )
    # 5. State 枚举字段 default 带括号备注不匹配枚举列表
    schema_obj = json.loads(by_path["State/schema.json"].draft_content)
    schema_obj["fields"][1]["default"] = "未登场（手里压着离婚协议）"
    by_path["State/schema.json"] = by_path["State/schema.json"].model_copy(
        update={"draft_content": json.dumps(schema_obj, ensure_ascii=False)}
    )
    curr_obj = json.loads(by_path["State/current.json"].draft_content)
    curr_obj["values"]["liman_stance"] = "未登场（手里压着离婚协议）"
    by_path["State/current.json"] = by_path["State/current.json"].model_copy(
        update={"draft_content": json.dumps(curr_obj, ensure_ascii=False)}
    )

    res = audit_draft_workspace(session, list(by_path.values()))
    all_errors = "\n".join(res["errors"])
    all_warnings = "\n".join(res["warnings"])

    assert "不存在的词条.md" in all_errors
    assert "lengyue_stance" in all_warnings
    assert "liman_stance" in all_warnings
    assert "原主" in all_warnings
    assert "player.identity" in all_warnings
    assert "非 ASCII" in all_warnings
    assert "VIBE/note" in all_warnings
    assert "BackAgent 无权修改 State" in all_warnings


@pytest.mark.asyncio
async def test_merged_delete_protects_independent_main_worldbook_copy(tmp_path: Path) -> None:
    """验证防线三：merged_delete 清理旧 Back 原件时不会静默误删独立编写的 Main 副本。"""
    db = Database(tmp_path / "test.db")
    await db.connect()
    try:
        repo = Repository(db)
        sess = ArchitectSessionRecord(id="sess-wb", mode="import_st", stage=3, status="drafting")
        await repo.upsert_architect_session(sess)
        # Back 旧原件 + Main 独立净化版（内容不同）
        await repo.upsert_architect_draft_file(
            ArchitectDraftFileRecord(
                session_id=sess.id,
                rel_path="BackAgentWorkSpace/Worldbook/地点：津港市.md",
                draft_content="---\ntitle: 地点：津港市\n---\n旧原件含 {{user}}",
                source_type="converted",
            )
        )
        await repo.upsert_architect_draft_file(
            ArchitectDraftFileRecord(
                session_id=sess.id,
                rel_path="MainAgentWorkSpace/Worldbook/地点：津港市.md",
                draft_content="---\ntitle: 地点：津港市\nkeywords:\n- 津港市\n---\n独立净化的前台版本",
                source_type="ai_supplemented",
            )
        )
        # 内容完全一致的词条则允许双删
        same_md = "---\ntitle: 规则：天气\n---\n完全相同的常驻规则"
        await repo.upsert_architect_draft_file(
            ArchitectDraftFileRecord(
                session_id=sess.id,
                rel_path="BackAgentWorkSpace/Worldbook/规则：天气.md",
                draft_content=same_md,
                source_type="converted",
            )
        )
        await repo.upsert_architect_draft_file(
            ArchitectDraftFileRecord(
                session_id=sess.id,
                rel_path="MainAgentWorkSpace/Worldbook/规则：天气.md",
                draft_content=same_md,
                source_type="converted",
            )
        )

        executor = ArchitectToolExecutor(repo=repo, ws_manager=WSManager())
        outcome = await executor.execute(
            sess.id,
            "classify_worldbook_entries",
            {
                "decisions": [
                    {"slug": "地点：津港市", "action": "merged_delete", "reason": "清理旧Back原件"},
                    {"slug": "规则：天气", "action": "merged_delete", "reason": "已并入SOUL"},
                ]
            },
        )
        assert not outcome.is_error
        files = {f.rel_path: f for f in await repo.list_architect_draft_files(sess.id)}
        # 独立编写的 Main 津港市必须被保留，Back 旧原件被删
        assert files["BackAgentWorkSpace/Worldbook/地点：津港市.md"].is_deleted is True
        assert files["MainAgentWorkSpace/Worldbook/地点：津港市.md"].is_deleted is False
        # 内容完全相同的常驻词条双删
        assert files["BackAgentWorkSpace/Worldbook/规则：天气.md"].is_deleted is True
        assert files["MainAgentWorkSpace/Worldbook/规则：天气.md"].is_deleted is True
    finally:
        await db.close()


class _CriticAndArchitectFakeDriver(BaseDriver):
    """捕获 Critic 调用与构建师主调用，验证阶段 4 独立 Critic 复核与去重缓存。"""

    api_type = "openai-completions"

    def __init__(self) -> None:
        self.critic_calls: list[LLMContext] = []
        self.architect_calls: list[LLMContext] = []

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        if options.json_schema_name == "architect_stage4_critic":
            self.critic_calls.append(context)
            reply_text = json.dumps(
                {
                    "findings": [
                        {
                            "severity": "high",
                            "category": "遗漏设定",
                            "file": "MainAgentWorkSpace/SOUL.md",
                            "issue": "遗漏了原卡中阮宁面对激烈场面抓衣角躲身后流泪的反应",
                            "suggestion": "在 SOUL.md 补充共情反应小节",
                        }
                    ]
                },
                ensure_ascii=False,
            )
        else:
            self.architect_calls.append(context)
            reply_text = "已收到 Critic 发现并核查完毕。"

        yield StreamStartEvent()
        yield TextStartEvent(content_index=0)
        yield TextDeltaEvent(content_index=0, delta=reply_text)
        yield TextEndEvent(content_index=0)
        msg = AssistantMessage(
            content=[TextBlock(text=reply_text)],
            provider_id=provider.id,
            api_type=provider.api_type,
            model_name=model.model_name,
            stop_reason="stop",
            usage=Usage(input=20, output=10, total_tokens=30),
        )
        yield StreamDoneEvent(stop_reason="stop", message=msg, usage=msg.usage)


@pytest.mark.asyncio
async def test_stage4_runs_independent_critic_and_caches_by_fingerprint(tmp_path: Path) -> None:
    """验证防线四：进入阶段 4 自动触发独立无历史 Critic 复核，注入主 Prompt，且同指纹不重复调用。"""
    cfg = Settings(workspace_dir=tmp_path, auth_token="", enable_scheduler=False)
    cfg.ensure_workspace_layout()
    db = Database(cfg.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        driver = _CriticAndArchitectFakeDriver()
        registry = LLMRegistry(drivers={"openai-completions": driver})
        provider = ProviderConfig(
            id="p1",
            display_name="P1",
            api_type="openai-completions",
            base_url="https://example.com/v1",
            api_key_enc="plain:sk-test",
        )
        model = ModelConfig(id="p1/arch", provider_id="p1", model_name="arch")
        slot = ModelSlotConfig(scope_id=GLOBAL_SCOPE_ID, slot_name="architect", model_id=model.id)
        registry.reload_from_records([provider], [model], [slot])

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
        arch = ArchitectService(
            settings=cfg,
            repo=repo,
            llm_registry=registry,
            orchestrator=orchestrator,
            media_worker=media_worker,
            ws_manager=ws_manager,
            scheduler=None,
        )

        session, drafts = _make_base_session_and_clean_drafts()
        await repo.upsert_architect_session(session)
        for d in drafts:
            await repo.upsert_architect_draft_file(d)

        # 第一次进入 Stage 4：应执行 1 次独立 Critic，且主调用 system_prompt 收到 Critic 发现
        await arch.chat(message="请核查草稿", stage=4)
        assert len(driver.critic_calls) == 1
        assert len(driver.critic_calls[0].messages) == 1  # 无聊天历史锚定
        assert driver.critic_calls[0].tools == []  # 只读无工具
        assert len(driver.architect_calls) == 1
        assert "独立审查官（Critic）语义复核发现" in driver.architect_calls[0].system_prompt
        assert "抓衣角躲身后流泪" in driver.architect_calls[0].system_prompt

        # 第二次在草稿未变情况下继续 Stage 4 对话：应命中指纹缓存，不再重复发起 Critic LLM 调用
        await arch.chat(message="确认细节", stage=4)
        assert len(driver.critic_calls) == 1
        assert len(driver.architect_calls) == 2
        assert "抓衣角躲身后流泪" in driver.architect_calls[1].system_prompt
    finally:
        await registry.aclose()
        await db.close()


def test_audit_catches_pacing_deadlock_and_short_prose_antipatterns() -> None:
    """验证阶段 4 审计可自动检出导演触发过疏、过度消极 PASS 与压短演员篇幅等游玩引导反模式。"""
    session, drafts = _make_base_session_and_clean_drafts()
    for d in drafts:
        if d.rel_path == "card.yaml":
            d.draft_content += (
                "trigger_config:\n"
                "  mode: random\n"
                "  min_turns: 6\n"
                "  max_turns: 12\n"
                "  keywords: [冷月]\n"
            )
        elif d.rel_path == "MainAgentWorkSpace/AGENTS.md":
            d.draft_content += "\n- 篇幅按场景需要，宁短不拖。\n"
        elif d.rel_path == "BackAgentWorkSpace/AGENTS.md":
            d.draft_content += "\n## 节奏\n能不出手就不出手，绝大多数轮次属于 PASS。\n"

    res = audit_draft_workspace(session, drafts)
    warn_text = "\n".join(res["warnings"])
    assert "trigger_config 间隔偏疏" in warn_text
    assert "宁短不拖" in warn_text
    assert "过度消极的导演限制" in warn_text

    # 同时验证 Critic 复核 payload 不会因为超长 initial_greeting 或 25 人群像 cast 截掉末尾 trigger_config
    huge_cast = "\n".join(
        f"  - id: npc_{i}\n    name: 角色{i}\n    role: supporting\n    aliases: [别称A{i}, 别称B{i}, 别称C{i}]\n    worldbook: 角色：角色{i}.md"
        for i in range(25)
    )
    for d in drafts:
        if d.rel_path == "card.yaml":
            d.draft_content = (
                "id: LongCard\nname: 长开场群像卡\n"
                f"cast:\n{huge_cast}\n"
                f"initial_greeting: {'长开场白内容' * 900}\n"
                "trigger_config:\n  mode: random\n  min_turns: 6\n  max_turns: 12\n  keywords: [房租, 新闻]\n"
            )
    payload = ArchitectService._build_critic_review_payload(session, drafts)
    assert "--- card.yaml (trigger_config 完整配置) ---" in payload
    assert "trigger_config:" in payload
    assert "min_turns: 6" in payload
    assert "max_turns: 12" in payload


def test_audit_clause_prohibition_prefix_avoids_false_negatives_and_false_positives() -> None:
    """验证分句级否定前缀检查：既不误报禁止条款，也不因前半句含否定词而漏报后半句反模式。"""
    # 1. 同一分句内的明确禁令不应误报
    session, drafts = _make_base_session_and_clean_drafts()
    for d in drafts:
        if d.rel_path == "MainAgentWorkSpace/AGENTS.md":
            d.draft_content += "\n- 篇幅原则：严禁宁短不拖，不要尽量简短，避免草草收尾。\n"
        elif d.rel_path == "BackAgentWorkSpace/AGENTS.md":
            d.draft_content += "\n- 节奏原则：严禁能不出手就不出手，不得默认 PASS。\n"
    clean_res = audit_draft_workspace(session, drafts)
    assert clean_res["warnings"] == []

    # 2. 前半句有否定词、后半句写反模式必须精准检出（防止整行前缀漏报）
    session2, drafts2 = _make_base_session_and_clean_drafts()
    for d in drafts2:
        if d.rel_path == "MainAgentWorkSpace/AGENTS.md":
            d.draft_content += "\n- 不要啰嗦堆砌，篇幅宁短不拖。\n"
        elif d.rel_path == "BackAgentWorkSpace/AGENTS.md":
            d.draft_content += (
                "\n- 严禁替玩家做决定，能不出手就不出手。\n"
                "- 不碰状态文件，机密档案每 4 轮随 `VIBE` 输出。\n"
                "- 严禁剧透，解封后须同步更新 State 中的人物。\n"
            )
    hit_res = audit_draft_workspace(session2, drafts2)
    warn_text = "\n".join(hit_res["warnings"])
    assert "宁短不拖" in warn_text
    assert "过度消极的导演限制" in warn_text
    assert "VIBE/note" in warn_text
    assert "BackAgent 无权修改 State" in warn_text


@pytest.mark.asyncio
async def test_stage4_critic_runs_on_from_scratch_and_refactor_without_pinned_prompt(tmp_path: Path) -> None:
    """验证 from_scratch 与 refactor 模式进入 Stage 4 均触发自洽 Critic，且 Critic 不受全局 architect 置顶提示词污染。"""
    cfg = Settings(workspace_dir=tmp_path, auth_token="", enable_scheduler=False)
    cfg.ensure_workspace_layout()
    db = Database(cfg.db_path)
    await db.connect()
    try:
        repo = Repository(db)
        driver = _CriticAndArchitectFakeDriver()
        registry = LLMRegistry(drivers={"openai-completions": driver})
        provider = ProviderConfig(
            id="p1",
            display_name="P1",
            api_type="openai-completions",
            base_url="https://example.com/v1",
            api_key_enc="plain:sk-test",
        )
        model = ModelConfig(id="p1/arch", provider_id="p1", model_name="arch")
        slot = ModelSlotConfig(scope_id=GLOBAL_SCOPE_ID, slot_name="architect", model_id=model.id)
        registry.reload_from_records([provider], [model], [slot])
        registry.set_pinned_system_prompts({"architect": "GLOBAL_PINNED_ARCHITECT_STYLE"})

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
        arch = ArchitectService(
            settings=cfg,
            repo=repo,
            llm_registry=registry,
            orchestrator=orchestrator,
            media_worker=media_worker,
            ws_manager=ws_manager,
            scheduler=None,
        )

        for mode, raw_src in (
            ("from_scratch", {"initial_idea": "都市悬疑治愈双城卡"}),
            ("refactor", {"base_commit_sha": "a" * 40, "loaded_file_count": 8}),
        ):
            driver.critic_calls.clear()
            driver.architect_calls.clear()
            _, drafts = _make_base_session_and_clean_drafts()
            sess = ArchitectSessionRecord(
                id=f"sess-{mode}",
                mode=mode,  # type: ignore[arg-type]
                target_card_id="ShuangchengTest" if mode == "refactor" else None,
                stage=4,
                status="drafting",
                raw_source=raw_src,
            )
            await repo.upsert_architect_session(sess)
            for d in drafts:
                await repo.upsert_architect_draft_file(d.model_copy(update={"session_id": sess.id}))

            await arch.chat(message="核查草稿", stage=4)
            assert len(driver.critic_calls) == 1
            assert "GLOBAL_PINNED_ARCHITECT_STYLE" not in driver.critic_calls[0].system_prompt
            assert "游玩引导与防死锁" in driver.critic_calls[0].system_prompt
            assert len(driver.architect_calls) == 1
            assert driver.architect_calls[0].system_prompt.startswith("GLOBAL_PINNED_ARCHITECT_STYLE")
            await repo.delete_all_architect_sessions()
    finally:
        await registry.aclose()
        await db.close()


def test_audit_player_brief_and_tangible_player_state_visibility() -> None:
    """验证 player_brief 缺失告警、隐藏结局剧透阻断，以及玩家自身贴身状态过度隐藏提醒。"""
    # 1. 缺失 player_brief 时给出非阻断告警
    session, drafts = _make_base_session_and_clean_drafts()
    for d in drafts:
        if d.rel_path == "card.yaml":
            d.draft_content = "\n".join(
                line for line in d.draft_content.splitlines()
                if not line.startswith("player_brief:") and not line.startswith("  ###") and not line.startswith("  你在申海") and not line.startswith("  - 阮宁") and not line.startswith("  - 黎曼")
            ) + "\n"
    res_missing = audit_draft_workspace(session, drafts)
    assert res_missing["errors"] == []
    assert any("player_brief" in w for w in res_missing["warnings"])

    # 2. player_brief 泄露条件解锁隐藏结局标题时触发 ERROR 阻断
    session2, drafts2 = _make_base_session_and_clean_drafts()
    session2.raw_source["event_controllers"] = [
        {"name": "结局控制器", "referenced_entries": ["真结局：双城黎明"]}
    ]
    for d in drafts2:
        if d.rel_path == "card.yaml":
            d.draft_content = d.draft_content.replace("黎曼：阮宁的闺蜜", "终局可解锁真结局：双城黎明")
    res_leak = audit_draft_workspace(session2, drafts2)
    assert any("真结局：双城黎明" in e for e in res_leak["errors"])

    # 3. 玩家贴身状态（money/employment）设为 hidden=true 时产生提醒，改为 hidden=false 后消除
    session3, drafts3 = _make_base_session_and_clean_drafts()
    for d in drafts3:
        if d.rel_path == "State/schema.json":
            data = json.loads(d.draft_content)
            data["fields"].append(
                {
                    "key": "money",
                    "label": "现金",
                    "type": "number",
                    "group": "scene",
                    "owner_id": "player",
                    "default": 62,
                    "min": 0,
                    "max": 9999,
                    "max_delta_per_turn": 200,
                    "pinned": False,
                    "hidden": True,
                    "visible_to_main": True,
                    "update_rule": "当前现金余额。",
                }
            )
            d.draft_content = json.dumps(data, ensure_ascii=False, indent=2)
        elif d.rel_path == "State/current.json":
            cur = json.loads(d.draft_content)
            cur["values"]["money"] = 62
            d.draft_content = json.dumps(cur, ensure_ascii=False, indent=2)
    res_hidden = audit_draft_workspace(session3, drafts3)
    assert res_hidden["errors"] == []
    assert any("money(现金)" in w for w in res_hidden["warnings"])

    for d in drafts3:
        if d.rel_path == "State/schema.json":
            data = json.loads(d.draft_content)
            for f in data["fields"]:
                if f["key"] == "money":
                    f["hidden"] = False
            d.draft_content = json.dumps(data, ensure_ascii=False, indent=2)
    res_visible = audit_draft_workspace(session3, drafts3)
    assert res_visible["errors"] == []
    assert res_visible["warnings"] == []


@pytest.mark.asyncio
async def test_player_brief_visible_to_back_agent_but_strictly_hidden_from_main_agent(
    tmp_path: Path,
) -> None:
    """验证三视角安全铁律：player_brief 仅注入 BackAgent 供掌握玩家边界，绝对不进入 MainAgent System Prompt。"""
    import yaml

    from app.engine.context_assembler import build_back_system_prompt, build_main_system_prompt
    from app.narrative import role_fields
    from app.sandbox.vfs import CardVFS

    card_dir = tmp_path / "CardBriefTest"
    (card_dir / "MainAgentWorkSpace").mkdir(parents=True)
    (card_dir / "BackAgentWorkSpace").mkdir(parents=True)
    secret_brief_marker = "魂穿自申海市互联网大厂，兜里仅剩六十二元现金"
    card_yaml_text = (
        "id: CardBriefTest\n"
        "name: 双城测试卡\n"
        "narrative:\n"
        "  mode: third_person_limited\n"
        "  viewpoint_character_id: ruanning\n"
        "  player_reference: second_person\n"
        "cast:\n"
        "  - id: ruanning\n"
        "    name: 阮宁\n"
        "    role: protagonist\n"
        "player:\n"
        "  id: player\n"
        "  name: 林泽\n"
        "  identity: 阮宁的丈夫\n"
        f"player_brief: |\n  {secret_brief_marker}\n"
    )
    (card_dir / "card.yaml").write_text(card_yaml_text, encoding="utf-8")
    (card_dir / "MainAgentWorkSpace" / "IDENTITY.md").write_text("# 阮宁\n普通家庭主妇。", encoding="utf-8")
    (card_dir / "BackAgentWorkSpace" / "IDENTITY.md").write_text("# 导演\n幕后导演。", encoding="utf-8")

    roles = role_fields(yaml.safe_load(card_yaml_text))["role_contract"]
    vfs = CardVFS(card_id="CardBriefTest", card_dir=card_dir, global_skills_dir=tmp_path / "skills")
    main_prompt = await build_main_system_prompt(
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=tmp_path / "skills",
        card_name="双城测试卡",
        roles=roles,
    )
    back_prompt = await build_back_system_prompt(
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=tmp_path / "skills",
        mode="director",
        card_name="双城测试卡",
        roles=roles,
    )
    assert secret_brief_marker not in main_prompt
    assert secret_brief_marker in back_prompt
    assert "玩家开局背景简报" in back_prompt


def test_audit_warns_when_protagonist_own_state_hidden_from_main_agent() -> None:
    """验证单主角视角下将主角自身心声/信任度误设为 visible_to_main=false 时触发明确审计告警。"""
    session, drafts = _make_base_session_and_clean_drafts()
    for d in drafts:
        if d.rel_path == "State/schema.json":
            data = json.loads(d.draft_content)
            data["fields"].append(
                {
                    "key": "ruanning_thoughts",
                    "label": "阮宁当前心声",
                    "type": "text",
                    "group": "scene",
                    "owner_id": "ruanning",
                    "default": "害怕他又发脾气",
                    "pinned": False,
                    "hidden": True,
                    "visible_to_main": False,
                    "update_rule": "每轮更新阮宁内心想法。",
                }
            )
            d.draft_content = json.dumps(data, ensure_ascii=False, indent=2)
        elif d.rel_path == "State/current.json":
            cur = json.loads(d.draft_content)
            cur["values"]["ruanning_thoughts"] = "害怕他又发脾气"
            d.draft_content = json.dumps(cur, ensure_ascii=False, indent=2)
    res = audit_draft_workspace(session, drafts)
    assert res["errors"] == []
    assert any("ruanning_thoughts" in w and "visible_to_main=false" in w for w in res["warnings"])


def test_audit_warns_on_pacing_style_and_cooldown_mismatch() -> None:
    """验证包含 hidden_cast 的慢热卡误配 slice_of_life 或冷却轮数与 AGENTS.md 不一致时触发告警。"""
    session, drafts = _make_base_session_and_clean_drafts()
    for d in drafts:
        if d.rel_path == "card.yaml":
            d.draft_content += (
                "\ntrigger_config:\n"
                "  mode: fixed\n"
                "  min_turns: 3\n"
                "  max_turns: 5\n"
                "  pacing_style: slice_of_life\n"
                "  min_event_cooldown: 5\n"
            )
        elif d.rel_path == "BackAgentWorkSpace/AGENTS.md":
            d.draft_content += "\n- 每次抛出压力源后进入事件后冷却期 3 轮，严禁连发冲突。\n"
    res = audit_draft_workspace(session, drafts)
    assert res["errors"] == []
    assert any("slice_of_life" in w and "slow_burn" in w for w in res["warnings"])
    assert any("冷却期为 3 轮" in w and "min_event_cooldown (5)" in w for w in res["warnings"])




