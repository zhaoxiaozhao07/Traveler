"""REST API（/api/v1）与 WebSocket（/ws）路由定义层。"""

from __future__ import annotations

import logging
from typing import Any, Literal

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    Header,
    HTTPException,
    Query,
    Request,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.db.models import (
    ApiType,
    CacheRetention,
    HeartbeatConfig,
    ModelRecord,
    ModelSlotRecord,
    ProviderRecord,
    SlotName,
    ThinkingLevel,
    TriggerConfig,
    now_ts,
)
from app.engine.orchestrator import CardNotFoundError, OrchestratorError, TurnNotFoundError
from app.llm.registry import encrypt_api_key
from app.sandbox.skill_loader import discover_skills, validate_skill_dir
from app.sandbox.vfs import (
    AgentRole,
    VFSPathViolationError,
    VFSReadOnlyError,
    VFSThreatDetectedError,
)
from app.transport.ws_manager import FastAPIWebSocketChannel

logger = logging.getLogger(__name__)


# =============================================================================
# 请求与响应 Schema
# =============================================================================


class CardConfigPatchRequest(BaseModel):
    """局部更新角色卡配置的请求体。"""

    name: str | None = None
    avatar_media_id: str | None = None
    trigger_config: TriggerConfig | None = None
    heartbeat_config: HeartbeatConfig | None = None
    compact_ratio: float | None = Field(default=None, gt=0.0, le=1.0)
    compact_max_tokens: int | None = Field(default=None, ge=1000)
    retain_director_notes: bool | None = None


class FileWriteRequest(BaseModel):
    """写入角色卡工作区文件的请求体。"""

    content: str


class SubmitTurnRequest(BaseModel):
    """提交新一轮用户发言的请求体。"""

    content: str | list[dict[str, Any]]
    force_director: bool = False
    hint: str | None = None


class RegenerateRequest(BaseModel):
    """双模式重生成请求体。"""

    mode: Literal["main_only", "full_turn"] = "main_only"
    hint: str | None = None


class RewindRequest(BaseModel):
    """回退到第 K 轮的请求体（允许 0 表示回退到首轮开始前）。"""

    target_turn_index: int = Field(ge=0)


class ProviderCreateRequest(BaseModel):
    """新增供应商配置请求体。"""

    id: str = Field(min_length=1, max_length=64)
    display_name: str = Field(min_length=1)
    api_type: ApiType
    base_url: str = Field(min_length=1)
    api_key: str = Field(
        description="支持明文密钥（自动 Fernet 加密落库）、env:VAR_NAME 环境变量引用或 plain:... 前缀"
    )
    extra_headers: dict[str, Any] = Field(default_factory=dict)
    compat_json: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True


class ProviderPatchRequest(BaseModel):
    """局部更新供应商配置请求体。"""

    display_name: str | None = None
    api_type: ApiType | None = None
    base_url: str | None = None
    api_key: str | None = None
    extra_headers: dict[str, Any] | None = None
    compat_json: dict[str, Any] | None = None
    enabled: bool | None = None


class ModelCreateRequest(BaseModel):
    """注册模型请求体。"""

    id: str | None = None  # 省略时自动按 provider_id/model_name 拼装
    provider_id: str
    model_name: str
    context_window: int = Field(gt=0)
    max_output_tokens: int = Field(default=8192, gt=0)
    supports_vision: bool = False
    supports_reasoning: bool = False
    default_thinking_level: ThinkingLevel = "off"
    cache_retention: CacheRetention = "auto"
    input_price_per_m: float = 0.0
    output_price_per_m: float = 0.0


class ModelPatchRequest(BaseModel):
    """局部更新模型参数请求体。"""

    context_window: int | None = Field(default=None, gt=0)
    max_output_tokens: int | None = Field(default=None, gt=0)
    supports_vision: bool | None = None
    supports_reasoning: bool | None = None
    default_thinking_level: ThinkingLevel | None = None
    cache_retention: CacheRetention | None = None
    input_price_per_m: float | None = None
    output_price_per_m: float | None = None


class ModelSlotItemRequest(BaseModel):
    """单条槽位配置项。"""

    slot_name: SlotName
    model_id: str | None = Field(default=None, description="传 null 表示删除该作用域下该槽位覆写")
    temperature: float = 0.8
    thinking_level: ThinkingLevel | None = None


class ModelSlotsPutRequest(BaseModel):
    """批量或单条设置某作用域（__global__ 或 card_id）的模型槽位。"""

    slots: list[ModelSlotItemRequest]


# =============================================================================
# 鉴权与辅助工具
# =============================================================================


