"""全量备份导出/导入、单卡整包导出/导入与对话记录导出服务。"""

from __future__ import annotations

import asyncio
import datetime
import io
import json
import logging
import os
import re
import shutil
import stat
import tempfile
import uuid
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any, Literal

import yaml
from croniter import croniter
from cryptography.fernet import InvalidToken

from app.db.models import now_ts
from app.engine.orchestrator import _remove_tree_safe_sync, _validate_card_id
from app.llm.registry import encrypt_api_key
from app.sandbox.skill_loader import _is_link_or_junction, sync_shared_symlinks

logger = logging.getLogger(__name__)

# 安全导入限制常量（防范 Zip Bomb 与超大包 OOM）
MAX_BACKUP_UPLOAD_BYTES = 512 * 1024 * 1024
MAX_ZIP_ENTRIES = 30_000
MAX_ZIP_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024

# 全量备份导出/导入覆盖的全部核心业务表（按外键依赖顺序排列）
FULL_BACKUP_TABLES: tuple[str, ...] = (
    "providers",
    "models",
    "model_slots",
    "app_settings",
    "style_presets",
    "cards",
    "turns",
    "turn_memory_facts",
    "compactions",
    "scheduled_jobs",
    "media_assets",
    "st_card_gallery",
    "architect_sessions",
    "architect_draft_files",
)

# 敏感键名关键字（在 include_secrets=False 时对 MCP env/headers 做脱敏）
_SENSITIVE_KEY_RE = re.compile(
    r"(key|token|secret|password|passwd|auth|cookie|credential|bearer)",
    re.IGNORECASE,
)


def _sanitize_filename(name: str, fallback: str = "traveler") -> str:
    """清理下载文件名中的非法路径字符。"""
    cleaned = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", (name or "").strip())
    cleaned = cleaned.strip(". ")
    return cleaned[:80] or fallback


def _safe_zip_rel_parts(raw_name: str) -> tuple[str, ...]:
    """校验 Zip 内部相对路径，彻底阻断绝对路径、反斜杠与 .. 目录穿越。"""
    norm = raw_name.replace("\\", "/").strip("/")
    if not norm:
        return ()
    if norm.startswith("/") or re.match(r"^[A-Za-z]:", norm):
        raise ValueError(f"备份包包含非法绝对路径: {raw_name}")
    parts = PurePosixPath(norm).parts
    if any(p in ("", ".", "..") for p in parts):
        raise ValueError(f"备份包包含非法路径段: {raw_name}")
    return parts


def _validate_zip_archive(zf: zipfile.ZipFile) -> None:
    """校验 Zip 压缩包条目数与解压总字节数，防范 Zip Bomb。"""
    infos = zf.infolist()
    if len(infos) > MAX_ZIP_ENTRIES:
        raise ValueError(f"备份包内文件数（{len(infos)}）超过上限（{MAX_ZIP_ENTRIES}）")
    total_size = 0
    for info in infos:
        if info.file_size < 0:
            raise ValueError(f"备份包条目体积异常: {info.filename}")
        total_size += info.file_size
        if total_size > MAX_ZIP_UNCOMPRESSED_BYTES:
            raise ValueError("备份包解压后总体积超过 1GB 上限")
        if info.filename and not info.is_dir():
            _safe_zip_rel_parts(info.filename)


def _write_dir_to_zip(
    zf: zipfile.ZipFile,
    src_dir: Path,
    arc_prefix: str,
    *,
    skip_skill_links: bool = False,
) -> int:
    """将目录递归写入 Zip 压缩包，跳过指向全局共享技能的软链接/联接避免重复与逃逸。"""
    if not src_dir.is_dir():
        return 0
    count = 0
    root_resolved = src_dir.resolve()
    prefix = arc_prefix.strip("/")

    for dirpath, dirnames, filenames in os.walk(src_dir, topdown=True, followlinks=False):
        current_dir = Path(dirpath)
        # 过滤需要跳过的软链接/联接子目录（例如角色卡 Skills/ 下指向全局 Skills 的联接）
        kept_dirs: list[str] = []
        for dname in sorted(dirnames):
            child_dir = current_dir / dname
            if _is_link_or_junction(child_dir):
                if skip_skill_links:
                    continue
                continue
            kept_dirs.append(dname)
        dirnames[:] = kept_dirs

        for fname in sorted(filenames):
            fpath = current_dir / fname
            if _is_link_or_junction(fpath):
                continue
            try:
                resolved_file = fpath.resolve()
                resolved_file.relative_to(root_resolved)
            except (OSError, ValueError):
                continue
            if not fpath.is_file():
                continue
            rel = fpath.relative_to(src_dir).as_posix()
            arcname = f"{prefix}/{rel}" if prefix else rel
            zf.write(fpath, arcname)
            count += 1
    return count


def _extract_zip_subtree(
    zf: zipfile.ZipFile,
    prefix: str,
    dest_dir: Path,
) -> int:
    """从 Zip 压缩包中安全解压指定前缀子树到目标目录（严格边界校验）。"""
    norm_prefix = prefix.strip("/") + "/"
    dest_root = dest_dir.resolve()
    dest_root.mkdir(parents=True, exist_ok=True)
    extracted = 0

    for info in zf.infolist():
        if info.is_dir():
            continue
        raw_name = info.filename.replace("\\", "/").lstrip("/")
        if not raw_name.startswith(norm_prefix):
            continue
        sub_rel = raw_name[len(norm_prefix) :]
        parts = _safe_zip_rel_parts(sub_rel)
        if not parts:
            continue
        target = (dest_root.joinpath(*parts)).resolve(strict=False)
        try:
            target.relative_to(dest_root)
        except ValueError as exc:
            raise ValueError(f"解压路径越界: {info.filename}") from exc
        target.parent.mkdir(parents=True, exist_ok=True)
        with zf.open(info, "r") as src_fp, target.open("wb") as dst_fp:
            shutil.copyfileobj(src_fp, dst_fp)
        extracted += 1
    return extracted


