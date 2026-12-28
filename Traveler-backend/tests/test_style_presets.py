"""酒馆（SillyTavern）文风预设全栈解析、缓存安全装配、输出清洗、采样透传与 API/备份闭环测试。"""

from __future__ import annotations

import json
import zipfile
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.db.database import Database
from app.db.models import CardRecord, TurnRecord
from app.db.repositories import Repository
from app.engine.context_assembler import (
    assemble_main_context,
    ensure_frozen_system_prompt,
)
from app.llm.providers import (
    AnthropicMessagesDriver,
    BaseDriver,
    GoogleGenAIDriver,
    OpenAICompletionsDriver,
    OpenAIResponsesDriver,
)
from app.llm.registry import LLMRegistry
from app.llm.st_preset_parser import (
    CHINESE_REASONING_DIRECTIVE,
    PLAYER_ASSIST_PRESET_GUARD,
    POST_HISTORY_CONTRACT_GUARD,
    CardStylePresetOverrides,
    apply_card_overrides_to_preset,
    clean_assistant_output_with_preset,
    compile_effective_preset_blocks,
    compile_player_assist_preset_blocks,
    parse_sillytavern_preset,
    render_preset_macro_text,
)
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
    TextEndEvent,
    TextStartEvent,
    Usage,
    UserMessage,
)
from app.main import create_app
from app.sandbox.vfs import AgentRole, CardVFS
from tests.factories import ensure_role_identity, make_role_contract, role_yaml


def _build_synthetic_st_preset_json() -> bytes:
    """构造覆盖全部关键特性的合成酒馆 Chat Completion 预设 JSON。"""
    spec_obj = {
        "m": {
            "1": ["style_a", "口语自然"],
            "2": ["style_b", "文学细腻"],
            "3": ["len_short", "短 400-500"],
            "4": ["len_custom", "自定义 600-900"],
            "5": ["tag_body", "正文标签"],
            "6": ["extra_detail", "动作微描"],
            "7": ["core_pre", "前置总则"],
        },
        "groups": [
            ["文风", [[1, "口语自然"], [2, "文学细腻"]]],
            ["字数", [[3, "短 400-500"], [4, "自定义 600-900"]]],
        ],
        "sections": [["输出增强", [5, 6]]],
        "lite": [7, 1, 3],
    }
    spec_js = "const SPEC=" + json.dumps(spec_obj, ensure_ascii=False) + ";"
    payload = {
        "name": "测试合成文风预设",
        "temperature": 0.92,
        "top_p": 0.95,
        "frequency_penalty": 0.15,
        "presence_penalty": 0.1,
        "prompts": [
            {
                "identifier": "core_pre",
                "name": "前置总则",
                "role": "system",
                "content": "前置风格守则：与{{user}}和{{char}}保持自然互动。{{// 这是注释应清理}}",
                "marker": False,
                "enabled": True,
            },
            {
                "identifier": "charDescription",
                "name": "Char Description",
                "role": "system",
                "content": "",
                "marker": True,
                "enabled": True,
            },
            {
                "identifier": "post_char_rule",
                "name": "角色后补充",
                "role": "system",
                "content": "角色后静默规则：紧贴角色世界观说话。",
                "marker": False,
                "enabled": True,
            },
            {
                "identifier": "chatHistory",
                "name": "Chat History",
                "role": "system",
                "content": "",
                "marker": True,
                "enabled": True,
            },
            {
                "identifier": "style_a",
                "name": "文风 · 口语自然",
                "role": "system",
                "content": "【文风】优先口语化短句，减少书面翻译腔。",
                "marker": False,
                "enabled": True,
            },
            {
                "identifier": "style_b",
                "name": "文风 · 文学细腻",
                "role": "system",
                "content": "【文风】侧重光影与微表情的细腻白描。",
                "marker": False,
                "enabled": False,
            },
            {
                "identifier": "len_short",
                "name": "字数 · 短 400-500",
                "role": "system",
                "content": "【篇幅】控制在 400-500 字。",
                "marker": False,
                "enabled": True,
            },
            {
                "identifier": "len_custom",
                "name": "字数 · 自定义",
                "role": "system",
                "content": "【篇幅】控制在 600-900 字。",
                "marker": False,
                "enabled": False,
            },
            {
                "identifier": "tag_body",
                "name": "正文标签 <正文>",
                "role": "system",
                "content": "请把正文包在 <正文>...</正文> 中，并在末尾附 <摘要>...</摘要>。",
                "marker": False,
                "enabled": True,
            },
            {
                "identifier": "extra_detail",
                "name": "动作微描",
                "role": "system",
                "content": "多用具体手部动作和停顿代替情绪形容词。",
                "marker": False,
                "enabled": True,
            },
            {
                "identifier": "depth_rule",
                "name": "深度尾部规则",
                "role": "system",
                "content": "保持当前场景的声响连贯。",
                "marker": False,
                "enabled": True,
                "injection_position": 1,
                "injection_depth": 1,
                "injection_order": 50,
            },
            {
                "identifier": "prefill_tail",
                "name": "助手预填充收口",
                "role": "assistant",
                "content": "明白，我将只输出纯中文叙事正文。",
                "marker": False,
                "enabled": True,
            },
        ],
        "prompt_order": [
            {
                "character_id": 100001,
                "order": [
                    {"identifier": "core_pre", "enabled": True},
                    {"identifier": "charDescription", "enabled": True},
                    {"identifier": "post_char_rule", "enabled": True},
                    {"identifier": "chatHistory", "enabled": True},
                    {"identifier": "style_a", "enabled": True},
                    {"identifier": "style_b", "enabled": False},
                    {"identifier": "len_short", "enabled": True},
                    {"identifier": "len_custom", "enabled": False},
                    {"identifier": "tag_body", "enabled": True},
                    {"identifier": "extra_detail", "enabled": True},
                    {"identifier": "depth_rule", "enabled": True},
                    {"identifier": "prefill_tail", "enabled": True},
                ],
            }
        ],
        "extensions": {
            "tavern_helper": {
                "scripts": [{"name": "面板脚本", "content": spec_js}],
            },
            "regex_scripts": [
                {
                    "id": "r_dash",
                    "scriptName": "规范破折号",
                    "findRegex": "/——+/g",
                    "replaceString": "——",
                    "disabled": False,
                    "markdownOnly": True,
                    "promptOnly": False,
                },
                {
                    "id": "r_prompt_only",
                    "scriptName": "清理历史系统残渣",
                    "findRegex": "/\\[临时注释\\]/g",
                    "replaceString": "",
                    "disabled": False,
                    "markdownOnly": False,
                    "promptOnly": True,
                },
                {
                    "id": "r_js_lookbehind",
                    "scriptName": "JS变长后行断言",
                    "findRegex": "/(?<=\\s+)坏词/g",
                    "replaceString": "好词",
                    "disabled": False,
                    "markdownOnly": True,
                    "promptOnly": False,
                },
            ],
        },
    }
    return json.dumps(payload, ensure_ascii=False).encode("utf-8")