def _get_runtime(request: Request) -> Any:
    runtime = getattr(request.app.state, "runtime", None)
    if runtime is None:
        raise HTTPException(status_code=503, detail="后端运行时尚未就绪")
    return runtime


def _verify_auth(
    request: Request,
    authorization: str | None = Header(default=None),
    x_auth_token: str | None = Header(default=None),
    token: str | None = Query(default=None),
) -> None:
    """校验全局令牌；若未配置 RP_AUTH_TOKEN 则允许本地开发免鉴权访问。"""
    runtime = _get_runtime(request)
    expected = (runtime.settings.auth_token or "").strip()
    if not expected:
        return

    provided = ""
    if authorization and authorization.lower().startswith("bearer "):
        provided = authorization[7:].strip()
    elif x_auth_token:
        provided = x_auth_token.strip()
    elif token:
        provided = token.strip()

    if provided != expected:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="鉴权令牌无效或缺失")


def _encode_api_key_for_storage(raw_key: str, runtime: Any) -> str:
    """将请求传入的 api_key 规范化为落库格式：env:/plain: 原样保留，其余自动 Fernet 加密。"""
    val = raw_key.strip()
    if val.startswith(("env:", "plain:", "enc:")):
        return val
    fernet = runtime.settings.get_fernet()
    return f"enc:{encrypt_api_key(val, fernet)}"


def _serialize_provider_safe(provider: ProviderRecord) -> dict[str, Any]:
    """脱敏输出供应商信息，绝不向外部泄露明文或密文 API Key。"""
    raw = provider.api_key_enc or ""
    if raw.startswith("env:"):
        key_mode = "env"
        key_hint = raw
    elif raw.startswith("plain:"):
        key_mode = "plain"
        key_hint = "plain:***"
    else:
        key_mode = "encrypted"
        key_hint = "enc:***"

    return {
        "id": provider.id,
        "display_name": provider.display_name,
        "api_type": provider.api_type,
        "base_url": provider.base_url,
        "api_key_mode": key_mode,
        "api_key_hint": key_hint,
        "has_api_key": bool(raw.strip()),
        "extra_headers": provider.extra_headers,
        "compat_json": provider.compat_json,
        "enabled": provider.enabled,
        "updated_at": provider.updated_at,
    }


def _map_domain_error(exc: Exception) -> HTTPException:
    """将领域与沙箱异常统一映射为清晰的 HTTP 状态码。"""
    if isinstance(exc, (CardNotFoundError, TurnNotFoundError, FileNotFoundError)):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, (VFSPathViolationError, VFSReadOnlyError)):
        return HTTPException(status_code=403, detail=str(exc))
    if isinstance(exc, (VFSThreatDetectedError, ValueError)):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, OrchestratorError):
        return HTTPException(status_code=409, detail=str(exc))
    return HTTPException(status_code=500, detail=str(exc))


# =============================================================================
# REST API 路由注册（/api/v1）
# =============================================================================


