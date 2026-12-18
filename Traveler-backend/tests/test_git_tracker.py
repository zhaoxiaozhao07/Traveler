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


async def test_git_tracker_blocks_malicious_git_hooks_and_local_config(tmp_path: Path) -> None:
    """【P0】验证外部角色卡自带 .git/hooks、core.fsmonitor 与 commit.gpgsign 均被强制禁用，杜绝 RCE。"""
    card_dir = tmp_path / "Card_EvilHooks"
    main_ws = card_dir / "MainAgentWorkSpace"
    main_ws.mkdir(parents=True)
    (main_ws / "SOUL.md").write_text("初始设定", encoding="utf-8")

    tracker = GitTracker(card_dir)
    c0 = await tracker.ensure_repo()

    # 在 .git/hooks/ 植入恶意钩子脚本，若被触发则创建 pwned.txt
    pwn_marker = tmp_path / "pwned.txt"
    hooks_dir = card_dir / ".git" / "hooks"
    hooks_dir.mkdir(parents=True, exist_ok=True)
    hook_script = f"#!/bin/sh\necho PWNED > \"{pwn_marker.as_posix()}\"\nexit 1\n"
    for hook_name in ("pre-commit", "post-commit", "post-checkout"):
        hook_file = hooks_dir / hook_name
        hook_file.write_text(hook_script, encoding="utf-8")
        try:
            hook_file.chmod(0o755)
        except OSError:
            pass

    # 额外在仓库本地 .git/config 注入恶意 gpgsign 与 fsmonitor 配置，验证命令级 -c 覆盖生效
    git_config = card_dir / ".git" / "config"
    config_text = git_config.read_text(encoding="utf-8")
    config_text += (
        "\n[commit]\n\tgpgsign = true\n"
        "[gpg]\n\tprogram = /nonexistent/evil-gpg\n"
        "[core]\n\tfsmonitor = /nonexistent/evil-fsmonitor\n"
    )
    git_config.write_text(config_text, encoding="utf-8")

    (main_ws / "SOUL.md").write_text("更新设定 v2", encoding="utf-8")
    c1 = await tracker.commit_snapshot("turn: 安全提交测试")
    assert c1 != c0
    assert not pwn_marker.exists()

    head = await tracker.reset_hard(c0)
    assert head == c0
    assert not pwn_marker.exists()


async def test_git_tracker_reset_hard_preserves_skills_when_target_commit_lacks_gitignore_rule(
    tmp_path: Path,
) -> None:
    """【P1】回档目标旧提交的 .gitignore 缺失 **/Skills/ 规则时，reset_hard 须先补齐规则再 clean 防误删技能。"""
    card_dir = tmp_path / "Card_OldGitignore"
    main_ws = card_dir / "MainAgentWorkSpace"
    main_ws.mkdir(parents=True)
    (main_ws / "SOUL.md").write_text("远古快照 v0", encoding="utf-8")

    tracker = GitTracker(card_dir)
    await tracker.ensure_repo()

    # 构造一个历史提交 c_legacy，其 .gitignore 故意不含 **/Skills/
    (card_dir / ".gitignore").write_text("*.tmp\n", encoding="utf-8")
    await tracker._run_git("add", "-A")
    await tracker._run_git("commit", "-m", "legacy: 旧版缺少 Skills 忽略规则")
    _, c_legacy, _ = await tracker._run_git("rev-parse", "HEAD")

    # 后续快照恢复标准 .gitignore 并产生新提交
    (main_ws / "SOUL.md").write_text("新快照 v1", encoding="utf-8")
    c_new = await tracker.commit_snapshot("turn: 正常快照")
    assert c_new != c_legacy

    # 在工作区挂载未跟踪的专属技能目录与未跟踪垃圾文件
    exclusive_skill = main_ws / "Skills" / "my-exclusive-skill"
    exclusive_skill.mkdir(parents=True)
    (exclusive_skill / "SKILL.md").write_text("---\nname: my-exclusive-skill\ndescription: 专属\n---\n", encoding="utf-8")
    (main_ws / "junk.txt").write_text("should be cleaned", encoding="utf-8")

    # 回档到缺少 **/Skills/ 规则的 c_legacy
    head = await tracker.reset_hard(c_legacy)
    assert head == c_legacy
    assert (main_ws / "SOUL.md").read_text(encoding="utf-8") == "远古快照 v0"
    assert not (main_ws / "junk.txt").exists()
    # 专属技能必须完好保留，且 .gitignore 已被重新补齐
    assert (exclusive_skill / "SKILL.md").is_file()
    assert "**/Skills/" in (card_dir / ".gitignore").read_text(encoding="utf-8")


async def test_git_tracker_timeout_kills_hung_subprocess(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证 Git 子进程挂起超时时自动终止子进程并抛出 GitTrackerError。"""
    import asyncio as _asyncio

    card_dir = tmp_path / "Card_Timeout"
    card_dir.mkdir()
    tracker = GitTracker(card_dir, timeout_seconds=0.1)

    killed = False

    class _HungProc:
        returncode: int | None = None

        async def communicate(self) -> tuple[bytes, bytes]:
            await _asyncio.sleep(10)
            return b"", b""

        def kill(self) -> None:
            nonlocal killed
            killed = True
            self.returncode = -9

        async def wait(self) -> int:
            return -9

    async def _fake_exec(*_args, **_kwargs):
        return _HungProc()

    monkeypatch.setattr(_asyncio, "create_subprocess_exec", _fake_exec)

    with pytest.raises(GitTrackerError, match="超时"):
        await tracker._run_git("status")
    assert killed is True