# ==============================================================================
# 1. 酒馆预设解析、重叠休眠、正则安全预检、宏替换与单卡互斥覆写
# ==============================================================================


def test_parse_synthetic_preset_groups_overlap_regex_and_overrides() -> None:
    """验证双锚点落位、SPEC 分组提取、重叠外壳自动休眠、正则容错及单卡单选互斥覆写。"""
    preset = parse_sillytavern_preset(
        _build_synthetic_st_preset_json(),
        filename="synthetic_test.json",
        preset_id="preset_syn",
    )

    assert preset.id == "preset_syn"
    assert preset.name == "测试合成文风预设"
    assert preset.sampling.apply_sampling is False
    assert preset.sampling.temperature == pytest.approx(0.92)
    assert preset.sampling.top_p == pytest.approx(0.95)
    assert preset.sampling.frequency_penalty == pytest.approx(0.15)
    assert preset.sampling.presence_penalty == pytest.approx(0.1)

    by_id = {item.identifier: item for item in preset.prompts}
    # 双锚点落位验证
    assert by_id["core_pre"].section_hint == "pre_char"
    assert by_id["post_char_rule"].section_hint == "post_char"
    assert by_id["style_a"].section_hint == "post_history"
    assert by_id["depth_rule"].section_hint == "in_chat_depth"
    # 助手预填充块自动转化为 system + post_history
    assert by_id["prefill_tail"].role == "system"
    assert by_id["prefill_tail"].section_hint == "post_history"

    # 重叠外壳 <正文>/<摘要> 必须被非破坏性自动休眠
    assert by_id["tag_body"].enabled is False
    assert by_id["tag_body"].auto_disabled_reason is not None
    assert len(preset.import_report["auto_disabled"]) == 1

    # SPEC 分组提取验证
    radio_groups = [g for g in preset.ui_groups if g.kind == "radio"]
    assert len(radio_groups) == 2
    assert set(preset.lite_identifiers) == {"core_pre", "style_a", "len_short"}

    # 正则兼容性预检：标准正则兼容，JS 变长后行断言标记不兼容但不抛异常
    regex_by_id = {r.id: r for r in preset.regex_rules}
    assert regex_by_id["r_dash"].compatible is True
    assert regex_by_id["r_prompt_only"].compatible is True
    assert regex_by_id["r_prompt_only"].prompt_only is True
    assert regex_by_id["r_js_lookbehind"].compatible is False
    assert regex_by_id["r_js_lookbehind"].skip_reason

    # 宏替换：单主角 vs 群像
    roles_single = make_role_contract("林晓")
    rendered_single = render_preset_macro_text(
        "与{{user}}和{{char}}互动{{// 隐藏注释}}{{unknown_macro}}",
        roles_single,
    )
    assert "林晓" in rendered_single
    assert "隐藏注释" not in rendered_single
    assert "{{unknown_macro}}" not in rendered_single

    roles_ensemble = make_role_contract("双城群像", mode="third_person_ensemble")
    rendered_ensemble = render_preset_macro_text("{{char}}正在等待{{user}}", roles_ensemble)
    assert "{{char}}" not in rendered_ensemble
    assert "{{user}}" not in rendered_ensemble

    # 单卡局部覆写：开启单选组内 len_custom 应自动互斥关闭 len_short
    overridden = apply_card_overrides_to_preset(
        preset,
        CardStylePresetOverrides(enabled_identifiers=["len_custom"]),
    )
    ov_by_id = {item.identifier: item for item in overridden.prompts}
    assert ov_by_id["len_custom"].enabled is True
    assert ov_by_id["len_short"].enabled is False
    # 不影响未覆写的原预设对象
    assert by_id["len_short"].enabled is True

    # 编译三段区块（启用思考模式时自动注入中文推理约束与契约收口护栏）
    compiled = compile_effective_preset_blocks(
        overridden,
        roles_single,
        model_thinking_active=True,
    )
    assert compiled is not None
    assert "前置风格守则" in compiled.pre_char_text
    assert "角色后静默规则" in compiled.post_char_text
    assert "600-900 字" in compiled.post_history_text
    assert "400-500 字" not in compiled.post_history_text
    assert CHINESE_REASONING_DIRECTIVE in compiled.post_history_text
    assert POST_HISTORY_CONTRACT_GUARD in compiled.post_history_text
    assert len(compiled.pre_chat_fingerprint) == 16


