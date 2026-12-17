"""Skill 加载器与校验器（skill_loader.py）单元测试：对齐 agentskills / skills-ref 与 L1/L2/L3。"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

from app.sandbox.skill_loader import (
    MAX_L2_RESOURCE_ENTRIES,
    SkillParseError,
    SkillPathViolationError,
    discover_skills,
    load_l2_skill,
    parse_skill_md,
    render_l1_catalog,
    resolve_l3_script,
    sync_shared_symlinks,
    validate_skill_dir,
)


def _write_skill(
    parent_dir: Path,
    dir_name: str,
    *,
    md_filename: str = "SKILL.md",
    frontmatter: str,
    body: str = "# 使用指南\n按步骤执行脚本。\n",
) -> Path:
    """在指定目录下构造测试技能目录与 SKILL.md。"""
    skill_dir = parent_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / md_filename).write_text(
        f"---\n{frontmatter.strip()}\n---\n\n{body}",
        encoding="utf-8",
    )
    return skill_dir


def test_sync_shared_symlinks_preserve_local_and_clean_dangling(tmp_path: Path) -> None:
    """验证共享技能同步：保留同名专属技能、清理失效悬空链接。"""
    global_dir = tmp_path / "global_skills"
    agent_dir = tmp_path / "agent_skills"
    global_dir.mkdir()
    agent_dir.mkdir()

    _write_skill(
        global_dir,
        "weather-check",
        frontmatter="name: weather-check\ndescription: 查询实时天气",
    )
    _write_skill(
        global_dir,
        "dice-roll",
        frontmatter="name: dice-roll\ndescription: 全局骰子技能",
    )
    # 角色卡同名专属技能，绝不能被全局共享链接覆盖
    _write_skill(
        agent_dir,
        "dice-roll",
        frontmatter="name: dice-roll\ndescription: 角色卡专属定制骰子",
    )

    synced = sync_shared_symlinks(global_dir, agent_dir)
    assert synced == ["weather-check"]
    assert (agent_dir / "weather-check" / "SKILL.md").is_file()

    # 确认专属技能完好无损
    local_meta, _ = parse_skill_md(agent_dir / "dice-roll" / "SKILL.md")
    assert local_meta.description == "角色卡专属定制骰子"

    # 删除全局 weather-check 后重新同步，悬空链接应被自动清理
    shutil.rmtree(global_dir / "weather-check")
    synced_after = sync_shared_symlinks(global_dir, agent_dir)
    assert synced_after == []
    assert not (agent_dir / "weather-check").exists()
    assert not (agent_dir / "weather-check").is_symlink()


@pytest.mark.skipif(os.name != "nt", reason="仅在 Windows 上验证 WinError 1314 自动降级为 Junction")
def test_sync_shared_symlinks_windows_junction_fallback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """模拟 Windows 无开发者模式权限（WinError 1314）时自动回退为 Directory Junction。"""
    global_dir = tmp_path / "global_skills"
    agent_dir = tmp_path / "agent_skills"
    global_dir.mkdir()
    agent_dir.mkdir()

    _write_skill(
        global_dir,
        "calendar-helper",
        frontmatter="name: calendar-helper\ndescription: 行程日历助手",
    )

    def _raise_winerror_1314(*_args, **_kwargs):
        err = OSError("客户端没有所需的特权")
        err.winerror = 1314  # type: ignore[attr-defined]
        raise err

    monkeypatch.setattr(os, "symlink", _raise_winerror_1314)

    synced = sync_shared_symlinks(global_dir, agent_dir)
    assert synced == ["calendar-helper"]
    link_dir = agent_dir / "calendar-helper"
    assert link_dir.is_dir()
    assert link_dir.is_junction()
    assert (link_dir / "SKILL.md").is_file()

    # 删除源目录后，再次同步应安全移除悬空 Junction
    shutil.rmtree(global_dir / "calendar-helper")
    assert sync_shared_symlinks(global_dir, agent_dir) == []
    assert not link_dir.exists()
    assert not link_dir.is_junction()


def test_parse_skill_md_colon_fallback_and_allowed_env(tmp_path: Path) -> None:
    """验证含冒号标量回退解析、metadata 值强转字符串以及 rp_daemon_allowed_env 过滤。"""
    skill_dir = _write_skill(
        tmp_path,
        "weather-lookup",
        frontmatter="""