def _clear_directory_contents_sync(target_dir: Path, *, global_skills_dir: Path | None = None) -> None:
    """清空目录内全部子项但保留根目录自身（兼容 Windows 只读 .git 文件与软链接保护）。"""
    if not target_dir.is_dir():
        target_dir.mkdir(parents=True, exist_ok=True)
        return
    for child in list(target_dir.iterdir()):
        if child.is_dir() and not _is_link_or_junction(child):
            _remove_tree_safe_sync(child, global_skills_dir=global_skills_dir)
        else:
            try:
                os.chmod(child, stat.S_IWRITE)
            except OSError:
                pass
            if _is_link_or_junction(child):
                try:
                    child.unlink()
                except OSError:
                    child.rmdir()
            else:
                child.unlink(missing_ok=True)


async def _get_table_columns(conn: Any, table_name: str) -> list[str]:
    """读取当前 SQLite 表的实际列名列表，用于兼容版本迁移时的动态列交集写入。"""
    async with conn.execute(f"PRAGMA table_info({table_name})") as cur:
        rows = await cur.fetchall()
    return [str(r["name"]) for r in rows]


async def _fetch_table_rows(db: Any, table_name: str) -> list[dict[str, Any]]:
    """以字典列表形式读取整张 SQLite 表。"""
    rows = await db.fetchall(f"SELECT * FROM {table_name}")
    return [dict(r) for r in rows]


async def _insert_rows_dynamic(
    conn: Any,
    table_name: str,
    rows: list[dict[str, Any]],
    *,
    or_replace: bool = True,
    or_ignore: bool = False,
) -> int:
    """按目标表实际列与数据行键的交集安全执行批量写入。"""
    if not rows:
        return 0
    valid_cols = set(await _get_table_columns(conn, table_name))
    verb = "INSERT OR REPLACE" if or_replace else ("INSERT OR IGNORE" if or_ignore else "INSERT")
    written = 0
    for row in rows:
        cols = [k for k in row.keys() if k in valid_cols]
        if not cols:
            continue
        placeholders = ",".join("?" for _ in cols)
        col_list = ",".join(cols)
        values = [row[c] for c in cols]
        await conn.execute(
            f"{verb} INTO {table_name} ({col_list}) VALUES ({placeholders})",
            values,
        )
        written += 1
    return written


# =============================================================================
# 1. 对话记录导出（Markdown / JSON）
# =============================================================================


async def export_card_turns(
    rt: Any,
    card_id: str,
    *,
    fmt: Literal["markdown", "json"] = "markdown",
    include_thinking: bool = False,
) -> tuple[bytes, str, str]:
    """将指定角色卡的全部对话历史导出为 Markdown 或 JSON 文件字节流。"""
    cid = _validate_card_id(card_id)
    card = await rt.repo.get_card(cid)
    if card is None:
        raise FileNotFoundError(f"角色卡不存在: {cid}")

    turns = await rt.repo.list_all_turns(cid)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    safe_name = _sanitize_filename(card.name, cid)

    if fmt == "json":
        payload = {
            "format": "traveler_chat_export",
            "version": 1,
            "exported_at": now_ts(),
            "card": {
                "id": card.id,
                "name": card.name,
                "player_name": card.role_contract.player.name,
            },
            "turns_count": len(turns),
            "turns": [
                {
                    "id": t.id,
                    "turn_index": t.turn_index,
                    "origin": t.origin,
                    "status": t.status,
                    "created_at": t.created_at,
                    "user_content": t.user_content,
                    "assistant_content": (
                        t.assistant_content
                        if include_thinking or not t.assistant_content
                        else [b for b in t.assistant_content if b.get("type") != "thinking"]
                    ),
                    "model_used_main": t.model_used_main,
                }
                for t in turns
            ],
        }
        raw = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
        return raw, f"{safe_name}-chat-{stamp}.json", "application/json; charset=utf-8"

    # Markdown 导出
    player_name = card.role_contract.player.name or "玩家"
    lines: list[str] = [
        f"# {card.name} — 对话记录",
        "",
        f"- 角色卡标识：`{card.id}`",
        f"- 玩家称呼：{player_name}",
        f"- 导出时间：{datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        f"- 对话轮数：{len(turns)}",
        "",
        "---",
        "",
    ]

    for turn in turns:
        dt_str = (
            datetime.datetime.fromtimestamp(turn.created_at).strftime("%Y-%m-%d %H:%M:%S")
            if turn.created_at > 0
            else ""
        )
        origin_tag = "（主动消息）" if turn.origin == "proactive" else ""
        lines.append(f"## 第 {turn.turn_index} 轮 {origin_tag} · {dt_str}".strip())
        lines.append("")

        user_texts = [
            str(b.get("text") or "").strip()
            for b in (turn.user_content or [])
            if isinstance(b, dict) and b.get("type") == "text" and str(b.get("text") or "").strip()
        ]
        user_images = [
            b
            for b in (turn.user_content or [])
            if isinstance(b, dict) and b.get("type") in ("media_ref", "image")
        ]
        if user_texts or user_images:
            lines.append(f"### {player_name}")
            if user_texts:
                lines.append("\n\n".join(user_texts))
            if user_images:
                lines.append(f"\n*[附带 {len(user_images)} 张图片]*")
            lines.append("")

        thinking_parts = [
            str(b.get("thinking") or "").strip()
            for b in (turn.assistant_content or [])
            if isinstance(b, dict) and b.get("type") == "thinking" and str(b.get("thinking") or "").strip()
        ]
        asst_texts = [
            str(b.get("text") or "").strip()
            for b in (turn.assistant_content or [])
            if isinstance(b, dict) and b.get("type") == "text" and str(b.get("text") or "").strip()
        ]
        asst_images = [
            b
            for b in (turn.assistant_content or [])
            if isinstance(b, dict) and b.get("type") == "media_ref"
        ]
        if thinking_parts or asst_texts or asst_images:
            lines.append(f"### {card.name}")
            if include_thinking and thinking_parts:
                lines.append("<details><summary>思考过程</summary>")
                lines.append("")
                lines.append("\n\n".join(thinking_parts))
                lines.append("")
                lines.append("</details>")
                lines.append("")
            if asst_texts:
                lines.append("\n\n".join(asst_texts))
            if asst_images:
                lines.append(f"\n*[生成 {len(asst_images)} 张场景配图]*")
            lines.append("")

        lines.append("---")
        lines.append("")

    raw = "\n".join(lines).encode("utf-8")
    return raw, f"{safe_name}-chat-{stamp}.md", "text/markdown; charset=utf-8"


# =============================================================================
# 2. 单卡整包导出 / 导入（Zip）
# =============================================================================