def test_parse_generic_preset_without_tavern_helper_fallback() -> None:
    """验证无 tavern_helper 脚本时基于分隔标题自动回退提取单选/多选分组。"""
    payload = {
        "name": "通用酒馆预设",
        "prompts": [
            {"identifier": "chatHistory", "name": "Chat History", "marker": True, "enabled": True, "content": ""},
            {"identifier": "sep_1", "name": "── 叙事语气（单选）──", "marker": False, "enabled": True, "content": ""},
            {"identifier": "tone_1", "name": "平实自然", "marker": False, "enabled": True, "content": "用平实自然语气叙述。"},
            {"identifier": "tone_2", "name": "冷峻克制", "marker": False, "enabled": False, "content": "用冷峻克制语气叙述。"},
            {"identifier": "sep_2", "name": "=== 细节增强（多选）===", "marker": False, "enabled": True, "content": ""},
            {"identifier": "det_1", "name": "环境细节", "marker": False, "enabled": True, "content": "补充触觉与听觉细节。"},
        ],
    }
    preset = parse_sillytavern_preset(
        json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        filename="generic.json",
        preset_id="generic_fb",
    )
    assert any(g.kind == "radio" and len(g.items) == 2 for g in preset.ui_groups)
    assert any(g.kind == "checkbox" and len(g.items) == 1 for g in preset.ui_groups)


def test_parse_real_presence_v6_2_preset_if_present() -> None:
    """若本机存在真实酒馆预设「在场v6.2.json」，执行全量无损解析与安全体检。"""
    real_path = Path(r"D:\EdgeDownload\在场v6.2.json")
    if not real_path.exists():
        pytest.skip("本机未提供 D:\\EdgeDownload\\在场v6.2.json，跳过真实文件测试")

    preset = parse_sillytavern_preset(
        real_path.read_bytes(),
        filename=real_path.name,
        preset_id="presence_v6_2",
    )
    assert preset.name
    radio_groups = [g for g in preset.ui_groups if g.kind == "radio"]
    assert len(radio_groups) == 11
    assert len(preset.lite_identifiers) == 9

    by_id = {item.identifier: item for item in preset.prompts}
    # <正文> 与 <摘要> 必须默认自动休眠防裸标签
    assert by_id["a444952b-b1bb-4fff-8fdb-bf23c99bf4b3"].enabled is False
    assert by_id["470c14de-afbb-49e8-b0dc-e9f13a5b2569"].enabled is False

    # 13 条正则脚本应全部完成预检（兼容与不兼容共存且零崩溃）
    assert len(preset.regex_rules) == 13
    assert any(r.compatible for r in preset.regex_rules)
    assert any(not r.compatible for r in preset.regex_rules)


def test_clean_assistant_output_unwraps_tags_and_applies_regex() -> None:
    """验证输出解包 <正文>/<预演>/<摘要> 外壳、清理多余空行并执行兼容正则。"""
    preset = parse_sillytavern_preset(
        _build_synthetic_st_preset_json(),
        filename="synthetic.json",
        preset_id="p_clean",
    )
    raw_output = (
        "<think>内部推理泄漏</think>\n"
        "<预演>这一段不该显示给用户</预演>\n"
        "<正文>\n她把锅盖轻轻合上————蒸汽沿着锅沿慢慢散开。\n\n\n\n窗外起风了。\n</正文>\n"
        "<摘要>本轮煮了早饭。</摘要>"
    )
    cleaned = clean_assistant_output_with_preset(raw_output, preset)
    assert "内部推理泄漏" not in cleaned
    assert "这一段不该显示给用户" not in cleaned
    assert "本轮煮了早饭" not in cleaned
    assert "<正文>" not in cleaned
    assert "————" not in cleaned
    assert "她把锅盖轻轻合上——蒸汽沿着锅沿慢慢散开。" in cleaned
    assert "\n\n\n" not in cleaned


# ==============================================================================
# 2. 上下文三段式注入、缓存指纹自愈与历史无污染验证
# ==============================================================================


