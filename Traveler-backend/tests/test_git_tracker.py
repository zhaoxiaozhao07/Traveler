"""隐式 Git 仓库追踪器单元测试（覆盖初始化、.gitignore、快照、回档与 Skills 保留）。"""

from __future__ import annotations

from pathlib import Path

import pytest

from app.engine.git_tracker import REQUIRED_GITIGNORE_ENTRIES, GitTracker, GitTrackerError


async def test_git_tracker_init_commit_and_reset_preserves_ignored_skills(tmp_path: Path) -> None:
    """验证初始化、三点提交、reset --hard 回档以及 .gitignore 保护的 Skills 目录不被清理。"""
    card_dir = tmp_path / "Card_001"
    main_ws = card_dir / "MainAgentWorkSpace"
    back_ws = card_dir / "BackAgentWorkSpace"
    (main_ws / "Worldbook").mkdir(parents=True)
    (back_ws / "Memories").mkdir(parents=True)
    # 模拟挂载的 Skills 目录（应被 .gitignore 忽略且 reset/clean 后仍保留）
    skills_dir = main_ws / "Skills" / "Skill_001"
    skills_dir.mkdir(parents=True)
    (skills_dir / "SKILL.md").write_text("---\nname: demo\ndescription: demo\n---\n", encoding="utf-8")
    (main_ws / "SOUL.md").write_text("初始人设 v1", encoding="utf-8")

    tracker = GitTracker(card_dir)
    c0 = await tracker.ensure_repo()
    assert len(c0) == 40

    gitignore_text = (card_dir / ".gitignore").read_text(encoding="utf-8")
    for required in REQUIRED_GITIGNORE_ENTRIES:
        assert required in gitignore_text

    # 无改动时 commit_snapshot 不产生多余空提交
    assert await tracker.commit_snapshot("no-op") == c0

    # 模拟 BackAgent 解封世界书（post_back_commit）
    (main_ws / "Worldbook" / "银钟塔.md").write_text("# 银钟塔\n午夜钟声响起", encoding="utf-8")
    c_back = await tracker.commit_snapshot("director: 解封银钟塔设定")
    assert c_back != c0

    # 模拟 MainAgent 更新记忆并产生未跟踪临时文件（post_turn_commit）
    (main_ws / "SOUL.md").write_text("改动后的人设 v2", encoding="utf-8")
    (main_ws / "extra.md").write_text("后续产物", encoding="utf-8")
    c_turn = await tracker.commit_snapshot("turn: 第 1 轮完成")
    assert c_turn != c_back
    changed = await tracker.list_changed_files(c0, c_turn)
    assert any("银钟塔.md" in p for p in changed)

    # 额外创建一个未提交的野文件
    (main_ws / "untracked_junk.md").write_text("junk", encoding="utf-8")

    # 1) 模拟 main_only 重生成：回退到 post_back_commit
    head = await tracker.reset_hard(c_back)
    assert head == c_back
    assert (main_ws / "Worldbook" / "银钟塔.md").exists()
    assert (main_ws / "SOUL.md").read_text(encoding="utf-8") == "初始人设 v1"
    assert not (main_ws / "extra.md").exists()
    assert not (main_ws / "untracked_junk.md").exists()
    # 被 .gitignore 忽略的 Skills 必须完好保留
    assert (skills_dir / "SKILL.md").exists()

    # 2) 模拟 full_turn 重生成 / Rewind：回退到初始快照 c0
    head0 = await tracker.reset_hard(c0)
    assert head0 == c0
    assert not (main_ws / "Worldbook" / "银钟塔.md").exists()
    assert (skills_dir / "SKILL.md").exists()


async def test_git_tracker_invalid_commit_raises(tmp_path: Path) -> None:
    """回档至不存在的 SHA 应明确抛出 GitTrackerError。"""
    tracker = GitTracker(tmp_path / "Card_002")
    await tracker.ensure_repo()
    with pytest.raises(GitTrackerError):
        await tracker.reset_hard("0" * 40)