async def export_card_zip(rt: Any, card_id: str) -> tuple[Path, str]:
    """将指定角色卡的完整工作区、历史对话、压缩摘要、槽位覆写与媒体资产打包为临时 Zip 文件。"""
    cid = _validate_card_id(card_id)
    card = await rt.repo.get_card(cid)
    if card is None:
        raise FileNotFoundError(f"角色卡不存在: {cid}")

    async with rt.orchestrator.get_card_lock(cid):
        card_row = await rt.db.fetchone("SELECT * FROM cards WHERE id = ?", (cid,))
        if card_row is None:
            raise FileNotFoundError(f"角色卡不存在: {cid}")

        turn_rows = [
            dict(r)
            for r in await rt.db.fetchall(
                "SELECT * FROM turns WHERE card_id = ? ORDER BY turn_index ASC", (cid,)
            )
        ]
        turn_ids = [str(r["id"]) for r in turn_rows]
        fact_rows: list[dict[str, Any]] = []
        if turn_ids:
            placeholders = ",".join("?" for _ in turn_ids)
            fact_rows = [
                dict(r)
                for r in await rt.db.fetchall(
                    f"SELECT * FROM turn_memory_facts WHERE turn_id IN ({placeholders})",
                    turn_ids,
                )
            ]

        compaction_rows = [
            dict(r)
            for r in await rt.db.fetchall(
                "SELECT * FROM compactions WHERE card_id = ? ORDER BY from_turn_index ASC",
                (cid,),
            )
        ]
        media_rows = [
            dict(r)
            for r in await rt.db.fetchall(
                "SELECT * FROM media_assets WHERE card_id = ? ORDER BY created_at ASC",
                (cid,),
            )
        ]
        slot_rows = [
            dict(r)
            for r in await rt.db.fetchall(
                "SELECT * FROM model_slots WHERE scope_id = ?",
                (cid,),
            )
        ]

        # 若该卡存在显式绑定或当前生效的文风预设，将其完整行快照随单卡打包以便跨机无损迁移
        embedded_preset_row: dict[str, Any] | None = None
        target_preset_id = card.style_preset_id if card.style_preset_mode == "custom" else None
        if target_preset_id is None and card.style_preset_mode == "inherit":
            target_preset_id = await rt.repo.get_default_style_preset_id()
        if target_preset_id:
            p_row = await rt.db.fetchone(
                "SELECT * FROM style_presets WHERE id = ?",
                (target_preset_id,),
            )
            if p_row is not None:
                embedded_preset_row = dict(p_row)

        card_dir = rt.settings.cards_dir / cid
        media_card_dir = rt.settings.media_dir / cid

        def _build_zip_sync() -> Path:
            tmp_fd, tmp_name = tempfile.mkstemp(prefix=f"traveler_card_{cid}_", suffix=".zip")
            os.close(tmp_fd)
            tmp_path = Path(tmp_name)
            try:
                with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                    ws_files = _write_dir_to_zip(zf, card_dir, "workspace", skip_skill_links=True)
                    media_files = _write_dir_to_zip(zf, media_card_dir, "media")
                    db_payload = {
                        "card": dict(card_row),
                        "turns": turn_rows,
                        "turn_memory_facts": fact_rows,
                        "compactions": compaction_rows,
                        "media_assets": media_rows,
                        "model_slots": slot_rows,
                        **(
                            {"embedded_style_preset": embedded_preset_row}
                            if embedded_preset_row is not None
                            else {}
                        ),
                    }
                    zf.writestr(
                        "db.json",
                        json.dumps(db_payload, ensure_ascii=False, indent=2).encode("utf-8"),
                    )
                    manifest = {
                        "format": "traveler_card_backup",
                        "version": 1,
                        "exported_at": now_ts(),
                        "card_id": cid,
                        "card_name": card.name,
                        "counts": {
                            "turns": len(turn_rows),
                            "compactions": len(compaction_rows),
                            "media_assets": len(media_rows),
                            "workspace_files": ws_files,
                            "media_files": media_files,
                        },
                    }
                    zf.writestr(
                        "manifest.json",
                        json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"),
                    )
                return tmp_path
            except Exception:
                tmp_path.unlink(missing_ok=True)
                raise

        zip_path = await asyncio.to_thread(_build_zip_sync)

    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    safe_name = _sanitize_filename(card.name, cid)
    return zip_path, f"traveler-card-{safe_name}-{stamp}.zip"


def _rewrite_media_refs_in_json(raw_json: str | None, media_id_map: dict[str, str]) -> str | None:
    """在重命名导入单卡时同步替换对话块 JSON 中的旧 media_id 引用。"""
    if not raw_json or not media_id_map:
        return raw_json
    try:
        parsed = json.loads(raw_json)
    except (TypeError, json.JSONDecodeError):
        return raw_json

    def _walk(obj: Any) -> Any:
        if isinstance(obj, list):
            return [_walk(x) for x in obj]
        if isinstance(obj, dict):
            out = {k: _walk(v) for k, v in obj.items()}
            mid = out.get("media_id")
            if isinstance(mid, str) and mid in media_id_map:
                out["media_id"] = media_id_map[mid]
            return out
        return obj

    return json.dumps(_walk(parsed), ensure_ascii=False)


