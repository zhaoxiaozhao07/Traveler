"""异步多媒体生图影子 Worker：执行卡片级软冷却、文本先行占位与后台落盘回填。"""

from __future__ import annotations

import asyncio
import base64
import logging
import time
from datetime import datetime
from pathlib import Path
from typing import Any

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


class MediaWorker:
    """负责 MainAgent 自主生图与 Heartbeat 配图的冷却校验、异步落盘与事件广播。"""

    def __init__(
        self,
        *,
        settings: Settings,
        repo: Repository,
        mcp_hub: MCPHub,
        ws_manager: WSManager,
    ) -> None:
        self.settings = settings
        self.repo = repo
        self.mcp_hub = mcp_hub
        self.ws_manager = ws_manager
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
        """后台实际调用生图 MCP 工具，将产出图片落盘至 MainWorkSpace/media/ 并推送 media_ready。"""
        try:
            res = await self.mcp_hub.call_exposed_tool(exposed_tool_name, arguments, timeout=180.0)
            if res.is_error:
                raise RuntimeError(res.text or "生图 MCP 工具返回错误")

            img_bytes, mime_type = self._extract_image_payload(res.images, res.structured_content)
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
                    trace.append(
                        {
                            "type": "media_backfill",
                            "media_id": media_id,
                            "rel_path": rel_path,
                            "mime_type": mime_type,
                            "completed_at": int(time.time()),
                        }
                    )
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
                },
                card_id=card_id,
            )
        except asyncio.CancelledError:
            await self.repo.update_media_asset(media_id, status="failed")
            raise
        except Exception as exc:
            logger.warning("异步生图任务 %s 失败: %s", media_id, exc)
            await self.repo.update_media_asset(media_id, status="failed")
            await self.ws_manager.emit_sync_event(
                self.repo,
                "media_ready",
                {
                    "media_id": media_id,
                    "turn_id": turn_id,
                    "status": "failed",
                    "error": str(exc),
                },
                card_id=card_id,
            )

    @staticmethod
    def _extract_image_payload(
        images: list[tuple[bytes, str]],
        structured_content: Any,
    ) -> tuple[bytes, str]:
        """从 MCP 返回内容中提取图片二进制数据及 MIME 类型。"""
        if images:
            return images[0]
        if isinstance(structured_content, dict):
            b64 = structured_content.get("image_base64") or structured_content.get("data")
            mime = str(structured_content.get("mime_type") or "image/png")
            if isinstance(b64, str) and b64:
                return base64.b64decode(b64), mime
            local_path = structured_content.get("file_path")
            if isinstance(local_path, str) and Path(local_path).is_file():
                return Path(local_path).read_bytes(), mime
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