async def test_context_assembler_three_stage_injection_and_cache_fingerprint(
    tmp_path: Path,
) -> None:
    """验证前区落 Frozen Prefix + 指纹自愈重建、后区仅落当轮尾部且不污染历史消息。"""
    db = Database(tmp_path / "app.db")
    await db.connect()
    repo = Repository(db)

    global_skills = tmp_path / "Skills"
    global_skills.mkdir()
    card_dir = tmp_path / "CharacterCards" / "Card_Preset"
    vfs = CardVFS(
        card_dir=card_dir,
        global_skills_dir=global_skills,
        card_id="Card_Preset",
        repo=repo,
    )
    await vfs.ensure_card_workspace_scaffold("林晓")
    await vfs.write_file(AgentRole.ADMIN, "MainAgentWorkSpace/IDENTITY.md", "我是林晓。")
    await vfs.write_file(AgentRole.ADMIN, "MainAgentWorkSpace/SOUL.md", "克制而温柔。")

    preset = parse_sillytavern_preset(
        _build_synthetic_st_preset_json(),
        filename="synthetic.json",
        preset_id="p_ctx",
    )
    await repo.upsert_style_preset(preset)
    await repo.set_default_style_preset_id("p_ctx")

    card = await repo.upsert_card(
        CardRecord(
            id="Card_Preset",
            name="林晓",
            role_contract=make_role_contract("林晓"),
            style_preset_mode="inherit",
        )
    )
    # 写入 1 轮历史（含 prompt_only 正则应净化的残渣文本）
    await repo.create_turn(
        TurnRecord(
            card_id="Card_Preset",
            turn_index=1,
            user_content=[{"type": "text", "text": "早上好"}],
            assistant_content=[{"type": "text", "text": "早啊。[临时注释]桌上有热豆浆。"}],
            pre_turn_commit="a" * 40,
            post_back_commit="a" * 40,
            post_turn_commit="a" * 40,
            status="completed",
            model_used_main="openai/gpt-4o",
        )
    )

    effective_preset = await repo.resolve_effective_style_preset(card)
    assert effective_preset is not None

    assembled = await assemble_main_context(
        repo=repo,
        card=card,
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=global_skills,
        current_user_blocks=[{"type": "text", "text": "豆浆还是热的吗？"}],
        style_preset=effective_preset,
        model_thinking_active=True,
    )

    # 1. 前区进入 frozen_system_prompt，且顺序为 pre_char -> 角色设定 -> post_char
    sys_prompt = assembled.frozen_system_prompt
    assert "前置风格守则" in sys_prompt
    assert "角色后静默规则" in sys_prompt
    assert sys_prompt.index("前置风格守则") < sys_prompt.index("我是林晓")
    assert sys_prompt.index("我是林晓") < sys_prompt.index("角色后静默规则")
    # 后区规则不应污染静态前缀
    assert "优先口语化短句" not in sys_prompt

    # 2. 历史消息零 <style_preset_post> 污染，且 prompt_only 正则已净化历史助手文本
    history_user = assembled.llm_context.messages[0]
    history_assistant = assembled.llm_context.messages[1]
    assert "<style_preset_post" not in str(history_user.content)
    assert "[临时注释]" not in str(history_assistant.content)
    assert "桌上有热豆浆" in str(history_assistant.content)

    # 3. 当轮最后一条 user 消息在 <user_input> 之后携带 <style_preset_post>
    last_user = assembled.llm_context.messages[-1]
    assert isinstance(last_user.content, str)
    assert "<user_input>\n豆浆还是热的吗？\n</user_input>" in last_user.content
    assert '<style_preset_post visibility="internal">' in last_user.content
    assert last_user.content.index("</user_input>") < last_user.content.index(
        '<style_preset_post visibility="internal">'
    )
    assert CHINESE_REASONING_DIRECTIVE in last_user.content

    # 4. 修改预设前区内容后，无需手工 force_rebuild，指纹自愈自动刷新 frozen_system_prompt
    card_saved = await repo.get_card("Card_Preset")
    assert card_saved is not None
    fp_v1 = card_saved.frozen_preset_fingerprint
    assert fp_v1

    updated_prompts = [
        p.model_copy(update={"content": "全新前置总则V2"})
        if p.identifier == "core_pre"
        else p
        for p in effective_preset.prompts
    ]
    preset_v2 = effective_preset.model_copy(update={"prompts": updated_prompts})
    await repo.upsert_style_preset(preset_v2)
    rebuilt_prompt, _ = await ensure_frozen_system_prompt(
        repo=repo,
        card=card_saved,
        vfs=vfs,
        card_dir=card_dir,
        global_skills_dir=global_skills,
        force_rebuild=False,
    )
    assert "全新前置总则V2" in rebuilt_prompt
    card_after = await repo.get_card("Card_Preset")
    assert card_after is not None and card_after.frozen_preset_fingerprint != fp_v1

    await db.close()


# ==============================================================================
# 3. 四大协议驱动采样参数透传与互斥保护
# ==============================================================================


