"""隐式 Git 仓库追踪器：为每张角色卡提供三点快照提交与原子时空回档能力。"""

from __future__ import annotations

import asyncio
import atexit
import os
import shutil
import subprocess
import tempfile
from contextlib import suppress
from pathlib import Path

REQUIRED_GITIGNORE_ENTRIES: tuple[str, ...] = (
    "**/Skills/",
    "*.tmp",
    "*.bak",
    ".cache/",
)

# 隐式 Git 子进程默认超时上限（秒），防止锁文件或外部异常引发永久挂起
DEFAULT_GIT_TIMEOUT_SECONDS = 30.0

_EMPTY_HOOKS_DIR: Path | None = None


def _get_empty_hooks_dir() -> Path:
    """获取或惰性创建进程专属的空 Git hooks 目录，阻断外部角色卡 .git/hooks 代码执行。"""
    global _EMPTY_HOOKS_DIR
    if _EMPTY_HOOKS_DIR is not None and _EMPTY_HOOKS_DIR.is_dir():
        return _EMPTY_HOOKS_DIR
    created = Path(tempfile.mkdtemp(prefix="rp_daemon_empty_hooks_")).resolve()
    _EMPTY_HOOKS_DIR = created

    def _cleanup(target: Path = created) -> None:
        with suppress(OSError):
            shutil.rmtree(target, ignore_errors=True)

    atexit.register(_cleanup)
    return created


class GitTrackerError(RuntimeError):
    """隐式 Git 操作失败异常。"""