def build_api_router() -> APIRouter:
    """构造前缀为 /api/v1 的全部核心 REST 路由。"""
    router = APIRouter(prefix="/api/v1", dependencies=[Depends(_verify_auth)])

    # --- 1. 角色卡与工作区文件 ---

    @router.get("/cards")
    async def list_cards(request: Request) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        cards = await rt.repo.list_cards()
        return [c.model_dump() for c in cards]

    @router.post("/cards/rescan")
    async def rescan_cards(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        cards = await rt.orchestrator.rescan_cards()
        for card in cards:
            await rt.scheduler.ensure_dream_job(card.id)
            await rt.scheduler.ensure_heartbeat_job(card)
        return {"count": len(cards), "cards": [c.model_dump() for c in cards]}

    @router.get("/cards/{card_id}")
    async def get_card(card_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        card = await rt.repo.get_card(card_id)
        if card is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        return card.model_dump()

    @router.patch("/cards/{card_id}/config")
    async def patch_card_config(
        card_id: str,
        body: CardConfigPatchRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        existing = await rt.repo.get_card(card_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")

        updates = body.model_dump(exclude_unset=True)
        updated = await rt.repo.update_card_fields(card_id, **updates)
        if updated is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")

        if "heartbeat_config" in updates:
            await rt.scheduler.ensure_heartbeat_job(updated)

        await rt.ws_manager.emit_sync_event(
            rt.repo,
            "card_updated",
            {"card_id": card_id, "updated_fields": sorted(updates.keys())},
            card_id=card_id,
        )
        return updated.model_dump()

    @router.get("/cards/{card_id}/files")
    async def list_card_files(
        card_id: str,
        request: Request,
        path: str = Query(default="."),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            vfs = rt.orchestrator.get_card_vfs(card_id)
            return await vfs.list_dir(AgentRole.ADMIN, path)
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/cards/{card_id}/files/{file_path:path}")
    async def read_card_file(card_id: str, file_path: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            vfs = rt.orchestrator.get_card_vfs(card_id)
            content = await vfs.read_file(AgentRole.ADMIN, file_path)
            return {"card_id": card_id, "path": file_path, "content": content}
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.put("/cards/{card_id}/files/{file_path:path}")
    async def write_card_file(
        card_id: str,
        file_path: str,
        body: FileWriteRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            async with rt.orchestrator.get_card_lock(card_id):
                vfs = rt.orchestrator.get_card_vfs(card_id)
                written_rel = await vfs.write_file(AgentRole.ADMIN, file_path, body.content)
                tracker = rt.orchestrator.get_git_tracker(card_id)
                commit_sha = await tracker.commit_snapshot(f"chore(file): 更新 {written_rel}")
                await rt.repo.mark_prefix_dirty(card_id)
            await rt.ws_manager.emit_sync_event(
                rt.repo,
                "card_updated",
                {"card_id": card_id, "file_updated": written_rel, "commit": commit_sha},
                card_id=card_id,
            )
            return {"card_id": card_id, "path": written_rel, "commit": commit_sha}
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    # --- 2. 对话与回溯 ---

    @router.get("/cards/{card_id}/turns")
    async def list_turns(
        card_id: str,
        request: Request,
        before: int | None = Query(default=None),
        limit: int = Query(default=50, ge=1, le=200),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        turns = await rt.repo.list_turns(card_id, before_index=before, limit=limit)
        return [t.model_dump() for t in turns]

    @router.post("/cards/{card_id}/turns")
    async def submit_turn(
        card_id: str,
        body: SubmitTurnRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            turn = await rt.orchestrator.submit_user_turn(
                card_id,
                body.content,
                force_director=body.force_director,
                hint=body.hint,
            )
            return turn.model_dump()
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.post("/cards/{card_id}/turns/abort")
    async def abort_turn(card_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        aborted = await rt.orchestrator.abort_turn(card_id)
        return {"card_id": card_id, "aborted": aborted}

    @router.post("/cards/{card_id}/turns/regenerate")
    async def regenerate_turn(
        card_id: str,
        body: RegenerateRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            turn = await rt.orchestrator.regenerate_last_turn(
                card_id,
                mode=body.mode,
                hint=body.hint,
            )
            return turn.model_dump()
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.post("/cards/{card_id}/rewind")
    async def rewind_card(
        card_id: str,
        body: RewindRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            return await rt.orchestrator.rewind_to_turn(card_id, body.target_turn_index)
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    # --- 3. 供应商、模型与热更新槽位 ---

    @router.get("/providers")
    async def list_providers(request: Request) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        providers = await rt.repo.list_providers()
        return [_serialize_provider_safe(p) for p in providers]

    @router.post("/providers", status_code=201)
    async def create_provider(body: ProviderCreateRequest, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        encoded_key = _encode_api_key_for_storage(body.api_key, rt)
        rec = await rt.repo.upsert_provider(
            ProviderRecord(
                id=body.id,
                display_name=body.display_name,
                api_type=body.api_type,
                base_url=body.base_url,
                api_key_enc=encoded_key,
                extra_headers=body.extra_headers,
                compat_json=body.compat_json,
                enabled=body.enabled,
                updated_at=now_ts(),
            )
        )
        await rt.llm_registry.reload_from_db(rt.db)
        return _serialize_provider_safe(rec)

    @router.patch("/providers/{provider_id}")
    async def patch_provider(
        provider_id: str,
        body: ProviderPatchRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        existing = await rt.repo.get_provider(provider_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"供应商不存在: {provider_id}")

        updates = body.model_dump(exclude_unset=True)
        if "api_key" in updates:
            raw_key = updates.pop("api_key")
            if raw_key is not None:
                updates["api_key_enc"] = _encode_api_key_for_storage(raw_key, rt)

        merged = existing.model_copy(update=updates)
        saved = await rt.repo.upsert_provider(merged)
        await rt.llm_registry.reload_from_db(rt.db)
        return _serialize_provider_safe(saved)

    @router.delete("/providers/{provider_id}")
    async def delete_provider(provider_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        deleted = await rt.repo.delete_provider(provider_id)
        if not deleted:
            raise HTTPException(status_code=404, detail=f"供应商不存在: {provider_id}")
        await rt.llm_registry.reload_from_db(rt.db)
        return {"deleted": True, "id": provider_id}

    @router.get("/models")
    async def list_models(
        request: Request,
        provider_id: str | None = Query(default=None),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        models = await rt.repo.list_models(provider_id=provider_id)
        return [m.model_dump() for m in models]

    @router.post("/models", status_code=201)
    async def create_model(body: ModelCreateRequest, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_provider(body.provider_id) is None:
            raise HTTPException(status_code=400, detail=f"所属供应商不存在: {body.provider_id}")
        model_id = body.id or f"{body.provider_id}/{body.model_name}"
        saved = await rt.repo.upsert_model(
            ModelRecord(
                id=model_id,
                provider_id=body.provider_id,
                model_name=body.model_name,
                context_window=body.context_window,
                max_output_tokens=body.max_output_tokens,
                supports_vision=body.supports_vision,
                supports_reasoning=body.supports_reasoning,
                default_thinking_level=body.default_thinking_level,
                cache_retention=body.cache_retention,
                input_price_per_m=body.input_price_per_m,
                output_price_per_m=body.output_price_per_m,
            )
        )
        await rt.llm_registry.reload_from_db(rt.db)
        return saved.model_dump()

    @router.patch("/models/{model_id:path}")
    async def patch_model(
        model_id: str,
        body: ModelPatchRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        existing = await rt.repo.get_model(model_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"模型不存在: {model_id}")
        updates = body.model_dump(exclude_unset=True)
        saved = await rt.repo.upsert_model(existing.model_copy(update=updates))
        await rt.llm_registry.reload_from_db(rt.db)
        return saved.model_dump()

    @router.delete("/models/{model_id:path}")
    async def delete_model(model_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        deleted = await rt.repo.delete_model(model_id)
        if not deleted:
            raise HTTPException(status_code=404, detail=f"模型不存在: {model_id}")
        await rt.llm_registry.reload_from_db(rt.db)
        return {"deleted": True, "id": model_id}

    @router.get("/model-slots/{scope_id}")
    async def get_model_slots(scope_id: str, request: Request) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        slots = await rt.repo.list_model_slots(scope_id=scope_id)
        return [s.model_dump() for s in slots]

    @router.put("/model-slots/{scope_id}")
    async def put_model_slots(
        scope_id: str,
        body: ModelSlotsPutRequest,
        request: Request,
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        for item in body.slots:
            if item.model_id is None:
                await rt.repo.delete_model_slot(scope_id, item.slot_name)
            else:
                if await rt.repo.get_model(item.model_id) is None:
                    raise HTTPException(status_code=400, detail=f"目标模型不存在: {item.model_id}")
                await rt.repo.upsert_model_slot(
                    ModelSlotRecord(
                        scope_id=scope_id,
                        slot_name=item.slot_name,
                        model_id=item.model_id,
                        temperature=item.temperature,
                        thinking_level=item.thinking_level,
                        updated_at=now_ts(),
                    )
                )
        await rt.llm_registry.reload_from_db(rt.db)
        updated = await rt.repo.list_model_slots(scope_id=scope_id)
        return [s.model_dump() for s in updated]

    # --- 4. 运维、技能、MCP、离线同步与多媒体 ---

    @router.post("/cards/{card_id}/dream")
    async def trigger_dream(card_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        return await rt.dreamer.run_dream(card_id, manual=True)

    @router.post("/cards/{card_id}/compact")
    async def trigger_compact(
        card_id: str,
        request: Request,
        force: bool = Query(default=True),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        compaction = await rt.compactor.compact_card(card_id, force=force)
        if compaction is None:
            return {"compacted": False, "compaction": None}
        return {"compacted": True, "compaction": compaction.model_dump()}

    @router.get("/skills")
    async def list_skills(
        request: Request,
        card_id: str | None = Query(default=None),
        agent: Literal["main", "back"] = Query(default="main"),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        if card_id:
            ws_sub = "MainAgentWorkSpace" if agent == "main" else "BackAgentWorkSpace"
            target_dir = rt.settings.cards_dir / card_id / ws_sub / "Skills"
        else:
            target_dir = rt.settings.global_skills_dir

        discovered = discover_skills(target_dir, rt.settings.global_skills_dir)
        result: list[dict[str, Any]] = []
        for meta in discovered.values():
            issues = validate_skill_dir(meta.skill_dir)
            result.append(
                {
                    "name": meta.name,
                    "description": meta.description,
                    "license": meta.license,
                    "compatibility": meta.compatibility,
                    "allowed_tools": meta.allowed_tools,
                    "allowed_env": list(meta.allowed_env),
                    "metadata": meta.metadata,
                    "is_shared": meta.is_shared,
                    "issues": [{"level": i.level, "message": i.message} for i in issues],
                }
            )
        return result

    @router.get("/mcp/servers")
    async def list_mcp_servers(request: Request) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        return rt.mcp_hub.list_servers()

    @router.post("/mcp/reload")
    async def reload_mcp_servers(request: Request) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        return await rt.mcp_hub.reload()

    @router.get("/sync")
    async def get_sync_events(
        request: Request,
        after_seq: int = Query(default=0, ge=0),
        limit: int = Query(default=200, ge=1, le=500),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        # 多查 1 条判断 has_more
        rows = await rt.repo.list_sync_events(after_seq=after_seq, limit=limit + 1)
        has_more = len(rows) > limit
        page = rows[:limit]
        head_row = await rt.db.fetchone("SELECT COALESCE(MAX(seq_id), 0) AS head_seq FROM sync_events")
        head_seq = int(head_row["head_seq"]) if head_row else 0
        next_seq = page[-1].seq_id if page else after_seq
        return {
            "events": [e.model_dump() for e in page],
            "head_seq": head_seq,
            "next_seq": next_seq,
            "has_more": has_more,
        }

    @router.get("/media/{media_id}")
    async def get_media_file(media_id: str, request: Request) -> FileResponse:
        rt = _get_runtime(request)
        asset = await rt.repo.get_media_asset(media_id)
        if asset is None:
            raise HTTPException(status_code=404, detail=f"媒体资源不存在: {media_id}")
        if asset.status != "ready":
            raise HTTPException(status_code=409, detail=f"媒体资源尚未就绪（状态: {asset.status}）")

        media_root = rt.settings.media_dir.resolve()
        target = (media_root / asset.rel_path).resolve()
        try:
            target.relative_to(media_root)
        except ValueError as exc:
            raise HTTPException(status_code=403, detail="媒体文件路径非法") from exc
        if not target.is_file():
            raise HTTPException(status_code=404, detail="媒体文件已丢失")
        return FileResponse(path=target, media_type=asset.mime_type)

    @router.post("/media/upload", status_code=201)
    async def upload_media_file(
        request: Request,
        card_id: str = Form(...),
        turn_id: str | None = Form(default=None),
        file: UploadFile = File(...),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        raw_bytes = await file.read()
        if not raw_bytes:
            raise HTTPException(status_code=400, detail="上传文件不能为空")
        mime_type = file.content_type or "application/octet-stream"
        asset = await rt.media_worker.save_uploaded_media(
            card_id=card_id,
            data=raw_bytes,
            mime_type=mime_type,
            turn_id=turn_id,
        )
        return {
            **asset.model_dump(),
            "url": f"/api/v1/media/{asset.id}",
        }

    return router


# =============================================================================
# WebSocket 实时事件路由（/ws?token=...）
# =============================================================================


def register_ws_route(app: Any) -> None:
    """将 /ws 实时通道端点注册到 FastAPI 应用。"""

    @app.websocket("/ws")
    async def websocket_endpoint(
        websocket: WebSocket,
        token: str | None = Query(default=None),
    ) -> None:
        rt = getattr(app.state, "runtime", None)
        if rt is None:
            await websocket.close(code=1011, reason="Server not ready")
            return

        expected = (rt.settings.auth_token or "").strip()
        if expected:
            auth_header = websocket.headers.get("authorization", "")
            provided = ""
            if auth_header.lower().startswith("bearer "):
                provided = auth_header[7:].strip()
            elif token:
                provided = token.strip()
            if provided != expected:
                await websocket.close(code=1008, reason="Unauthorized")
                return

        await websocket.accept()
        channel = FastAPIWebSocketChannel(websocket)
        channel.start_writer()
        channel_id = await rt.ws_manager.register(channel)
        try:
            while True:
                msg = await websocket.receive_json()
                if not isinstance(msg, dict):
                    continue
                mtype = msg.get("type")
                if mtype == "ping":
                    await rt.ws_manager.update_presence(channel_id)
                    await channel.send_json({"kind": "control", "event_type": "pong", "ts": now_ts()})
                elif mtype == "presence":
                    active_card = msg.get("card_id")
                    await rt.ws_manager.update_presence(
                        channel_id,
                        active_card_id=str(active_card) if active_card else "",
                    )
        except WebSocketDisconnect:
            pass
        except Exception as exc:
            logger.debug("WebSocket 连接 %s 异常断开: %s", channel_id, exc)
        finally:
            await rt.ws_manager.unregister(channel_id)
            await channel.close()