async def test_four_providers_sampling_params_and_mutual_exclusion() -> None:
    """验证四大协议驱动正确透传 top_p / frequency_penalty / presence_penalty 与互斥约束。"""
    context = LLMContext(
        system_prompt="系统提示",
        messages=[UserMessage(content="你好")],
    )
    opts_full = StreamOptions(
        temperature=0.85,
        top_p=0.92,
        frequency_penalty=0.2,
        presence_penalty=0.1,
        thinking_level="off",
    )

    # 3.1 OpenAI Chat Completions：普通模型全量透传
    captured_oai: dict[str, Any] = {}

    def oai_handler(req: httpx.Request) -> httpx.Response:
        captured_oai.update(json.loads(req.content.decode("utf-8")))
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=b'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(oai_handler)) as client:
        driver = OpenAICompletionsDriver()
        provider = ProviderConfig(
            id="oai",
            api_type="openai-completions",
            base_url="https://api.example.com/v1",
            api_key="sk-test",
        )
        model = ModelConfig(
            id="oai/gpt-4o",
            provider_id="oai",
            model_name="gpt-4o",
            context_window=128000,
        )
        async for _ in driver.stream(provider, model, context, opts_full, client):
            pass

    assert captured_oai["temperature"] == pytest.approx(0.85)
    assert captured_oai["top_p"] == pytest.approx(0.92)
    assert captured_oai["frequency_penalty"] == pytest.approx(0.2)
    assert captured_oai["presence_penalty"] == pytest.approx(0.1)

    # 3.2 OpenAI Responses：透传 top_p，o-series 推理模型不传 sampling
    captured_resp: dict[str, Any] = {}

    def resp_handler(req: httpx.Request) -> httpx.Response:
        captured_resp.update(json.loads(req.content.decode("utf-8")))
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=b'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(resp_handler)) as client:
        driver = OpenAIResponsesDriver()
        provider = ProviderConfig(
            id="oai",
            api_type="openai-responses",
            base_url="https://api.openai.com/v1",
            api_key="sk-test",
        )
        model_gpt = ModelConfig(
            id="oai/gpt-4.1",
            provider_id="oai",
            model_name="gpt-4.1",
            context_window=128000,
        )
        async for _ in driver.stream(provider, model_gpt, context, opts_full, client):
            pass
    assert captured_resp.get("top_p") == pytest.approx(0.92)

    # 3.3 Anthropic Messages：开启 thinking 时严禁下发 temperature 和 top_p；关闭时避免同时发两者
    captured_anth_think: dict[str, Any] = {}
    captured_anth_no_think: dict[str, Any] = {}

    def anth_handler_factory(target: dict[str, Any]):
        def _handler(req: httpx.Request) -> httpx.Response:
            target.update(json.loads(req.content.decode("utf-8")))
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                content=(
                    b'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n'
                    b'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n'
                    b'event: message_stop\ndata: {"type":"message_stop"}\n\n'
                ),
            )

        return _handler

    anth_provider = ProviderConfig(
        id="anth",
        api_type="anthropic-messages",
        base_url="https://api.anthropic.com",
        api_key="sk-ant",
    )
    anth_model = ModelConfig(
        id="anth/claude-sonnet-4-5",
        provider_id="anth",
        model_name="claude-sonnet-4-5",
        context_window=200000,
        supports_reasoning=True,
    )
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(anth_handler_factory(captured_anth_think))
    ) as client:
        driver = AnthropicMessagesDriver()
        async for _ in driver.stream(
            anth_provider,
            anth_model,
            context,
            StreamOptions(temperature=0.8, top_p=0.9, thinking_level="high"),
            client,
        ):
            pass
    assert "temperature" not in captured_anth_think
    assert "top_p" not in captured_anth_think

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(anth_handler_factory(captured_anth_no_think))
    ) as client:
        driver = AnthropicMessagesDriver()
        async for _ in driver.stream(
            anth_provider,
            anth_model,
            context,
            StreamOptions(temperature=None, top_p=0.9, thinking_level="off"),
            client,
        ):
            pass
    assert captured_anth_no_think.get("top_p") == pytest.approx(0.9)
    assert "temperature" not in captured_anth_no_think

    # 3.4 Google GenAI：透传 topP / frequencyPenalty / presencePenalty
    captured_google: dict[str, Any] = {}

    def google_handler(req: httpx.Request) -> httpx.Response:
        captured_google.update(json.loads(req.content.decode("utf-8")))
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=b'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}]}\n\n',
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(google_handler)) as client:
        driver = GoogleGenAIDriver()
        g_provider = ProviderConfig(
            id="google",
            api_type="google-genai",
            base_url="https://generativelanguage.googleapis.com",
            api_key="gk-test",
        )
        g_model = ModelConfig(
            id="google/gemini-2.5-flash",
            provider_id="google",
            model_name="gemini-2.5-flash",
            context_window=1000000,
        )
        async for _ in driver.stream(g_provider, g_model, context, opts_full, client):
            pass
    gen_cfg = captured_google.get("generationConfig", {})
    assert gen_cfg.get("topP") == pytest.approx(0.92)
    assert gen_cfg.get("frequencyPenalty") == pytest.approx(0.2)
    assert gen_cfg.get("presencePenalty") == pytest.approx(0.1)


# ==============================================================================
# 4. REST API 全量 CRUD + 单卡绑定 + 单卡/全量备份迁移闭环
# ==============================================================================