name: weather-lookup
description: Use this skill when: user asks about city weather: rain or temperature
license: Apache-2.0
compatibility: Requires Python 3.12+ and uv
allowed-tools: Bash(uv:*) Read
metadata:
  version: 1.0
  enabled: true
  empty_field:
  rp_daemon_allowed_env: "WEATHER_CITY, CUSTOM_BASE_URL, bad_var, 123INVALID, WEATHER_CITY"
""",
        body="## 执行说明\n调用 scripts/query.py 获取天气。\n",
    )

    meta, body = parse_skill_md(skill_dir / "SKILL.md", is_shared=True)
    assert meta.name == "weather-lookup"
    assert "user asks about city weather: rain or temperature" in meta.description
    assert meta.license == "Apache-2.0"
    assert meta.compatibility == "Requires Python 3.12+ and uv"
    assert meta.allowed_tools == "Bash(uv:*) Read"
    assert meta.metadata["version"] == "1.0"
    assert meta.metadata["enabled"] == "True"
    assert meta.metadata["empty_field"] == ""
    assert all(isinstance(k, str) and isinstance(v, str) for k, v in meta.metadata.items())
    assert meta.allowed_env == ("WEATHER_CITY", "CUSTOM_BASE_URL")
    assert meta.is_shared is True
    assert "scripts/query.py" in body

    # 缺少 Frontmatter 或缺少必填字段抛出 SkillParseError
    bad_md = tmp_path / "broken.md"
    bad_md.write_text("# 无 Frontmatter\n", encoding="utf-8")
    with pytest.raises(SkillParseError):
        parse_skill_md(bad_md)


def test_validate_skill_dir_skills_ref_rules_and_nfkc(tmp_path: Path) -> None:
    """完整验证 skills-ref 规范：6 个顶层键限制、NFKC 名称与目录匹配、长度与字符集限制。"""
    # 1. 合规 ASCII 与中文技能
    ok_ascii = _write_skill(
        tmp_path,
        "pdf-reader",
        frontmatter="name: pdf-reader\ndescription: 读取并解析 PDF 文档\ncompatibility: Requires uv",
    )
    assert validate_skill_dir(ok_ascii) == []

    ok_zh = _write_skill(
        tmp_path,
        "天气查询",
        frontmatter="name: 天气查询\ndescription: 查询指定城市的实时天气",
    )
    assert validate_skill_dir(ok_zh) == []

    # 2. NFKC 归一化：NFD 组合音标 cafe\u0301 与 NFC 目录名 caf\u00e9 视为一致
    nfkc_dir = _write_skill(
        tmp_path,
        "caf\u00e9",
        frontmatter="name: cafe\u0301\ndescription: 咖啡馆助手",
    )
    assert validate_skill_dir(nfkc_dir) == []

    # 3. 禁止非标准顶层字段（例如非法顶层 allowed-env）
    extra_key_dir = _write_skill(
        tmp_path,
        "bad-extra",
        frontmatter="name: bad-extra\ndescription: 测试非法顶层键\nallowed-env: FOO",
    )
    extra_issues = validate_skill_dir(extra_key_dir)
    assert any(i.level == "error" and "allowed-env" in i.message for i in extra_issues)

    # 4. 非法 name（大写、双连字符、下划线、与父目录不匹配）
    bad_name_dir = _write_skill(
        tmp_path,
        "mismatch-dir",
        frontmatter="name: Bad__Name--1\ndescription: 测试非法名称",
    )
    name_issues = validate_skill_dir(bad_name_dir)
    assert len([i for i in name_issues if i.level == "error"]) >= 4

    # 5. description 超 1024 字符与 compatibility 超 500 字符报错
    long_dir = _write_skill(
        tmp_path,
        "too-long",
        frontmatter=(
            f"name: too-long\n"
            f"description: {'a' * 1025}\n"
            f"compatibility: {'b' * 501}"
        ),
    )
    long_issues = validate_skill_dir(long_dir)
    assert any("1024" in i.message for i in long_issues)
    assert any("500" in i.message for i in long_issues)


def test_discover_skills_and_l1_l2_l3_progressive_disclosure(tmp_path: Path) -> None:
    """验证 discover_skills 兼容大小写文件名、L1 转义/空省略、L2 50 条资源上限与 L3 脚本防逃逸。"""
    global_dir = tmp_path / "global_skills"
    agent_dir = tmp_path / "agent_skills"
    global_dir.mkdir()
    agent_dir.mkdir()

    # 全局技能使用大写 SKILL.md
    shared = _write_skill(
        global_dir,
        "zeta-tool",
        md_filename="SKILL.md",
        frontmatter="name: zeta-tool\ndescription: 处理 <XML> & 特殊符号",
        body="步骤 1：运行脚本。",
    )
    (shared / "scripts").mkdir()
    (shared / "scripts" / "run.py").write_text("print('ok')\n", encoding="utf-8")

    # 专属技能使用小写 skill.md，且写入超过 50 个资源文件验证截断上限
    local = _write_skill(
        agent_dir,
        "alpha-tool",
        md_filename="skill.md",
        frontmatter="name: alpha-tool\ndescription: 本地专属工具",
        body="本地技能正文，不应预读 assets 里的秘密内容。",
    )
    (local / "scripts").mkdir()
    (local / "references").mkdir()
    (local / "assets").mkdir()
    (local / "scripts" / "main.py").write_text("print('hello')\n", encoding="utf-8")
    (local / "references" / "guide.md").write_text("SECRET_UNREAD_REF_CONTENT", encoding="utf-8")
    for idx in range(60):
        (local / "assets" / f"item_{idx:02d}.txt").write_text(f"payload_{idx}", encoding="utf-8")

    sync_shared_symlinks(global_dir, agent_dir)
    skills = discover_skills(agent_dir, global_skills_dir=global_dir)

    # 按名称稳定排序
    assert list(skills.keys()) == ["alpha-tool", "zeta-tool"]
    assert skills["alpha-tool"].is_shared is False
    assert skills["zeta-tool"].is_shared is True

    # L1：空列表返回 ""；有技能时执行 html.escape 且不泄露宿主机路径
    assert render_l1_catalog([]) == ""
    l1_xml = render_l1_catalog(list(skills.values()))
    assert "<available_skills>" in l1_xml
    assert "&lt;XML&gt; &amp; 特殊符号" in l1_xml
    assert str(tmp_path) not in l1_xml

    # L2：剥离 Frontmatter、包装 <skill_content>、列出最多 50 个资源且不预读内容
    l2_xml = load_l2_skill(skills["alpha-tool"])
    assert l2_xml.startswith('<skill_content name="alpha-tool">')
    assert "description: 本地专属工具" not in l2_xml
    assert "SECRET_UNREAD_REF_CONTENT" not in l2_xml
    assert "<skill_resources>" in l2_xml
    resource_block = l2_xml.split("<skill_resources>\n", 1)[1].split("\n</skill_resources>", 1)[0]
    resource_lines = [line for line in resource_block.splitlines() if line.strip()]
    assert len(resource_lines) == MAX_L2_RESOURCE_ENTRIES
    assert "scripts/main.py" in resource_lines
    assert "references/guide.md" in resource_lines

    # L3：合法相对路径解析成功（兼容带或不带 scripts/ 前缀，同时支持共享链接技能）
    resolved_1 = resolve_l3_script(skills["alpha-tool"], "main.py")
    resolved_2 = resolve_l3_script(skills["alpha-tool"], "scripts/main.py")
    assert resolved_1 == resolved_2 == (local / "scripts" / "main.py").resolve()
    resolved_shared = resolve_l3_script(skills["zeta-tool"], "run.py")
    assert resolved_shared == (shared / "scripts" / "run.py").resolve()

    # L3：拦截 .. 穿越与绝对路径
    for bad in ("../SKILL.md", "../references/guide.md", "/etc/passwd", "scripts/../../evil.py"):
        with pytest.raises(SkillPathViolationError):
            resolve_l3_script(skills["alpha-tool"], bad)

    # L3：拦截 scripts/ 内指向外部目录的符号链接或 Junction 逃逸
    outside = tmp_path / "outside_scripts"
    outside.mkdir()
    (outside / "pwn.py").write_text("print('pwn')\n", encoding="utf-8")
    escape_dir = local / "scripts" / "escape"
    try:
        os.symlink(str(outside.resolve()), str(escape_dir), target_is_directory=True)
    except OSError:
        if os.name == "nt":
            subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(escape_dir), str(outside.resolve())],
                capture_output=True,
                check=True,
            )
        else:
            raise

    with pytest.raises(SkillPathViolationError):
        resolve_l3_script(skills["alpha-tool"], "escape/pwn.py")
