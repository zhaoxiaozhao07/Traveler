"""异步多媒体生图影子 Worker：执行卡片级软冷却、文本先行占位与后台落盘回填。"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import time
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx

from app.config import Settings
from app.db.models import MediaAssetRecord, new_uuid7, now_ts
from app.db.repositories import Repository
from app.sandbox.mcp_hub import MCPHub
from app.transport.ws_manager import WSManager

logger = logging.getLogger(__name__)

_MIME_EXT_MAP: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
}

_DATA_URI_RE = re.compile(
    r"data:(image/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)",
    re.IGNORECASE,
)
_HTTP_URL_RE = re.compile(r"https?://[^\s<>\"')\]`]+", re.IGNORECASE)

DEFAULT_MEDIA_MAX_RETRIES = 2
DEFAULT_MEDIA_RETRY_DELAYS: tuple[float, ...] = (3.0, 8.0)


def _detect_image_mime(data: bytes, fallback: str | None = None) -> str:
    """根据图片文件魔数与备选 Content-Type 精确判定图片 MIME 类型。"""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if fallback:
        cleaned = fallback.split(";", 1)[0].strip().lower()
        if cleaned in _MIME_EXT_MAP:
            return cleaned
    return "image/png"


class MediaWorker:
    """负责 MainAgent 自主生图与 Heartbeat 配图的冷却校验、异步落盘与事件广播。"""

    def __init__(
        self,
        *,
        settings: Settings,
        repo: Repository,
        mcp_hub: MCPHub,
        ws_manager: WSManager,
        http_client: httpx.AsyncClient | None = None,
        max_retries: int = DEFAULT_MEDIA_MAX_RETRIES,
        retry_delays: tuple[float, ...] = DEFAULT_MEDIA_RETRY_DELAYS,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.mcp_hub = mcp_hub
        self.ws_manager = ws_manager
        self._http_client = http_client
        self._max_retries = max(0, int(max_retries))
        self._retry_delays = retry_delays
        self._tasks: set[asyncio.Task[None]] = set()

    async def check_cooldown(self, card_id: str) -> tuple[bool, str]:
        """校验卡片级生图软冷却（默认至少间隔 5 轮或 15 分钟，满足其一即可放行）。"""
        latest = await self.repo.get_latest_generated_media(card_id)
        if latest is None:
            return True, "ok"

        elapsed_sec = max(0, now_ts() - latest.created_at)
        min_sec = self.settings.default_image_cooldown_minutes * 60
        turns_since = await self.repo.count_turns_after_timestamp(card_id, latest.created_at)
        min_turns = self.settings.default_image_cooldown_turns

        if elapsed_sec >= min_sec or turns_since >= min_turns:
            return True, "ok"

        remaining_min = max(1, (min_sec - elapsed_sec + 59) // 60)
        remaining_turns = max(1, min_turns - turns_since)
        return (
            False,
            f"生图冷却中：需再间隔约 {remaining_min} 分钟或 {remaining_turns} 轮对话后才可再次主动配图。",
        )

    async def enqueue_image_generation(
        self,
        *,
        card_id: str,
        turn_id: str | None,
        exposed_tool_name: str,
        arguments: dict[str, Any],
        prompt_summary: str,
        bypass_cooldown: bool = False,
    ) -> dict[str, Any]:
        """文本先行核心入口：通过冷却后立即写入 pending 资产、推占位事件并后台执行生图。"""
        if not bypass_cooldown:
            allowed, reason = await self.check_cooldown(card_id)
            if not allowed:
                return {"status": "cooldown", "message": reason}

        media_id = new_uuid7()
        ym = datetime.now().strftime("%Y%m")
        rel_path = f"{card_id}/{ym}/{media_id}.png"

        asset = MediaAssetRecord(
            id=media_id,
            card_id=card_id,
            turn_id=turn_id,
            mime_type="image/png",
            rel_path=rel_path,
            prompt_used=prompt_summary,
            status="pending",
            created_at=now_ts(),
        )
        await self.repo.create_media_asset(asset)

        await self.ws_manager.emit_sync_event(
            self.repo,
            "media_pending",
            {
                "media_id": media_id,
                "turn_id": turn_id,
                "prompt_used": prompt_summary,
                "status": "pending",
            },
            card_id=card_id,
        )

        task = asyncio.create_task(
            self._run_generation(
                media_id=media_id,
                card_id=card_id,
                turn_id=turn_id,
                exposed_tool_name=exposed_tool_name,
                arguments=arguments,
                ym=ym,
            ),
            name=f"media-worker-{media_id}",
        )
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

        return {"status": "queued", "media_id": media_id}

    async def _run_generation(
        self,
        *,
        media_id: str,
        card_id: str,
        turn_id: str | None,
        exposed_tool_name: str,
        arguments: dict[str, Any],
        ym: str,
    ) -> None:
        """后台实际调用生图 MCP 工具（带自动退避重试与错误记录），落盘并推送 media_ready。"""
        max_attempts = 1 + self._max_retries
        attempt_errors: list[dict[str, Any]] = []

        try:
            img_bytes: bytes | None = None
            mime_type = "image/png"
            attempts_used = 0

            for attempt in range(1, max_attempts + 1):
                attempts_used = attempt
                try:
                    res = await self.mcp_hub.call_exposed_tool(
                        exposed_tool_name,
                        arguments,
                        timeout=180.0,
                    )
                    if res.is_error:
                        raise RuntimeError(res.text or "生图 MCP 工具返回错误")

                    img_bytes, mime_type = await self._resolve_image_payload(
                        images=res.images,
                        structured_content=res.structured_content,
                        text=res.text,
                    )
                    break
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    err_entry = {
                        "attempt": attempt,
                        "at": int(time.time()),
                        "error_type": exc.__class__.__name__,
                        "message": str(exc)[:400],
                    }
                    attempt_errors.append(err_entry)
                    if attempt < max_attempts:
                        delay = (
                            self._retry_delays[min(attempt - 1, len(self._retry_delays) - 1)]
                            if self._retry_delays
                            else 0.0
                        )
                        logger.warning(
                            "异步生图任务 %s 第 %d/%d 次尝试失败，%.1fs 后自动重试: %s",
                            media_id,
                            attempt,
                            max_attempts,
                            delay,
                            exc,
                        )
                        if delay > 0:
                            await asyncio.sleep(delay)
                    else:
                        raise

            assert img_bytes is not None
            ext = _MIME_EXT_MAP.get(mime_type.lower(), ".png")
            rel_path = f"{card_id}/{ym}/{media_id}{ext}"
            abs_path = self.settings.media_dir / rel_path
            abs_path.parent.mkdir(parents=True, exist_ok=True)

            tmp_path = abs_path.with_suffix(abs_path.suffix + ".tmp")
            tmp_path.write_bytes(img_bytes)
            tmp_path.replace(abs_path)

            await self.repo.update_media_asset(
                media_id,
                status="ready",
                rel_path=rel_path,
                mime_type=mime_type,
            )

            # 若关联了具体轮次，将回填记录追加进 tool_trace 方便历史追溯
            if turn_id:
                turn = await self.repo.get_turn(turn_id)
                if turn is not None:
                    trace = list(turn.tool_trace)
                    backfill_entry: dict[str, Any] = {
                        "type": "media_backfill",
                        "media_id": media_id,
                        "rel_path": rel_path,
                        "mime_type": mime_type,
                        "attempts": attempts_used,
                        "completed_at": int(time.time()),
                    }
                    if attempt_errors:
                        backfill_entry["retry_errors"] = attempt_errors
                    trace.append(backfill_entry)
                    await self.repo.update_turn(turn_id, tool_trace=trace)

            await self.ws_manager.emit_sync_event(
                self.repo,
                "media_ready",
                {
                    "media_id": media_id,
                    "turn_id": turn_id,
                    "mime_type": mime_type,
                    "url": f"/api/v1/media/{media_id}",
                    "status": "ready",
                    "attempts": attempts_used,
                },
                card_id=card_id,
            )
        except asyncio.CancelledError:
            await self.repo.update_media_asset(media_id, status="failed")
            raise
        except Exception as exc:
            logger.warning(
                "异步生图任务 %s 经 %d 次尝试后仍失败: %s",
                media_id,
                max(1, len(attempt_errors)),
                exc,
            )
            await self.repo.update_media_asset(media_id, status="failed")
            if turn_id:
                turn = await self.repo.get_turn(turn_id)
                if turn is not None:
                    trace = list(turn.tool_trace)
                    trace.append(
                        {
                            "type": "media_error",
                            "media_id": media_id,
                            "error": str(exc)[:400],
                            "attempts": max(1, len(attempt_errors)),
                            "error_history": attempt_errors,
                            "failed_at": int(time.time()),
                        }
                    )
                    await self.repo.update_turn(turn_id, tool_trace=trace)
            await self.ws_manager.emit_sync_event(
                self.repo,
                "media_ready",
                {
                    "media_id": media_id,
                    "turn_id": turn_id,
                    "status": "failed",
                    "error": str(exc),
                    "attempts": max(1, len(attempt_errors)),
                },
                card_id=card_id,
            )

    async def _resolve_image_payload(
        self,
        *,
        images: list[tuple[bytes, str]],
        structured_content: Any,
        text: str = "",
    ) -> tuple[bytes, str]:
        """全面解析 MCP 生图返回：支持二进制 ImageContent、Base64/Data URI、本地文件及远程图片 URL。"""
        # 1. 优先尝试直接提取本地二进制 / Base64 / 本地文件
        try:
            return self._extract_image_payload(images, structured_content)
        except RuntimeError:
            pass

        # 2. 从 structured_content / text 收集候选 Data URI、Base64、本地路径或 HTTP(S) URL
        candidate_urls: list[str] = []

        def _inspect_value(val: Any) -> tuple[bytes, str] | None:
            if isinstance(val, dict):
                b64 = val.get("image_base64") or val.get("data") or val.get("b64_json")
                mime = str(val.get("mime_type") or "")
                if isinstance(b64, str) and b64.strip():
                    m_uri = _DATA_URI_RE.search(b64)
                    if m_uri:
                        raw = base64.b64decode(re.sub(r"\s+", "", m_uri.group(2)))
                        return raw, _detect_image_mime(raw, m_uri.group(1))
                    if not b64.strip().startswith(("http://", "https://")):
                        raw = base64.b64decode(b64.strip())
                        return raw, _detect_image_mime(raw, mime or None)
                local_path = val.get("file_path") or val.get("path")
                if isinstance(local_path, str) and Path(local_path).is_file():
                    raw = Path(local_path).read_bytes()
                    return raw, _detect_image_mime(raw, mime or None)
                for url_key in ("url", "image_url", "imageUrl", "link", "href"):
                    u = val.get(url_key)
                    if isinstance(u, str) and u.strip().startswith(("http://", "https://")):
                        candidate_urls.append(u.strip())
                for nested in val.values():
                    found = _inspect_value(nested)
                    if found is not None:
                        return found
            elif isinstance(val, list):
                for item in val:
                    found = _inspect_value(item)
                    if found is not None:
                        return found
            elif isinstance(val, str):
                s = val.strip()
                if not s:
                    return None
                m_uri = _DATA_URI_RE.search(s)
                if m_uri:
                    raw = base64.b64decode(re.sub(r"\s+", "", m_uri.group(2)))
                    return raw, _detect_image_mime(raw, m_uri.group(1))
                if (s.startswith("{") and s.endswith("}")) or (s.startswith("[") and s.endswith("]")):
                    try:
                        parsed = json.loads(s)
                        found = _inspect_value(parsed)
                        if found is not None:
                            return found
                    except ValueError:
                        pass
                for match in _HTTP_URL_RE.findall(s):
                    cleaned_url = match.rstrip(".,;:!?")
                    if cleaned_url not in candidate_urls:
                        candidate_urls.append(cleaned_url)
            return None

        found_direct = _inspect_value(structured_content)
        if found_direct is not None:
            return found_direct

        found_text = _inspect_value(text)
        if found_text is not None:
            return found_text

        # 3. 逐个尝试下载提取到的 HTTP(S) 图片链接
        last_dl_err: Exception | None = None
        for url in candidate_urls:
            try:
                return await self._download_image_url(url)
            except Exception as exc:
                last_dl_err = exc
                logger.warning("下载生图 MCP 返回的图片链接失败 (%s): %s", url, exc)

        if last_dl_err is not None:
            raise RuntimeError(f"生图 MCP 返回了图片链接但下载失败: {last_dl_err}") from last_dl_err
        snippet = (text or "").strip()[:160]
        raise RuntimeError(
            f"生图 MCP 返回结果中未包含有效图片数据{f'（原文摘要: {snippet}）' if snippet else ''}"
        )

    async def _download_image_url(self, url: str) -> tuple[bytes, str]:
        """下载生图 MCP 返回的公网图片链接并校验其为有效二进制图像。"""
        if self._http_client is not None:
            resp = await self._http_client.get(url, follow_redirects=True, timeout=60.0)
        else:
            async with httpx.AsyncClient(follow_redirects=True, timeout=60.0) as client:
                resp = await client.get(url)

        if resp.status_code >= 400:
            raise RuntimeError(f"HTTP {resp.status_code}")

        raw = resp.content
        if not raw:
            raise RuntimeError("响应内容为空")

        header_ct = (resp.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        is_magic_image = (
            raw.startswith(b"\x89PNG\r\n\x1a\n")
            or raw.startswith(b"\xff\xd8\xff")
            or (len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP")
            or raw.startswith((b"GIF87a", b"GIF89a"))
        )
        if not is_magic_image and not header_ct.startswith("image/"):
            raise RuntimeError(f"下载内容非图片格式（Content-Type={header_ct or 'unknown'}）")

        mime_type = _detect_image_mime(raw, header_ct or None)
        return raw, mime_type

    @staticmethod
    def _extract_image_payload(
        images: list[tuple[bytes, str]],
        structured_content: Any,
    ) -> tuple[bytes, str]:
        """从 MCP 返回内容中提取直接内嵌的图片二进制数据及 MIME 类型。"""
        if images:
            data, mime = images[0]
            return data, _detect_image_mime(data, mime)
        if isinstance(structured_content, dict):
            b64 = structured_content.get("image_base64") or structured_content.get("data")
            mime = str(structured_content.get("mime_type") or "")
            if isinstance(b64, str) and b64 and not b64.strip().startswith(("http://", "https://")):
                m_uri = _DATA_URI_RE.search(b64)
                if m_uri:
                    raw = base64.b64decode(re.sub(r"\s+", "", m_uri.group(2)))
                    return raw, _detect_image_mime(raw, m_uri.group(1))
                raw = base64.b64decode(b64)
                return raw, _detect_image_mime(raw, mime or None)
            local_path = structured_content.get("file_path")
            if isinstance(local_path, str) and Path(local_path).is_file():
                raw = Path(local_path).read_bytes()
                return raw, _detect_image_mime(raw, mime or None)
        raise RuntimeError("生图 MCP 返回结果中未包含有效图片数据")

    async def save_uploaded_media(
        self,
        *,
        card_id: str,
        data: bytes,
        mime_type: str,
        turn_id: str | None = None,
    ) -> MediaAssetRecord:
        """保存用户通过 REST 上传的多媒体文件至全局 media 目录并落库。"""
        media_id = new_uuid7()
        ym = datetime.now().strftime("%Y%m")
        ext = _MIME_EXT_MAP.get(mime_type.lower(), ".bin")
        rel_path = f"{card_id}/{ym}/{media_id}{ext}"
        abs_path = self.settings.media_dir / rel_path
        abs_path.parent.mkdir(parents=True, exist_ok=True)
        abs_path.write_bytes(data)

        record = MediaAssetRecord(
            id=media_id,
            card_id=card_id,
            turn_id=turn_id,
            mime_type=mime_type,
            rel_path=rel_path,
            prompt_used=None,
            status="ready",
            created_at=now_ts(),
        )
        return await self.repo.create_media_asset(record)

    async def wait_all(self, timeout: float = 10.0) -> None:
        """等待当前全部在途后台生图任务完成（供测试与优雅停机使用）。"""
        if not self._tasks:
            return
        await asyncio.wait(list(self._tasks), timeout=timeout)

    async def shutdown(self) -> None:
        """停机时取消所有未完成的后台生图任务。"""
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