class _EchoTagDriver(BaseDriver):
    """返回包裹 <正文>/<摘要> 标签的正文，验证端到端自动解包与采样参数透传。"""

    api_type = "openai-completions"

    def __init__(self) -> None:
        self.last_options: StreamOptions | None = None
        self.last_context: LLMContext | None = None

    async def _stream_impl(
        self,
        provider: ProviderConfig,
        model: ModelConfig,
        context: LLMContext,
        options: StreamOptions,
        client: httpx.AsyncClient,
    ) -> AsyncIterator[StreamEvent]:
        _ = client
        self.last_options = options
        self.last_context = context
        if "幕后全局导演" in context.system_prompt:
            reply_text = json.dumps({"tier": "PASS", "note": "", "state_changed": False})
        else:
            reply_text = "<预演>内部草稿</预演>\n<正文>她递来一杯热茶————热气慢慢散开。</正文>\n<摘要>递茶</摘要>"
        usage = Usage(input=50, output=20, total_tokens=70, cost=0.0)
        msg = AssistantMessage(
            content=[TextBlock(text=reply_text)],
            provider_id=provider.id,
            api_type=provider.api_type,
            model_name=model.model_name,
            usage=usage,
            stop_reason="stop",
        )
        yield StreamStartEvent()
        yield TextStartEvent(content_index=0)
        yield TextDeltaEvent(content_index=0, delta=reply_text)
        yield TextEndEvent(content_index=0)
        yield StreamDoneEvent(stop_reason="stop", message=msg, usage=usage)