class GitTracker:
    """单张角色卡目录的隐式 Git 封装，通过异步子进程调用系统 git CLI。"""

    def __init__(
        self,
        card_dir: Path,
        *,
        timeout_seconds: float = DEFAULT_GIT_TIMEOUT_SECONDS,
    ) -> None:
        self.card_dir = card_dir.resolve()
        self.timeout_seconds = float(timeout_seconds)
        self._lock = asyncio.Lock()

    async def _run_git(
        self,
        *args: str,
        check: bool = True,
        timeout: float | None = None,
    ) -> tuple[int, str, str]:
        """在角色卡根目录安全执行 git 子进程（禁用 hooks/gpgsign/fsmonitor 并受超时保护）。"""
        effective_timeout = self.timeout_seconds if timeout is None else float(timeout)
        if effective_timeout <= 0:
            raise ValueError("Git 命令超时时间必须大于 0 秒")

        empty_hooks_dir = _get_empty_hooks_dir()
        safe_args: tuple[str, ...] = (
            "-c",
            f"core.hooksPath={empty_hooks_dir}",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.fsmonitor=false",
            *args,
        )

        popen_kwargs: dict[str, object] = {
            "cwd": str(self.card_dir),
            "stdin": asyncio.subprocess.DEVNULL,
            "stdout": asyncio.subprocess.PIPE,
            "stderr": asyncio.subprocess.PIPE,
        }
        if os.name == "nt":
            popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)

        proc = await asyncio.create_subprocess_exec("git", *safe_args, **popen_kwargs)  # type: ignore[arg-type]
        try:
            stdout_b, stderr_b = await asyncio.wait_for(
                proc.communicate(),
                timeout=effective_timeout,
            )
        except TimeoutError as exc:
            with suppress(ProcessLookupError, OSError):
                proc.kill()
            with suppress(Exception):
                await asyncio.wait_for(proc.wait(), timeout=3.0)
            raise GitTrackerError(
                f"git {' '.join(args)} 执行超时（超过 {effective_timeout}s）"
            ) from exc
        except asyncio.CancelledError:
            with suppress(ProcessLookupError, OSError):
                proc.kill()
            with suppress(Exception):
                await asyncio.wait_for(proc.wait(), timeout=3.0)
            raise

        stdout = stdout_b.decode("utf-8", errors="replace").strip()
        stderr = stderr_b.decode("utf-8", errors="replace").strip()
        rc = proc.returncode if proc.returncode is not None else -1
        if check and rc != 0:
            raise GitTrackerError(f"git {' '.join(args)} 失败 (rc={rc}): {stderr or stdout}")
        return rc, stdout, stderr

    def _ensure_gitignore_sync(self) -> bool:
        """校验并补齐 .gitignore 必填规则，返回是否发生写入变更。"""
        gitignore_path = self.card_dir / ".gitignore"
        existing_lines: list[str] = []
        if gitignore_path.exists():
            existing_lines = gitignore_path.read_text(encoding="utf-8").splitlines()

        existing_set = {line.strip() for line in existing_lines if line.strip()}
        missing = [entry for entry in REQUIRED_GITIGNORE_ENTRIES if entry not in existing_set]
        if not missing and gitignore_path.exists():
            return False

        new_lines = list(existing_lines)
        if new_lines and new_lines[-1].strip():
            new_lines.append("")
        if not existing_lines:
            new_lines.append("# 由 RP-Daemon 自动维护的隐式 Git 忽略规则")
        new_lines.extend(missing)
        gitignore_path.write_text("\n".join(new_lines) + "\n", encoding="utf-8")
        return True

    async def ensure_repo(self) -> str:
        """初始化或校验角色卡隐式 Git 仓库、.gitignore 与初始提交，返回当前 HEAD SHA。"""
        async with self._lock:
            self.card_dir.mkdir(parents=True, exist_ok=True)
            git_dir = self.card_dir / ".git"
            if not git_dir.exists():
                rc, _, _ = await self._run_git("init", "-b", "main", check=False)
                if rc != 0:
                    await self._run_git("init")

            # 写入仓库级局部配置，防止宿主机缺失全局 git user 或中文路径转义
            await self._run_git("config", "user.name", "RP-Daemon")
            await self._run_git("config", "user.email", "rp-daemon@local")
            await self._run_git("config", "core.autocrlf", "false")
            await self._run_git("config", "core.quotepath", "false")

            self._ensure_gitignore_sync()

            # 判断是否已有 HEAD 提交
            rc, head_sha, _ = await self._run_git("rev-parse", "--verify", "HEAD", check=False)
            if rc != 0:
                await self._run_git("add", "-A")
                await self._run_git(
                    "commit",
                    "--allow-empty",
                    "-m",
                    "chore: 初始化角色卡隐式快照仓库",
                )
                _, head_sha, _ = await self._run_git("rev-parse", "HEAD")
                return head_sha

            # 若现有仓库尚未把 .gitignore 补齐后的变更纳入跟踪，补一次提交
            _, status_out, _ = await self._run_git("status", "--porcelain")
            if status_out:
                await self._run_git("add", "-A")
                await self._run_git("commit", "-m", "chore: 同步角色卡工作区基线文件")
                _, head_sha, _ = await self._run_git("rev-parse", "HEAD")
            return head_sha

    async def head_commit(self) -> str:
        """获取当前 HEAD 的完整 40 位 commit SHA。"""
        async with self._lock:
            _, sha, _ = await self._run_git("rev-parse", "HEAD")
            return sha

    async def has_changes(self) -> bool:
        """判断工作区当前是否存在未提交的文件改动。"""
        async with self._lock:
            _, status_out, _ = await self._run_git("status", "--porcelain")
            return bool(status_out)

    async def commit_snapshot(self, message: str, *, allow_empty: bool = False) -> str:
        """提交当前工作区全部受控改动快照；若无改动且非 allow_empty 则直接返回现 HEAD SHA。"""
        async with self._lock:
            self._ensure_gitignore_sync()
            await self._run_git("add", "-A")
            _, status_out, _ = await self._run_git("status", "--porcelain")
            if not status_out and not allow_empty:
                _, sha, _ = await self._run_git("rev-parse", "HEAD")
                return sha
            cmd = ["commit", "-m", message]
            if allow_empty:
                cmd.insert(1, "--allow-empty")
            await self._run_git(*cmd)
            _, sha, _ = await self._run_git("rev-parse", "HEAD")
            return sha

    async def reset_hard(self, commit_sha: str) -> str:
        """将角色卡目录原子回档至指定 commit 并清理未跟踪的临时文件（先补齐 .gitignore 再 clean 防误删 Skills）。"""
        async with self._lock:
            # 先校验目标 SHA 合法且为提交对象
            await self._run_git("rev-parse", "--verify", f"{commit_sha}^{{commit}}")
            await self._run_git("reset", "--hard", commit_sha)
            # 先补齐 .gitignore 必填规则再执行 git clean -fd，防止回档目标旧 .gitignore 缺规则误删专属技能
            self._ensure_gitignore_sync()
            await self._run_git("clean", "-fd")
            _, sha, _ = await self._run_git("rev-parse", "HEAD")
            return sha

    async def list_changed_files(self, from_sha: str, to_sha: str) -> list[str]:
        """列出两个快照之间变更的相对文件路径列表。"""
        async with self._lock:
            if from_sha == to_sha:
                return []
            _, out, _ = await self._run_git("diff", "--name-only", from_sha, to_sha)
            return [line.strip() for line in out.splitlines() if line.strip()]
