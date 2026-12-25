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

    async def restore_file_from_commit(self, commit_sha: str, rel_path: str) -> bool:
        """仅将单个受控文件恢复至指定 commit 快照，不影响工作区其他文件。

        - 若目标 commit 包含该文件，则通过 git checkout 精确还原并返回 True；
        - 若目标 commit 不包含该文件（如首轮尚未创建），则删除磁盘现有文件并返回 False。
        """
        normalized = (rel_path or "").replace("\\", "/").strip().lstrip("/")
        if not normalized or ".." in Path(normalized).parts:
            raise ValueError(f"非法的仓库相对路径: {rel_path!r}")
        target_path = (self.card_dir / normalized).resolve()
        target_path.relative_to(self.card_dir)

        async with self._lock:
            await self._run_git("rev-parse", "--verify", f"{commit_sha}^{{commit}}")
            rc, _, _ = await self._run_git("cat-file", "-e", f"{commit_sha}:{normalized}", check=False)
            if rc == 0:
                await self._run_git("checkout", commit_sha, "--", normalized)
                return True
            if target_path.is_file():
                target_path.unlink(missing_ok=True)
            return False

    async def list_changed_files(self, from_sha: str, to_sha: str) -> list[str]:
        """列出两个快照之间变更的相对文件路径列表。"""
        async with self._lock:
            if from_sha == to_sha:
                return []
            _, out, _ = await self._run_git("diff", "--name-only", from_sha, to_sha)
            return [line.strip() for line in out.splitlines() if line.strip()]

    async def list_commits(self, *, limit: int = 50) -> list[dict[str, object]]:
        """获取角色卡隐式仓库最近提交历史（含提交时间、提交说明与改动文件清单）。"""
        safe_limit = max(1, min(200, int(limit)))
        async with self._lock:
            rc, out, _ = await self._run_git(
                "log",
                f"-n{safe_limit}",
                "--format=__COMMIT__%x1f%H%x1f%h%x1f%ct%x1f%s",
                "--name-only",
                check=False,
            )
            if rc != 0 or not out:
                return []

            commits: list[dict[str, object]] = []
            current: dict[str, object] | None = None
            for raw_line in out.splitlines():
                line = raw_line.strip()
                if not line:
                    continue
                if line.startswith("__COMMIT__\x1f"):
                    parts = line.split("\x1f", 4)
                    if len(parts) == 5:
                        _, full_sha, short_sha, ts_str, subject = parts
                        try:
                            ts = int(ts_str)
                        except ValueError:
                            ts = 0
                        current = {
                            "sha": full_sha,
                            "short_sha": short_sha,
                            "timestamp": ts,
                            "message": subject,
                            "files": [],
                        }
                        commits.append(current)
                elif current is not None:
                    files_list = current["files"]
                    if isinstance(files_list, list):
                        files_list.append(line.replace("\\", "/"))
            return commits

    async def show_commit_diff(
        self,
        commit_sha: str,
        *,
        max_patch_chars: int = 200_000,
    ) -> dict[str, object]:
        """读取指定提交的元信息与按文件拆分的统一 Diff 补丁。"""
        cleaned = (commit_sha or "").strip()
        if not cleaned or len(cleaned) > 64 or not all(c in "0123456789abcdefABCDEF" for c in cleaned):
            raise ValueError("非法的 Git Commit SHA")

        async with self._lock:
            await self._run_git("rev-parse", "--verify", f"{cleaned}^{{commit}}")
            _, meta_out, _ = await self._run_git(
                "show",
                "-s",
                "--format=%H%x1f%h%x1f%ct%x1f%s",
                cleaned,
            )
            parts = meta_out.split("\x1f", 3)
            full_sha = parts[0] if len(parts) > 0 else cleaned
            short_sha = parts[1] if len(parts) > 1 else cleaned[:7]
            try:
                ts = int(parts[2]) if len(parts) > 2 else 0
            except ValueError:
                ts = 0
            subject = parts[3] if len(parts) > 3 else ""

            _, name_status_out, _ = await self._run_git(
                "diff-tree",
                "--no-commit-id",
                "--name-status",
                "-r",
                "--root",
                full_sha,
            )
            status_by_path: dict[str, str] = {}
            for line in name_status_out.splitlines():
                cols = line.split("\t")
                if len(cols) >= 2:
                    st = cols[0].strip()
                    p = cols[-1].strip().replace("\\", "/")
                    status_by_path[p] = st

            _, patch_out, _ = await self._run_git(
                "show",
                "--format=",
                "--patch",
                "--unified=3",
                full_sha,
            )

            file_diffs: list[dict[str, str]] = []
            current_path: str | None = None
            current_lines: list[str] = []

            def _flush() -> None:
                if current_path is not None:
                    patch_text = "\n".join(current_lines)
                    if len(patch_text) > max_patch_chars:
                        patch_text = patch_text[:max_patch_chars] + "\n...（差异内容过长，已截断）"
                    file_diffs.append(
                        {
                            "path": current_path,
                            "status": status_by_path.get(current_path, "M"),
                            "patch": patch_text,
                        }
                    )

            for line in patch_out.splitlines():
                if line.startswith("diff --git "):
                    _flush()
                    current_lines = [line]
                    # 解析 b/<path>
                    marker = " b/"
                    idx = line.rfind(marker)
                    if idx >= 0:
                        current_path = line[idx + len(marker) :].strip().strip('"').replace("\\", "/")
                    else:
                        current_path = "unknown"
                elif current_path is not None:
                    current_lines.append(line)
            _flush()

            # 对仅存在状态记录但无文本补丁的文件（如空文件或二进制文件）补齐条目
            seen_paths = {item["path"] for item in file_diffs}
            for p, st in status_by_path.items():
                if p not in seen_paths:
                    file_diffs.append({"path": p, "status": st, "patch": ""})

            return {
                "sha": full_sha,
                "short_sha": short_sha,
                "timestamp": ts,
                "message": subject,
                "files": file_diffs,
            }