async def import_card_zip(
    rt: Any,
    zip_bytes: bytes,
    *,
    conflict_strategy: Literal["rename", "overwrite"] = "rename",
) -> dict[str, Any]:
    """从单卡整包备份 Zip 还原角色卡（含工作区、对话、记忆事实、摘要、媒体与可用槽位覆写）。"""
    if not zip_bytes:
        raise ValueError("上传的备份文件为空")

    def _load_bundle() -> tuple[dict[str, Any], dict[str, Any]]:
        try:
            with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
                _validate_zip_archive(zf)
                if "manifest.json" not in zf.namelist() or "db.json" not in zf.namelist():
                    raise ValueError("备份包格式无效：缺少 manifest.json 或 db.json")
                manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
                db_data = json.loads(zf.read("db.json").decode("utf-8"))
        except zipfile.BadZipFile as exc:
            raise ValueError("上传文件不是合法的 Zip 压缩包") from exc
        if not isinstance(manifest, dict) or manifest.get("format") != "traveler_card_backup":
            raise ValueError("不是有效的 Traveler 单卡备份包（format 不匹配）")
        if not isinstance(db_data, dict) or not isinstance(db_data.get("card"), dict):
            raise ValueError("备份包 db.json 缺少有效的 card 记录")
        return manifest, db_data

    _, db_data = await asyncio.to_thread(_load_bundle)
    orig_card = dict(db_data["card"])
    orig_card_id = _validate_card_id(str(orig_card.get("id") or ""))
    target_card_id = orig_card_id
    warnings: list[str] = []

    existing = await rt.repo.get_card(orig_card_id)
    dest_dir = (rt.settings.cards_dir / orig_card_id).resolve()
    is_conflict = existing is not None or dest_dir.exists()
    renamed = False

    if is_conflict:
        if conflict_strategy == "overwrite":
            await rt.orchestrator.delete_card(orig_card_id)
        else:
            # 生成不冲突的新 ID（保持合法字符规范）
            renamed = True
            for _ in range(20):
                suffix = uuid.uuid4().hex[:6]
                candidate = f"{orig_card_id[:48]}_{suffix}"
                if (
                    await rt.repo.get_card(candidate) is None
                    and not (rt.settings.cards_dir / candidate).exists()
                ):
                    target_card_id = _validate_card_id(candidate)
                    break
            else:
                raise ValueError("无法为导入的角色卡分配唯一标识，请重试")
            warnings.append(f"原角色卡标识 {orig_card_id} 已存在，已自动重命名为 {target_card_id}")

    card_dir = (rt.settings.cards_dir / target_card_id).resolve()
    media_card_dir = (rt.settings.media_dir / target_card_id).resolve()

    def _extract_files_sync() -> tuple[int, int]:
        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            ws_cnt = _extract_zip_subtree(zf, "workspace", card_dir)
            media_cnt = _extract_zip_subtree(zf, "media", media_card_dir)
        # 重命名模式下同步修正 card.yaml 中的 id 字段
        if renamed:
            yaml_path = card_dir / "card.yaml"
            if yaml_path.is_file():
                try:
                    meta = yaml.safe_load(yaml_path.read_text(encoding="utf-8"))
                    if isinstance(meta, dict):
                        meta["id"] = target_card_id
                        yaml_path.write_text(
                            yaml.safe_dump(meta, allow_unicode=True, sort_keys=False),
                            encoding="utf-8",
                        )
                except Exception:
                    pass
        return ws_cnt, media_cnt

    _, extracted_media_files = await asyncio.to_thread(_extract_files_sync)

    # 重构主键与外键映射（避免重命名副本与原卡产生 ID 冲突）
    turn_id_map: dict[str, str] = {}
    media_id_map: dict[str, str] = {}

    raw_turns = [dict(r) for r in (db_data.get("turns") or []) if isinstance(r, dict)]
    raw_facts = [dict(r) for r in (db_data.get("turn_memory_facts") or []) if isinstance(r, dict)]
    raw_comps = [dict(r) for r in (db_data.get("compactions") or []) if isinstance(r, dict)]
    raw_media = [dict(r) for r in (db_data.get("media_assets") or []) if isinstance(r, dict)]
    raw_slots = [dict(r) for r in (db_data.get("model_slots") or []) if isinstance(r, dict)]

    if renamed:
        for t in raw_turns:
            old_tid = str(t.get("id") or "")
            new_tid = uuid.uuid4().hex
            if old_tid:
                turn_id_map[old_tid] = new_tid
            t["id"] = new_tid
            t["card_id"] = target_card_id

        for m in raw_media:
            old_mid = str(m.get("id") or "")
            new_mid = uuid.uuid4().hex
            if old_mid:
                media_id_map[old_mid] = new_mid
            m["id"] = new_mid
            m["card_id"] = target_card_id
            old_turn_ref = m.get("turn_id")
            if isinstance(old_turn_ref, str) and old_turn_ref in turn_id_map:
                m["turn_id"] = turn_id_map[old_turn_ref]
            # 替换 rel_path 的前导卡片目录名
            rel_path = str(m.get("rel_path") or "").replace("\\", "/")
            if rel_path.startswith(f"{orig_card_id}/"):
                m["rel_path"] = f"{target_card_id}/{rel_path[len(orig_card_id) + 1:]}"
            else:
                m["rel_path"] = f"{target_card_id}/{rel_path.lstrip('/')}"

        for t in raw_turns:
            t["user_content"] = _rewrite_media_refs_in_json(t.get("user_content"), media_id_map)
            t["assistant_content"] = _rewrite_media_refs_in_json(
                t.get("assistant_content"), media_id_map
            )
            t["tool_trace_json"] = _rewrite_media_refs_in_json(
                t.get("tool_trace_json"), media_id_map
            )

        for f in raw_facts:
            old_tid = str(f.get("turn_id") or "")
            if old_tid in turn_id_map:
                f["turn_id"] = turn_id_map[old_tid]

        for c in raw_comps:
            c["id"] = uuid.uuid4().hex
            c["card_id"] = target_card_id

        orig_card["id"] = target_card_id
        old_avatar = orig_card.get("avatar_media_id")
        if isinstance(old_avatar, str) and old_avatar in media_id_map:
            orig_card["avatar_media_id"] = media_id_map[old_avatar]

        # 同步重映射 image_gen_config 中的 reference_media_id（SQLite 与工作区 card.yaml 保持一致）
        raw_img_cfg = orig_card.get("image_gen_config_json")
        if isinstance(raw_img_cfg, str) and raw_img_cfg.strip():
            try:
                parsed_img_cfg = json.loads(raw_img_cfg)
            except Exception:
                parsed_img_cfg = None
            if isinstance(parsed_img_cfg, dict):
                old_ref_mid = parsed_img_cfg.get("reference_media_id")
                if isinstance(old_ref_mid, str) and old_ref_mid in media_id_map:
                    new_ref_mid = media_id_map[old_ref_mid]
                    parsed_img_cfg["reference_media_id"] = new_ref_mid
                    orig_card["image_gen_config_json"] = json.dumps(
                        parsed_img_cfg, ensure_ascii=False
                    )
                    yaml_path = card_dir / "card.yaml"
                    if yaml_path.is_file():
                        try:
                            meta = yaml.safe_load(yaml_path.read_text(encoding="utf-8"))
                            if isinstance(meta, dict) and isinstance(
                                meta.get("image_gen_config"), dict
                            ):
                                if meta["image_gen_config"].get("reference_media_id") == old_ref_mid:
                                    meta["image_gen_config"]["reference_media_id"] = new_ref_mid
                                    yaml_path.write_text(
                                        yaml.safe_dump(
                                            meta,
                                            allow_unicode=True,
                                            sort_keys=False,
                                        ),
                                        encoding="utf-8",
                                    )
                        except Exception as exc:
                            logger.warning(
                                "导入重映射 card.yaml 中的 reference_media_id 失败 (card=%s): %s",
                                target_card_id,
                                exc,
                            )
    else:
        orig_card["id"] = target_card_id

    # 检查模型槽位覆写引用的模型是否在当前库中存在
    existing_models = {m.id for m in await rt.repo.list_models()}
    valid_slots: list[dict[str, Any]] = []
    for s in raw_slots:
        mid = str(s.get("model_id") or "")
        if mid in existing_models:
            s["scope_id"] = target_card_id
            valid_slots.append(s)
        elif mid:
            warnings.append(f"跳过模型槽位 {s.get('slot_name')}：当前环境尚未注册模型 {mid}")

    orig_card["prefix_dirty"] = 1
    orig_card["frozen_system_prompt"] = None
    orig_card["frozen_preset_fingerprint"] = ""
    orig_card["updated_at"] = now_ts()

    embedded_preset = db_data.get("embedded_style_preset")
    embedded_preset_to_insert: list[dict[str, Any]] = []
    if isinstance(embedded_preset, dict) and str(embedded_preset.get("id") or "").strip():
        ep_id = str(embedded_preset["id"]).strip()
        if await rt.repo.get_style_preset(ep_id) is None:
            embedded_preset_to_insert.append(dict(embedded_preset))
        # 若原卡原本靠 inherit 继承源机器的默认预设，在目标机转为 custom 显式绑定该内嵌预设以确保文风不走样
        if orig_card.get("style_preset_mode") == "inherit" and not orig_card.get("style_preset_id"):
            target_default = await rt.repo.get_default_style_preset_id()
            if target_default != ep_id:
                orig_card["style_preset_mode"] = "custom"
                orig_card["style_preset_id"] = ep_id

    async with rt.db.transaction() as conn:
        if embedded_preset_to_insert:
            await _insert_rows_dynamic(
                conn, "style_presets", embedded_preset_to_insert, or_replace=False, or_ignore=True
            )
        await _insert_rows_dynamic(conn, "cards", [orig_card], or_replace=True)
        await _insert_rows_dynamic(conn, "turns", raw_turns, or_replace=True)
        await _insert_rows_dynamic(conn, "turn_memory_facts", raw_facts, or_replace=True)
        await _insert_rows_dynamic(conn, "compactions", raw_comps, or_replace=True)
        await _insert_rows_dynamic(conn, "media_assets", raw_media, or_replace=True)
        await _insert_rows_dynamic(conn, "model_slots", valid_slots, or_replace=True)

    # 同步共享技能软链接、校验隐式 Git 仓库、重建 FTS5 与调度任务
    await asyncio.to_thread(
        sync_shared_symlinks,
        rt.settings.global_skills_dir,
        card_dir / "MainAgentWorkSpace" / "Skills",
    )
    await asyncio.to_thread(
        sync_shared_symlinks,
        rt.settings.global_skills_dir,
        card_dir / "BackAgentWorkSpace" / "Skills",
    )
    tracker = rt.orchestrator.get_git_tracker(target_card_id)
    await tracker.ensure_repo()
    vfs = rt.orchestrator.get_card_vfs(target_card_id)
    await vfs.rebuild_fts_index()

    imported_card = await rt.repo.get_card(target_card_id)
    if imported_card is not None:
        await rt.scheduler.ensure_dream_job(target_card_id)
        await rt.scheduler.ensure_heartbeat_job(imported_card)

    await rt.ws_manager.emit_sync_event(
        rt.repo,
        "card_updated",
        {"card_id": target_card_id, "reason": "imported"},
        card_id=target_card_id,
    )

    return {
        "imported_card_id": target_card_id,
        "card_name": imported_card.name if imported_card else str(orig_card.get("name") or target_card_id),
        "renamed": renamed,
        "turns_count": len(raw_turns),
        "compactions_count": len(raw_comps),
        "media_count": max(len(raw_media), extracted_media_files),
        "warnings": warnings,
    }