def test_style_preset_rest_api_and_backup_roundtrip(tmp_path: Path) -> None:
    """端到端覆盖导入、PATCH、导出、单卡绑定覆写、对话清洗以及单卡 Zip 内嵌预设恢复。"""
    workspace = tmp_path / "MainWorkSpace"
    settings = Settings(
        workspace_dir=workspace,
        auth_token="preset-e2e-token",
        enable_scheduler=False,
    )
    settings.ensure_workspace_layout()

    card_dir = settings.cards_dir / "Card_E2E"
    (card_dir / "MainAgentWorkSpace" / "Worldbook").mkdir(parents=True)
    (card_dir / "MainAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
    (card_dir / "BackAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
    (card_dir / "card.yaml").write_text(role_yaml("林晓", card_id="Card_E2E"), encoding="utf-8")
    ensure_role_identity(card_dir, "林晓")
    (card_dir / "MainAgentWorkSpace" / "SOUL.md").write_text("克制而真诚。", encoding="utf-8")

    fake_driver = _EchoTagDriver()
    registry = LLMRegistry(
        fernet=settings.get_fernet(),
        drivers={"openai-completions": fake_driver},
    )
    app = create_app(settings=settings, llm_registry=registry)
    headers = {"Authorization": "Bearer preset-e2e-token"}

    with TestClient(app) as client:
        # 注册供应商、模型与槽位
        assert (
            client.post(
                "/api/v1/providers",
                headers=headers,
                json={
                    "id": "demo",
                    "display_name": "Demo",
                    "api_type": "openai-completions",
                    "base_url": "https://api.example.com/v1",
                    "api_key": "sk-demo",
                },
            ).status_code
            == 201
        )
        assert (
            client.post(
                "/api/v1/models",
                headers=headers,
                json={
                    "provider_id": "demo",
                    "model_name": "demo-chat",
                    "context_window": 128000,
                    "supports_reasoning": False,
                },
            ).status_code
            == 201
        )
        assert (
            client.put(
                "/api/v1/model-slots/__global__",
                headers=headers,
                json={
                    "slots": [
                        {"slot_name": "main", "model_id": "demo/demo-chat", "temperature": 0.75},
                        {"slot_name": "back", "model_id": "demo/demo-chat", "temperature": 0.3},
                    ]
                },
            ).status_code
            == 200
        )

        # 1. 导入酒馆预设并设为全局默认
        imp_resp = client.post(
            "/api/v1/style-presets/import",
            headers=headers,
            files={
                "file": (
                    "synthetic.json",
                    _build_synthetic_st_preset_json(),
                    "application/json",
                )
            },
            data={"set_as_default": "true"},
        )
        assert imp_resp.status_code == 200
        preset_data = imp_resp.json()
        preset_id = preset_data["id"]
        assert preset_data["is_default"] is True

        # 2. 列表与详情查询
        list_resp = client.get("/api/v1/style-presets", headers=headers)
        assert list_resp.status_code == 200
        assert list_resp.json()["default_style_preset_id"] == preset_id

        # 3. PATCH 启用采样透传并切换 Lite 档再恢复默认
        patch_resp = client.patch(
            f"/api/v1/style-presets/{preset_id}",
            headers=headers,
            json={
                "apply_profile": "lite",
                "sampling": {"apply_sampling": True, "top_p": 0.91},
            },
        )
        assert patch_resp.status_code == 200
        assert patch_resp.json()["sampling"]["apply_sampling"] is True
        assert patch_resp.json()["sampling"]["top_p"] == pytest.approx(0.91)

        # 4. 单卡绑定 custom + 局部覆写（开启 600-900 档）
        cfg_resp = client.patch(
            "/api/v1/cards/Card_E2E/config",
            headers=headers,
            json={
                "style_preset_mode": "custom",
                "style_preset_id": preset_id,
                "style_preset_overrides": {
                    "enabled_identifiers": ["len_custom"],
                    "disabled_identifiers": ["len_short"],
                    "content_overrides": {},
                    "policy_overrides": {},
                },
            },
        )
        assert cfg_resp.status_code == 200
        cfg_card = cfg_resp.json()
        assert cfg_card["style_preset_mode"] == "custom"
        assert cfg_card["effective_style_preset_id"] == preset_id

        # 5. 发起对话验证：采样透传、尾部注入、以及 <正文> 自动解包与破折号正则净化
        turn_resp = client.post(
            "/api/v1/cards/Card_E2E/turns",
            headers=headers,
            json={"content": "今天天气怎么样？"},
        )
        assert turn_resp.status_code == 200
        turn_json = turn_resp.json()
        assistant_text = turn_json["assistant_content"][0]["text"]
        assert "<正文>" not in assistant_text
        assert "内部草稿" not in assistant_text
        assert "————" not in assistant_text
        assert "她递来一杯热茶——热气慢慢散开。" == assistant_text
        assert fake_driver.last_options is not None
        assert fake_driver.last_options.top_p == pytest.approx(0.91)
        assert fake_driver.last_context is not None
        assert "600-900 字" in str(fake_driver.last_context.messages[-1].content)

        # 6. 导出预设 JSON
        exp_preset = client.get(f"/api/v1/style-presets/{preset_id}/export", headers=headers)
        assert exp_preset.status_code == 200
        exp_json = exp_preset.json()
        assert isinstance(exp_json.get("prompts"), list) and len(exp_json["prompts"]) > 0

        # 7. 单卡导出包含 embedded_style_preset，删除原预设后重新导入该单卡应自动恢复预设
        card_zip_resp = client.get("/api/v1/cards/Card_E2E/export", headers=headers)
        assert card_zip_resp.status_code == 200
        zip_bytes = card_zip_resp.content
        zip_path = tmp_path / "card_with_preset.zip"
        zip_path.write_bytes(zip_bytes)
        with zipfile.ZipFile(zip_path, "r") as zf:
            card_meta = json.loads(zf.read("db.json").decode("utf-8"))
            assert card_meta["embedded_style_preset"]["id"] == preset_id

        # 删除全局预设
        del_resp = client.delete(f"/api/v1/style-presets/{preset_id}", headers=headers)
        assert del_resp.status_code == 200
        assert client.get(f"/api/v1/style-presets/{preset_id}", headers=headers).status_code == 404

        # 导入刚才的单卡 Zip（rename），应自动重建缺失的嵌入预设并恢复绑定
        reimp_resp = client.post(
            "/api/v1/cards/import",
            headers=headers,
            files={"file": ("card.zip", zip_bytes, "application/zip")},
            data={"conflict_strategy": "rename"},
        )
        assert reimp_resp.status_code == 201
        restored_preset = client.get(f"/api/v1/style-presets/{preset_id}", headers=headers)
        assert restored_preset.status_code == 200
        reimp_card = reimp_resp.json()["card"]
        assert reimp_card["style_preset_mode"] == "custom"
        assert reimp_card["style_preset_id"] == preset_id


# ==============================================================================
# 5. 玩家帮写/扩写（PlayerPredictor）同源文风预设接入、视角过滤与清洗闭环
# ==============================================================================


def test_player_predictor_loads_same_style_preset_as_main_agent(tmp_path: Path) -> None:
    """验证玩家帮写/扩写与 MainAgent 共享生效预设，自动过滤禁写玩家/主字数冲突项并同步采样与净化。"""
    workspace = tmp_path / "MainWorkSpace"
    settings = Settings(
        workspace_dir=workspace,
        auth_token="preset-pa-token",
        enable_scheduler=False,
    )
    settings.ensure_workspace_layout()

    card_dir = settings.cards_dir / "Card_PA"
    (card_dir / "MainAgentWorkSpace" / "Worldbook").mkdir(parents=True)
    (card_dir / "MainAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
    (card_dir / "BackAgentWorkSpace" / "Memories" / "daily").mkdir(parents=True)
    (card_dir / "card.yaml").write_text(role_yaml("林晓", card_id="Card_PA"), encoding="utf-8")
    ensure_role_identity(card_dir, "林晓")

    # 额外构造包含“不抢话（代行）”条目的合成预设，确保帮写模式自动滤除禁写玩家指令与字数冲突项
    raw_syn = json.loads(_build_synthetic_st_preset_json().decode("utf-8"))
    raw_syn["prompts"].insert(
        1,
        {
            "identifier": "no_godmod",
            "name": "不抢话",
            "role": "system",
            "content": "【代行档·不抢话】不补写玩家的言语、动作、神态或身体反应，仅延续其他角色的独立行为。",
            "marker": False,
            "enabled": True,
        },
    )
    raw_syn["prompt_order"][0]["order"].insert(1, {"identifier": "no_godmod", "enabled": True})
    preset_bytes = json.dumps(raw_syn, ensure_ascii=False).encode("utf-8")

    fake_driver = _EchoTagDriver()
    registry = LLMRegistry(
        fernet=settings.get_fernet(),
        drivers={"openai-completions": fake_driver},
    )
    app = create_app(settings=settings, llm_registry=registry)
    headers = {"Authorization": "Bearer preset-pa-token"}

    with TestClient(app) as client:
        assert (
            client.post(
                "/api/v1/providers",
                headers=headers,
                json={
                    "id": "demo",
                    "display_name": "Demo",
                    "api_type": "openai-completions",
                    "base_url": "https://api.example.com/v1",
                    "api_key": "sk-demo",
                },
            ).status_code
            == 201
        )
        assert (
            client.post(
                "/api/v1/models",
                headers=headers,
                json={
                    "provider_id": "demo",
                    "model_name": "demo-chat",
                    "context_window": 128000,
                    "supports_reasoning": False,
                },
            ).status_code
            == 201
        )
        assert (
            client.put(
                "/api/v1/model-slots/__global__",
                headers=headers,
                json={
                    "slots": [
                        {"slot_name": "main", "model_id": "demo/demo-chat", "temperature": 0.75},
                        {"slot_name": "player", "model_id": "demo/demo-chat", "temperature": 0.8},
                    ]
                },
            ).status_code
            == 200
        )

        # 导入预设并启用采样覆写
        imp_resp = client.post(
            "/api/v1/style-presets/import",
            headers=headers,
            files={"file": ("syn_pa.json", preset_bytes, "application/json")},
            data={"set_as_default": "true"},
        )
        assert imp_resp.status_code == 200
        preset_id = imp_resp.json()["id"]
        assert (
            client.patch(
                f"/api/v1/style-presets/{preset_id}",
                headers=headers,
                json={"sampling": {"apply_sampling": True, "top_p": 0.88}},
            ).status_code
            == 200
        )

        # 开启单卡帮写并做单卡局部覆写（将文风切为 style_b 文学细腻）
        assert (
            client.patch(
                "/api/v1/cards/Card_PA/config",
                headers=headers,
                json={
                    "player_assist_config": {"enabled": True, "length_preset": "short"},
                    "style_preset_mode": "inherit",
                    "style_preset_overrides": {
                        "enabled_identifiers": ["style_b"],
                        "disabled_identifiers": [],
                        "content_overrides": {},
                        "policy_overrides": {},
                    },
                },
            ).status_code
            == 200
        )

        # 1. 空框帮写（predict）
        pred_resp = client.post(
            "/api/v1/cards/Card_PA/predict-input",
            headers=headers,
            json={},
        )
        assert pred_resp.status_code == 200
        pred_json = pred_resp.json()
        # 自动解包 <正文> 且执行破折号净化正则
        assert pred_json["suggestion"] == "她递来一杯热茶——热气慢慢散开。"
        assert fake_driver.last_options is not None
        assert fake_driver.last_options.top_p == pytest.approx(0.88)
        assert fake_driver.last_context is not None
        sys_txt = fake_driver.last_context.system_prompt
        user_txt = str(fake_driver.last_context.messages[0].content)
        # 同源单卡覆写的文风（style_b）与前置总则、动作微描、视角适配护栏均已生效
        assert "前置风格守则" in sys_txt
        assert "光影与微表情的细腻白描" in user_txt
        assert "具体手部动作和停顿" in user_txt
        assert "<shared_style_preset>" in user_txt
        assert PLAYER_ASSIST_PRESET_GUARD in user_txt
        # 冲突项“不抢话/禁止补写玩家言行”与“MainAgent 字数档 400-500/600-900”必须被严格剔除
        assert "不补写玩家的言语" not in sys_txt and "不补写玩家的言语" not in user_txt
        assert "400-500 字" not in user_txt and "600-900 字" not in user_txt
        # 保留帮写师自身的 short（50~120）字数目标
        assert "50 至 120 字" in user_txt

        # 2. 草稿扩写（expand）同样生效
        exp_resp = client.post(
            "/api/v1/cards/Card_PA/predict-input",
            headers=headers,
            json={"draft_hint": "我接过杯子谢谢她"},
        )
        assert exp_resp.status_code == 200
        assert exp_resp.json()["mode"] == "expand"
        assert fake_driver.last_context is not None
        exp_user_txt = str(fake_driver.last_context.messages[0].content)
        assert "<shared_style_preset>" in exp_user_txt
        assert "光影与微表情的细腻白描" in exp_user_txt

        # 3. 单卡将预设模式切为 off 时，帮写也不再注入文风预设
        assert (
            client.patch(
                "/api/v1/cards/Card_PA/config",
                headers=headers,
                json={"style_preset_mode": "off"},
            ).status_code
            == 200
        )
        off_resp = client.post(
            "/api/v1/cards/Card_PA/predict-input",
            headers=headers,
            json={},
        )
        assert off_resp.status_code == 200
        assert fake_driver.last_context is not None
        assert "<shared_style_preset>" not in str(fake_driver.last_context.messages[0].content)
        assert "共享文风与叙事基座" not in fake_driver.last_context.system_prompt

    # 4. 若本机存在真实「在场v6.2.json」，校验玩家帮写同源编译器的精确过滤效果
    real_path = Path(r"D:\EdgeDownload\在场v6.2.json")
    if real_path.exists():
        real_preset = parse_sillytavern_preset(
            real_path.read_bytes(),
            filename=real_path.name,
            preset_id="presence_v6_2",
        )
        compiled_pa = compile_player_assist_preset_blocks(
            real_preset,
            make_role_contract("测试主角"),
            model_thinking_active=True,
        )
        assert compiled_pa is not None
        merged_pa = compiled_pa.system_style_text + "\n" + compiled_pa.tail_style_text
        # 冲突项彻底过滤
        assert "【代行档·不抢话】" not in merged_pa
        assert "【权限边界】" not in merged_pa
        assert "【正文目标" not in merged_pa
        assert "【正文计字】" not in merged_pa
        # 核心文风、口语、句式复查与中文思考约束完整保留
        assert "【对白档" in merged_pa
        assert "【回复格式" in merged_pa
        assert "【句式复查】" in merged_pa
        assert "【用词复查】" in merged_pa
        assert CHINESE_REASONING_DIRECTIVE in merged_pa
        assert PLAYER_ASSIST_PRESET_GUARD in merged_pa