# =============================================================================
# 3. 全量系统备份导出 / 导入（含供应商、API Key、模型、槽位、置顶提示词、MCP、Skills、全卡、媒体、画廊）
# =============================================================================


def _redact_mcp_config_dict(raw: dict[str, Any]) -> dict[str, Any]:
    """当 include_secrets=False 时对 mcp_servers.json 中的敏感 env/headers 值做脱敏。"""
    servers = raw.get("mcpServers")
    if not isinstance(servers, dict):
        return raw
    cleaned_servers: dict[str, Any] = {}
    for sid, cfg in servers.items():
        if not isinstance(cfg, dict):
            cleaned_servers[sid] = cfg
            continue
        cloned = dict(cfg)
        for map_key in ("env", "headers"):
            kv = cloned.get(map_key)
            if isinstance(kv, dict):
                cloned[map_key] = {
                    k: ("***" if _SENSITIVE_KEY_RE.search(str(k)) else v)
                    for k, v in kv.items()
                }
        cleaned_servers[sid] = cloned
    return {**raw, "mcpServers": cleaned_servers}


async def export_full_backup_zip(
    rt: Any,
    *,
    include_secrets: bool = True,
) -> tuple[Path, str]:
    """导出整个 Traveler 实例的全量备份 Zip（含供应商/密钥、模型、槽位、全局策略、置顶提示词、MCP、Skills、全部角色卡/对话/媒体/画廊）。"""
    fernet = rt.settings.get_fernet()

    tables_data: dict[str, list[dict[str, Any]]] = {}
    for table in FULL_BACKUP_TABLES:
        tables_data[table] = await _fetch_table_rows(rt.db, table)

    # 处理供应商 API Key 跨机可移植迁移格式
    processed_providers: list[dict[str, Any]] = []
    for p in tables_data.get("providers", []):
        cloned = dict(p)
        raw_enc = str(cloned.get("api_key_enc") or "")
        if raw_enc.startswith("env:"):
            cloned["_backup_key_mode"] = "env"
            cloned["_backup_key_value"] = raw_enc
        elif raw_enc.startswith("enc:"):
            if include_secrets:
                token_str = raw_enc[4:].strip()
                try:
                    plain = fernet.decrypt(token_str.encode("utf-8")).decode("utf-8")
                    cloned["_backup_key_mode"] = "plain"
                    cloned["_backup_key_value"] = plain
                    # 移除旧机特定密文，防止异机误用
                    cloned["api_key_enc"] = ""
                except (InvalidToken, UnicodeDecodeError, ValueError):
                    cloned["_backup_key_mode"] = "redacted"
                    cloned["_backup_key_value"] = ""
                    cloned["api_key_enc"] = ""
            else:
                cloned["_backup_key_mode"] = "redacted"
                cloned["_backup_key_value"] = ""
                cloned["api_key_enc"] = ""
        elif raw_enc.startswith("plain:"):
            if include_secrets:
                cloned["_backup_key_mode"] = "plain"
                cloned["_backup_key_value"] = raw_enc[6:]
            else:
                cloned["_backup_key_mode"] = "redacted"
                cloned["_backup_key_value"] = ""
            cloned["api_key_enc"] = ""
        else:
            cloned["_backup_key_mode"] = "redacted"
            cloned["_backup_key_value"] = ""
            cloned["api_key_enc"] = ""
        processed_providers.append(cloned)
    tables_data["providers"] = processed_providers

    # 若不导出敏感凭据，同步脱敏 app_settings 中 relay_config 的 auth_secret
    if not include_secrets:
        processed_settings: list[dict[str, Any]] = []
        for row in tables_data.get("app_settings", []):
            cloned = dict(row)
            if cloned.get("key") == "relay_config":
                try:
                    rcfg = json.loads(str(cloned.get("value_json") or "{}"))
                    if isinstance(rcfg, dict) and rcfg.get("auth_secret"):
                        rcfg["auth_secret"] = ""
                        cloned["value_json"] = json.dumps(rcfg, ensure_ascii=False)
                except (TypeError, json.JSONDecodeError):
                    pass
            processed_settings.append(cloned)
        tables_data["app_settings"] = processed_settings

    # 读取 mcp_servers.json
    mcp_payload: dict[str, Any] = {"mcpServers": {}}
    if rt.settings.mcp_config_path.is_file():
        try:
            loaded_mcp = json.loads(rt.settings.mcp_config_path.read_text(encoding="utf-8"))
            if isinstance(loaded_mcp, dict):
                mcp_payload = loaded_mcp if include_secrets else _redact_mcp_config_dict(loaded_mcp)
        except Exception as exc:
            logger.warning("全量备份读取 mcp_servers.json 失败，将使用空配置: %s", exc)

    def _build_full_zip_sync() -> Path:
        tmp_fd, tmp_name = tempfile.mkstemp(prefix="traveler_full_backup_", suffix=".zip")
        os.close(tmp_fd)
        tmp_path = Path(tmp_name)
        try:
            with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                skills_files = _write_dir_to_zip(zf, rt.settings.global_skills_dir, "global_skills")
                cards_files = 0
                if rt.settings.cards_dir.is_dir():
                    for card_entry in sorted(rt.settings.cards_dir.iterdir(), key=lambda p: p.name):
                        if card_entry.is_dir() and not _is_link_or_junction(card_entry):
                            cards_files += _write_dir_to_zip(
                                zf,
                                card_entry,
                                f"cards/{card_entry.name}",
                                skip_skill_links=True,
                            )
                media_files = _write_dir_to_zip(zf, rt.settings.media_dir, "media")
                gallery_files = _write_dir_to_zip(zf, rt.settings.gallery_dir, "gallery")

                zf.writestr(
                    "db.json",
                    json.dumps(tables_data, ensure_ascii=False, indent=2).encode("utf-8"),
                )
                zf.writestr(
                    "mcp_servers.json",
                    json.dumps(mcp_payload, ensure_ascii=False, indent=2).encode("utf-8"),
                )
                manifest = {
                    "format": "traveler_full_backup",
                    "version": 1,
                    "exported_at": now_ts(),
                    "include_secrets": bool(include_secrets),
                    "counts": {
                        "providers": len(tables_data.get("providers", [])),
                        "models": len(tables_data.get("models", [])),
                        "model_slots": len(tables_data.get("model_slots", [])),
                        "cards": len(tables_data.get("cards", [])),
                        "turns": len(tables_data.get("turns", [])),
                        "media_assets": len(tables_data.get("media_assets", [])),
                        "gallery_items": len(tables_data.get("st_card_gallery", [])),
                        "global_skills_files": skills_files,
                        "cards_workspace_files": cards_files,
                        "media_files": media_files,
                        "gallery_files": gallery_files,
                    },
                }
                zf.writestr(
                    "manifest.json",
                    json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"),
                )
            return tmp_path
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise

    zip_path = await asyncio.to_thread(_build_full_zip_sync)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    return zip_path, f"traveler-full-backup-{stamp}.zip"


async def import_full_backup_zip(
    rt: Any,
    zip_bytes: bytes,
    *,
    mode: Literal["merge", "replace"] = "merge",
) -> dict[str, Any]:
    """从全量备份 Zip 导入并还原全部数据（含供应商/密钥重加密、模型、槽位、提示词、MCP、Skills、角色卡、媒体与画廊）。"""
    if not zip_bytes:
        raise ValueError("上传的备份文件为空")

    def _parse_full_bundle() -> tuple[dict[str, Any], dict[str, list[dict[str, Any]]], dict[str, Any] | None]:
        try:
            with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
                _validate_zip_archive(zf)
                names = set(zf.namelist())
                if "manifest.json" not in names or "db.json" not in names:
                    raise ValueError("备份包格式无效：缺少 manifest.json 或 db.json")
                manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
                db_data = json.loads(zf.read("db.json").decode("utf-8"))
                mcp_data: dict[str, Any] | None = None
                if "mcp_servers.json" in names:
                    loaded_mcp = json.loads(zf.read("mcp_servers.json").decode("utf-8"))
                    if isinstance(loaded_mcp, dict):
                        mcp_data = loaded_mcp
        except zipfile.BadZipFile as exc:
            raise ValueError("上传文件不是合法的 Zip 压缩包") from exc

        if not isinstance(manifest, dict) or manifest.get("format") != "traveler_full_backup":
            raise ValueError("不是有效的 Traveler 全量备份包（format 不匹配）")
        if not isinstance(db_data, dict):
            raise ValueError("备份包 db.json 格式异常")
        normalized_tables: dict[str, list[dict[str, Any]]] = {}
        for tname in FULL_BACKUP_TABLES:
            raw_list = db_data.get(tname) or []
            normalized_tables[tname] = [dict(r) for r in raw_list if isinstance(r, dict)]
        return manifest, normalized_tables, mcp_data

    manifest, tables_data, mcp_data = await asyncio.to_thread(_parse_full_bundle)
    fernet = rt.settings.get_fernet()
    warnings: list[str] = []

    # 预先停止在途构建师会话，并在 replace 模式下中止所有在途对话
    rt.architect_service.abort_chat()
    existing_cards = await rt.repo.list_cards()
    existing_card_ids = {c.id for c in existing_cards}
    if mode == "replace":
        for card in existing_cards:
            rt.orchestrator.abort_turn(card.id)
            rt.orchestrator.bump_card_generation(card.id)
        await rt.repo.delete_all_architect_sessions()

    # 处理供应商密钥重新加密（跨机无缝恢复）
    existing_providers = {p.id: p for p in await rt.repo.list_providers()}
    prepared_providers: list[dict[str, Any]] = []
    for raw_p in tables_data["providers"]:
        p = dict(raw_p)
        pid = str(p.get("id") or "").strip()
        if not pid:
            continue
        key_mode = str(p.pop("_backup_key_mode", "") or "")
        key_val = str(p.pop("_backup_key_value", "") or "")
        if key_mode == "env" and key_val.startswith("env:"):
            p["api_key_enc"] = key_val
        elif key_mode == "plain" and key_val.strip():
            p["api_key_enc"] = f"enc:{encrypt_api_key(key_val.strip(), fernet)}"
        else:
            # 脱敏备份：若本地已有同 ID 供应商则保留原密钥，否则置空提醒用户补填
            local_prev = existing_providers.get(pid)
            if local_prev is not None and local_prev.api_key_enc:
                p["api_key_enc"] = local_prev.api_key_enc
            else:
                p["api_key_enc"] = ""
                warnings.append(f"供应商「{p.get('display_name') or pid}」不含密钥，导入后需手动补充 API Key")
        prepared_providers.append(p)
    tables_data["providers"] = prepared_providers

    # 确定待导入的角色卡集合（merge 模式下跳过已存在同 ID 角色卡以保护本地最新进度）
    imported_card_ids: set[str] = set()
    skipped_card_ids: list[str] = []
    filtered_cards: list[dict[str, Any]] = []
    for c in tables_data["cards"]:
        raw_cid = str(c.get("id") or "").strip()
        if not raw_cid:
            continue
        cid = _validate_card_id(raw_cid)
        if mode == "merge" and cid in existing_card_ids:
            skipped_card_ids.append(cid)
            continue
        c["id"] = cid
        c["prefix_dirty"] = 1
        c["frozen_system_prompt"] = None
        c["frozen_preset_fingerprint"] = ""
        imported_card_ids.add(cid)
        filtered_cards.append(c)
    if skipped_card_ids:
        warnings.append(
            f"合并模式下跳过 {len(skipped_card_ids)} 张本地已存在的角色卡（{', '.join(skipped_card_ids[:5])}{'…' if len(skipped_card_ids) > 5 else ''}）"
        )

    # 过滤与导入角色卡关联的子表记录
    filtered_turns = [t for t in tables_data["turns"] if str(t.get("card_id") or "") in imported_card_ids]
    imported_turn_ids = {str(t.get("id") or "") for t in filtered_turns}
    filtered_facts = [
        f for f in tables_data["turn_memory_facts"] if str(f.get("turn_id") or "") in imported_turn_ids
    ]
    filtered_comps = [c for c in tables_data["compactions"] if str(c.get("card_id") or "") in imported_card_ids]
    filtered_jobs = [
        j
        for j in tables_data["scheduled_jobs"]
        if (j.get("card_id") is None or str(j.get("card_id")) in imported_card_ids)
        and str(j.get("status") or "") != "running"
    ]
    filtered_media = [m for m in tables_data["media_assets"] if str(m.get("card_id") or "") in imported_card_ids]

    # 过滤模型槽位：全局槽位总是还原，单卡槽位仅对本次导入卡或 replace 全量生效
    known_model_ids = {str(m.get("id") or "") for m in tables_data["models"]}
    if mode == "merge":
        known_model_ids |= {m.id for m in await rt.repo.list_models()}
    filtered_slots: list[dict[str, Any]] = []
    for s in tables_data["model_slots"]:
        scope = str(s.get("scope_id") or "")
        mid = str(s.get("model_id") or "")
        if mid not in known_model_ids:
            continue
        if scope == "__global__" or scope in imported_card_ids:
            filtered_slots.append(s)

    # 过滤 app_settings（排除 sync_epoch，由导入收尾主动轮换）
    filtered_settings = [
        s for s in tables_data["app_settings"] if str(s.get("key") or "") != "sync_epoch"
    ]

    # 过滤画廊记录（对指向未导入卡的外键在 merge 模式下若本地无该卡则置空）
    valid_card_refs = imported_card_ids | (existing_card_ids if mode == "merge" else set())
    filtered_gallery: list[dict[str, Any]] = []
    for g in tables_data["st_card_gallery"]:
        gc = dict(g)
        ref_cid = gc.get("card_id")
        if ref_cid is not None and str(ref_cid) not in valid_card_refs:
            gc["card_id"] = None
        filtered_gallery.append(gc)

    # 1. 磁盘文件还原
    def _restore_files_sync() -> dict[str, int]:
        rt.settings.ensure_workspace_layout()
        if mode == "replace":
            _clear_directory_contents_sync(
                rt.settings.cards_dir,
                global_skills_dir=rt.settings.global_skills_dir,
            )
            _clear_directory_contents_sync(rt.settings.media_dir)
            _clear_directory_contents_sync(rt.settings.global_skills_dir)
            _clear_directory_contents_sync(rt.settings.gallery_dir)

        stats = {"skills_files": 0, "cards_files": 0, "media_files": 0, "gallery_files": 0}
        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            stats["skills_files"] = _extract_zip_subtree(
                zf, "global_skills", rt.settings.global_skills_dir
            )
            for cid in imported_card_ids:
                stats["cards_files"] += _extract_zip_subtree(
                    zf, f"cards/{cid}", rt.settings.cards_dir / cid
                )
                stats["media_files"] += _extract_zip_subtree(
                    zf, f"media/{cid}", rt.settings.media_dir / cid
                )
            stats["gallery_files"] = _extract_zip_subtree(zf, "gallery", rt.settings.gallery_dir)

        # 还原或合并 mcp_servers.json
        if mcp_data is not None:
            if mode == "replace" or not rt.settings.mcp_config_path.is_file():
                final_mcp = mcp_data
            else:
                try:
                    current_mcp = json.loads(rt.settings.mcp_config_path.read_text(encoding="utf-8"))
                    if not isinstance(current_mcp, dict):
                        current_mcp = {"mcpServers": {}}
                except Exception:
                    current_mcp = {"mcpServers": {}}
                merged_servers = dict(current_mcp.get("mcpServers") or {})
                for sid, scfg in (mcp_data.get("mcpServers") or {}).items():
                    if sid not in merged_servers:
                        merged_servers[sid] = scfg
                final_mcp = {**current_mcp, "mcpServers": merged_servers}
            rt.settings.mcp_config_path.write_text(
                json.dumps(final_mcp, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
        return stats

    file_stats = await asyncio.to_thread(_restore_files_sync)

    # 2. 数据库事务原子写入
    async with rt.db.transaction() as conn:
        if mode == "replace":
            # 按外键逆序清空全部业务表与 FTS/sync_events
            for tbl in (
                "architect_draft_files",
                "architect_sessions",
                "st_card_gallery",
                "media_assets",
                "scheduled_jobs",
                "compactions",
                "turn_memory_facts",
                "turns",
                "cards",
                "style_presets",
                "model_slots",
                "models",
                "providers",
                "app_settings",
                "sync_events",
            ):
                await conn.execute(f"DELETE FROM {tbl}")
            await conn.execute("DELETE FROM fts_docs")

        await _insert_rows_dynamic(conn, "providers", tables_data["providers"], or_replace=True)
        await _insert_rows_dynamic(conn, "models", tables_data["models"], or_replace=True)
        await _insert_rows_dynamic(conn, "model_slots", filtered_slots, or_replace=True)
        await _insert_rows_dynamic(conn, "app_settings", filtered_settings, or_replace=True)
        await _insert_rows_dynamic(
            conn,
            "style_presets",
            tables_data.get("style_presets", []),
            or_replace=(mode == "replace"),
            or_ignore=(mode == "merge"),
        )
        await _insert_rows_dynamic(conn, "cards", filtered_cards, or_replace=True)
        await _insert_rows_dynamic(conn, "turns", filtered_turns, or_replace=True)
        await _insert_rows_dynamic(conn, "turn_memory_facts", filtered_facts, or_replace=True)
        await _insert_rows_dynamic(conn, "compactions", filtered_comps, or_replace=True)
        await _insert_rows_dynamic(conn, "scheduled_jobs", filtered_jobs, or_replace=True)
        await _insert_rows_dynamic(conn, "media_assets", filtered_media, or_replace=True)
        await _insert_rows_dynamic(
            conn,
            "st_card_gallery",
            filtered_gallery,
            or_replace=(mode == "replace"),
            or_ignore=(mode == "merge"),
        )
        if mode == "replace":
            await _insert_rows_dynamic(
                conn, "architect_sessions", tables_data["architect_sessions"], or_replace=True
            )
            await _insert_rows_dynamic(
                conn,
                "architect_draft_files",
                tables_data["architect_draft_files"],
                or_replace=True,
            )

    # 3. 清理内存缓存并热重载全部运行时服务
    if mode == "replace":
        rt.orchestrator._card_vfs_cache.clear()
        rt.orchestrator._git_trackers.clear()
        rt.orchestrator._abort_events.clear()
        rt.orchestrator._card_generations.clear()

    # 恢复默认做梦 Cron 设置
    saved_dream_cron = await rt.repo.get_app_setting("default_dream_cron")
    if isinstance(saved_dream_cron, str) and croniter.is_valid(saved_dream_cron.strip()):
        rt.settings.default_dream_cron = saved_dream_cron.strip()

    await rt.llm_registry.reload_from_db(rt.db)
    try:
        await rt.mcp_hub.reload()
    except Exception as exc:
        warnings.append(f"MCP 服务重载时出现警告: {exc}")

    # 为全部角色卡同步共享技能软链接、校验 Git 与重建 FTS5 / 调度任务
    all_cards = await rt.repo.list_cards()
    for card in all_cards:
        cdir = rt.settings.cards_dir / card.id
        if not cdir.is_dir():
            continue
        await asyncio.to_thread(
            sync_shared_symlinks,
            rt.settings.global_skills_dir,
            cdir / "MainAgentWorkSpace" / "Skills",
        )
        await asyncio.to_thread(
            sync_shared_symlinks,
            rt.settings.global_skills_dir,
            cdir / "BackAgentWorkSpace" / "Skills",
        )
        if card.id in imported_card_ids or mode == "replace":
            await rt.orchestrator.get_git_tracker(card.id).ensure_repo()
            await rt.orchestrator.get_card_vfs(card.id).rebuild_fts_index()
        await rt.scheduler.ensure_dream_job(card.id)
        await rt.scheduler.ensure_heartbeat_job(card)

    new_epoch = await rt.repo.rotate_sync_epoch()
    await rt.ws_manager.emit_sync_event(
        rt.repo,
        "card_updated",
        {"reason": "backup_imported", "mode": mode, "epoch": new_epoch},
        card_id=None,
    )

    return {
        "imported": True,
        "mode": mode,
        "epoch": new_epoch,
        "include_secrets": bool(manifest.get("include_secrets", False)),
        "counts": {
            "providers": len(tables_data["providers"]),
            "models": len(tables_data["models"]),
            "model_slots": len(filtered_slots),
            "cards_imported": len(filtered_cards),
            "cards_skipped": len(skipped_card_ids),
            "turns": len(filtered_turns),
            "media_assets": len(filtered_media),
            "gallery_items": len(filtered_gallery),
            **file_stats,
        },
        "warnings": warnings,
    }
