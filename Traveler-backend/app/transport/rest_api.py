"""REST API（/api/v1）与 WebSocket（/ws）路由定义层。"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
from typing import Any, Literal

from croniter import croniter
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
    DreamConfig,
    HeartbeatConfig,
    JobStatus,
    JobType,
    JsonOutputMode,
    ModelRecord,
    ModelSlotRecord,
    ProviderRecord,
    SlotName,
    ThinkingLevel,
    TriggerConfig,
    now_ts,
)
from app.engine.orchestrator import CardNotFoundError, OrchestratorError, TurnNotFoundError
from app.llm.registry import (
    ApiKeyResolutionError,
    LLMRegistryError,
    SlotResolutionError,
    encrypt_api_key,
)
from app.sandbox.mcp_hub import MCPServerConfig
from app.sandbox.skill_loader import (
    SkillPathViolationError,
    discover_skills,
    import_skill_files,
    sync_shared_symlinks,
    validate_skill_dir,
)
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
    dream_config: DreamConfig | None = None
    compact_ratio: float | None = Field(default=None, gt=0.0, le=1.0)
    compact_max_tokens: int | None = Field(default=None, ge=1000)
    retain_director_notes: bool | None = None


class RuntimeSettingsPatchRequest(BaseModel):
    """局部更新全局运行策略配置的请求体。"""

    default_dream_cron: str | None = None
    default_compact_ratio: float | None = Field(default=None, gt=0.0, le=1.0)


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
    json_output_mode: JsonOutputMode = "auto"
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
    json_output_mode: JsonOutputMode | None = None
    input_price_per_m: float | None = None
    output_price_per_m: float | None = None


class ProbeJsonRequest(BaseModel):
    """配置模型前预检强化 JSON 输出能力的请求体。"""

    model_name: str = Field(min_length=1)


class ModelBatchCreateRequest(BaseModel):
    """批量注册上游拉取模型的请求体。"""

    models: list[ModelCreateRequest] = Field(min_length=1)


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
    if isinstance(exc, (CardNotFoundError, TurnNotFoundError, FileNotFoundError, LookupError)):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, (VFSPathViolationError, VFSReadOnlyError)):
        return HTTPException(status_code=403, detail=str(exc))
    if isinstance(exc, (VFSThreatDetectedError, ValueError, SlotResolutionError)):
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
        for non_null_key in ("trigger_config", "heartbeat_config", "dream_config"):
            if non_null_key in updates and updates[non_null_key] is None:
                updates.pop(non_null_key)

        updated = await rt.repo.update_card_fields(card_id, **updates)
        if updated is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")

        if "heartbeat_config" in updates:
            await rt.scheduler.ensure_heartbeat_job(updated)
        if "dream_config" in updates:
            await rt.scheduler.ensure_dream_job(card_id)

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
        try:
            res = rt.orchestrator.abort_turn(card_id)
            aborted = await res if inspect.isawaitable(res) else bool(res)
            return {"card_id": card_id, "aborted": bool(aborted)}
        except Exception as exc:
            raise _map_domain_error(exc) from exc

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

    @router.post("/providers/{provider_id}/fetch-models")
    async def fetch_provider_models(provider_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_provider(provider_id) is None:
            raise HTTPException(status_code=404, detail=f"供应商不存在: {provider_id}")
        await rt.llm_registry.reload_from_db(rt.db)
        existing_models = await rt.repo.list_models(provider_id=provider_id)
        existing_names = {m.model_name for m in existing_models}
        try:
            return await rt.llm_registry.fetch_remote_models(
                provider_id,
                existing_model_names=existing_names,
            )
        except ApiKeyResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except SlotResolutionError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except LLMRegistryError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @router.post("/providers/{provider_id}/probe-json")
    async def probe_provider_model_json(
        provider_id: str,
        body: ProbeJsonRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_provider(provider_id) is None:
            raise HTTPException(status_code=404, detail=f"供应商不存在: {provider_id}")
        await rt.llm_registry.reload_from_db(rt.db)
        try:
            return await rt.llm_registry.probe_json_output_support(
                provider_id,
                body.model_name.strip(),
            )
        except ApiKeyResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except SlotResolutionError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except LLMRegistryError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @router.get("/models")
    async def list_models(
        request: Request,
        provider_id: str | None = Query(default=None),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        models = await rt.repo.list_models(provider_id=provider_id)
        return [m.model_dump() for m in models]

    @router.post("/models/batch", status_code=201)
    async def batch_create_models(body: ModelBatchCreateRequest, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        checked_providers: set[str] = set()
        saved_models: list[dict[str, Any]] = []
        for item in body.models:
            if item.provider_id not in checked_providers:
                if await rt.repo.get_provider(item.provider_id) is None:
                    raise HTTPException(status_code=400, detail=f"所属供应商不存在: {item.provider_id}")
                checked_providers.add(item.provider_id)
            model_id = item.id or f"{item.provider_id}/{item.model_name}"
            saved = await rt.repo.upsert_model(
                ModelRecord(
                    id=model_id,
                    provider_id=item.provider_id,
                    model_name=item.model_name,
                    context_window=item.context_window,
                    max_output_tokens=item.max_output_tokens,
                    supports_vision=item.supports_vision,
                    supports_reasoning=item.supports_reasoning,
                    default_thinking_level=item.default_thinking_level,
                    cache_retention=item.cache_retention,
                    json_output_mode=item.json_output_mode,
                    input_price_per_m=item.input_price_per_m,
                    output_price_per_m=item.output_price_per_m,
                )
            )
            saved_models.append(saved.model_dump())
        await rt.llm_registry.reload_from_db(rt.db)
        return {"count": len(saved_models), "models": saved_models}

    @router.post("/models/{model_id:path}/probe-json")
    async def probe_registered_model_json(
        model_id: str,
        request: Request,
        apply: bool = Query(default=True),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        existing = await rt.repo.get_model(model_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f"模型不存在: {model_id}")
        await rt.llm_registry.reload_from_db(rt.db)
        try:
            result = await rt.llm_registry.probe_json_output_support(
                existing.provider_id,
                existing.model_name,
            )
        except ApiKeyResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except SlotResolutionError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except LLMRegistryError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

        updated_model = existing
        if apply and result.get("ok") and result.get("recommended_mode"):
            updated_model = await rt.repo.upsert_model(
                existing.model_copy(update={"json_output_mode": result["recommended_mode"]})
            )
            await rt.llm_registry.reload_from_db(rt.db)
        return {
            **result,
            "applied": bool(apply and result.get("ok") and result.get("recommended_mode")),
            "model": updated_model.model_dump(),
        }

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
                json_output_mode=body.json_output_mode,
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
        try:
            return await rt.dreamer.run_dream(card_id, manual=True)
        except SlotResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            recovery_job = await rt.scheduler.enqueue_recovery_job(
                card_id,
                "dream",
                error_message=str(exc),
                error_type=exc.__class__.__name__,
                extra_payload={"manual": True},
            )
            raise HTTPException(
                status_code=502,
                detail=f"做梦执行失败（{exc}），已自动创建补偿重试任务 {recovery_job.id}，将在后台自动重试以确保不漏执行",
            ) from exc

    @router.post("/cards/{card_id}/compact")
    async def trigger_compact(
        card_id: str,
        request: Request,
        force: bool = Query(default=True),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            compaction = await rt.compactor.compact_card(card_id, force=force)
        except SlotResolutionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            recovery_job = await rt.scheduler.enqueue_recovery_job(
                card_id,
                "compact",
                error_message=str(exc),
                error_type=exc.__class__.__name__,
                extra_payload={"force": force},
            )
            raise HTTPException(
                status_code=502,
                detail=f"上下文压缩执行失败（{exc}），已自动创建补偿重试任务 {recovery_job.id}，将在后台自动重试以确保不断档",
            ) from exc
        if compaction is None:
            return {"compacted": False, "compaction": None}
        return {"compacted": True, "compaction": compaction.model_dump()}

    @router.post("/cards/{card_id}/heartbeat/trigger")
    async def trigger_heartbeat(card_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        if await rt.repo.get_card(card_id) is None:
            raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
        try:
            return await rt.scheduler.trigger_heartbeat_now(card_id)
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/jobs")
    async def list_jobs(
        request: Request,
        card_id: str | None = Query(default=None),
        job_type: JobType | None = Query(default=None),
        job_status: JobStatus | None = Query(default=None, alias="status"),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        jobs = await rt.repo.list_jobs(
            card_id=card_id,
            job_type=job_type,
            status=job_status,
        )
        return [j.model_dump() for j in jobs]

    @router.post("/jobs/retry-failed")
    async def retry_failed_jobs(
        request: Request,
        card_id: str | None = Query(default=None),
        job_type: JobType | None = Query(default=None),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        retried = await rt.scheduler.retry_failed_jobs(card_id=card_id, job_type=job_type)
        return {
            "count": len(retried),
            "jobs": [j.model_dump() for j in retried],
        }

    @router.post("/jobs/{job_id}/retry")
    async def retry_single_job(
        job_id: str,
        request: Request,
        run_now: bool = Query(default=False),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            updated = await rt.scheduler.retry_job(job_id, run_now=run_now)
            return updated.model_dump()
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except Exception as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/settings/runtime")
    async def get_runtime_settings(request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        saved_cron = await rt.repo.get_app_setting("default_dream_cron")
        default_dream_cron = (
            str(saved_cron).strip()
            if isinstance(saved_cron, str) and saved_cron.strip()
            else rt.settings.default_dream_cron
        )
        saved_ratio = await rt.repo.get_app_setting("default_compact_ratio")
        default_compact_ratio = (
            float(saved_ratio)
            if isinstance(saved_ratio, (int, float)) and 0.0 < float(saved_ratio) <= 1.0
            else 0.90
        )
        return {
            "default_dream_cron": default_dream_cron,
            "default_compact_ratio": default_compact_ratio,
        }

    @router.patch("/settings/runtime")
    async def patch_runtime_settings(
        body: RuntimeSettingsPatchRequest,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        updates = body.model_dump(exclude_unset=True)

        if "default_dream_cron" in updates:
            raw_cron = updates["default_dream_cron"]
            if not isinstance(raw_cron, str) or not raw_cron.strip():
                raise HTTPException(status_code=400, detail="default_dream_cron 不能为空")
            cleaned_cron = raw_cron.strip()
            if not croniter.is_valid(cleaned_cron):
                raise HTTPException(status_code=400, detail=f"非法的 Cron 表达式: {raw_cron!r}")
            await rt.repo.set_app_setting("default_dream_cron", cleaned_cron)
            rt.settings.default_dream_cron = cleaned_cron

            # 同步刷新所有未单卡覆写 cron_expr 的角色卡做梦调度任务
            cards = await rt.repo.list_cards()
            for card in cards:
                if not (card.dream_config.cron_expr or "").strip():
                    await rt.scheduler.ensure_dream_job(card.id)

        if "default_compact_ratio" in updates:
            raw_ratio = updates["default_compact_ratio"]
            if raw_ratio is None:
                raise HTTPException(status_code=400, detail="default_compact_ratio 不能为空")
            await rt.repo.set_app_setting("default_compact_ratio", float(raw_ratio))

        return await get_runtime_settings(request)

    def _scan_skills_payload(
        rt: Any,
        card_id: str | None,
        agent: Literal["main", "back"],
    ) -> list[dict[str, Any]]:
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

    @router.get("/skills")
    async def list_skills(
        request: Request,
        card_id: str | None = Query(default=None),
        agent: Literal["main", "back"] = Query(default="main"),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        return _scan_skills_payload(rt, card_id, agent)

    @router.post("/skills/refresh")
    async def refresh_skills(
        request: Request,
        card_id: str | None = Query(default=None),
        agent: Literal["main", "back"] = Query(default="main"),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        rt.settings.ensure_workspace_layout()

        if card_id:
            card = await rt.repo.get_card(card_id)
            if card is None:
                raise HTTPException(status_code=404, detail=f"角色卡不存在: {card_id}")
            target_cards = [card]
        else:
            target_cards = await rt.repo.list_cards()

        synced_cards = 0
        for card in target_cards:
            card_dir = rt.settings.cards_dir / card.id
            if not card_dir.is_dir():
                continue
            await asyncio.to_thread(
                sync_shared_symlinks,
                rt.settings.global_skills_dir,
                card_dir / "BackAgentWorkSpace" / "Skills",
            )
            await asyncio.to_thread(
                sync_shared_symlinks,
                rt.settings.global_skills_dir,
                card_dir / "MainAgentWorkSpace" / "Skills",
            )
            await rt.repo.mark_prefix_dirty(card.id)
            synced_cards += 1

        skills = _scan_skills_payload(rt, card_id, agent)
        return {
            "synced_cards": synced_cards,
            "count": len(skills),
            "skills": skills,
        }

    @router.post("/skills/import", status_code=201)
    async def import_skills_folder(
        request: Request,
        target_scope: Literal["global", "card"] = Form(default="global"),
        card_id: str | None = Form(default=None),
        agent: Literal["main", "back", "both"] = Form(default="main"),
        overwrite: bool = Form(default=False),
        relative_paths: str | None = Form(default=None),
        files: list[UploadFile] = File(...),
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        rt.settings.ensure_workspace_layout()

        if not files:
            raise HTTPException(status_code=400, detail="请至少选择一个 Skill 文件夹内的文件")
        if len(files) > 500:
            raise HTTPException(status_code=400, detail="单次最多导入 500 个文件，请精简文件夹后重试")

        parsed_paths: list[str] | None = None
        if relative_paths:
            try:
                raw_list = json.loads(relative_paths)
                if not isinstance(raw_list, list) or not all(isinstance(p, str) for p in raw_list):
                    raise ValueError("relative_paths 必须为字符串数组")
                if len(raw_list) != len(files):
                    raise ValueError("relative_paths 数量与上传文件数量不一致")
                parsed_paths = raw_list
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=f"relative_paths 参数无效: {exc}") from exc

        # 确定目标落盘根目录列表
        target_roots: list[Any] = []
        cleaned_card_id = (card_id or "").strip() or None
        if target_scope == "global":
            target_roots = [rt.settings.global_skills_dir]
        else:
            if not cleaned_card_id:
                raise HTTPException(status_code=400, detail="导入至角色卡时必须指定 card_id")
            if await rt.repo.get_card(cleaned_card_id) is None:
                raise HTTPException(status_code=404, detail=f"角色卡不存在: {cleaned_card_id}")
            card_dir = rt.settings.cards_dir / cleaned_card_id
            if agent in ("main", "both"):
                target_roots.append(card_dir / "MainAgentWorkSpace" / "Skills")
            if agent in ("back", "both"):
                target_roots.append(card_dir / "BackAgentWorkSpace" / "Skills")

        # 读取全部上传文件内容（限制单文件 20MB / 总大小 50MB）
        max_single_bytes = 20 * 1024 * 1024
        max_total_bytes = 50 * 1024 * 1024
        total_bytes = 0
        uploaded_pairs: list[tuple[str, bytes]] = []
        for idx, upload in enumerate(files):
            rel = parsed_paths[idx] if parsed_paths is not None else (upload.filename or "")
            raw = await upload.read()
            if len(raw) > max_single_bytes:
                raise HTTPException(status_code=400, detail=f"文件超过单文件 20MB 上限: {rel}")
            total_bytes += len(raw)
            if total_bytes > max_total_bytes:
                raise HTTPException(status_code=400, detail="单次导入文件夹总大小超过 50MB 上限")
            uploaded_pairs.append((rel, raw))

        try:
            if target_scope == "card" and cleaned_card_id:
                async with rt.orchestrator.get_card_lock(cleaned_card_id):
                    imported = await asyncio.to_thread(
                        import_skill_files,
                        target_skills_roots=target_roots,
                        uploaded_files=uploaded_pairs,
                        overwrite=overwrite,
                    )
                    tracker = rt.orchestrator.get_git_tracker(cleaned_card_id)
                    names_joined = ", ".join(item["dir_name"] for item in imported)
                    await tracker.commit_snapshot(f"chore(skills): 导入角色专属技能 {names_joined}")
                    await rt.repo.mark_prefix_dirty(cleaned_card_id)
                synced_cards = 1
                list_agent: Literal["main", "back"] = "back" if agent == "back" else "main"
                skills = _scan_skills_payload(rt, cleaned_card_id, list_agent)
            else:
                imported = await asyncio.to_thread(
                    import_skill_files,
                    target_skills_roots=target_roots,
                    uploaded_files=uploaded_pairs,
                    overwrite=overwrite,
                )
                # 自动同步共享软链接至所有角色卡
                cards = await rt.repo.list_cards()
                synced_cards = 0
                for card in cards:
                    cdir = rt.settings.cards_dir / card.id
                    if not cdir.is_dir():
                        continue
                    await asyncio.to_thread(
                        sync_shared_symlinks,
                        rt.settings.global_skills_dir,
                        cdir / "BackAgentWorkSpace" / "Skills",
                    )
                    await asyncio.to_thread(
                        sync_shared_symlinks,
                        rt.settings.global_skills_dir,
                        cdir / "MainAgentWorkSpace" / "Skills",
                    )
                    await rt.repo.mark_prefix_dirty(card.id)
                    synced_cards += 1
                skills = _scan_skills_payload(rt, None, "main")
        except FileExistsError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except SkillPathViolationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        return {
            "target_scope": target_scope,
            "card_id": cleaned_card_id if target_scope == "card" else None,
            "agent": agent if target_scope == "card" else None,
            "imported_count": len(imported),
            "total_files": sum(int(item["file_count"]) for item in imported),
            "synced_cards": synced_cards,
            "imported_skills": imported,
            "skills": skills,
        }

    @router.get("/mcp/servers")
    async def list_mcp_servers(request: Request) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        return rt.mcp_hub.list_servers()

    @router.put("/mcp/servers/{server_id}")
    async def upsert_mcp_server(
        server_id: str,
        body: MCPServerConfig,
        request: Request,
    ) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            server = await rt.mcp_hub.upsert_server(server_id, body)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {
            "server": server,
            "servers": rt.mcp_hub.list_servers(),
        }

    @router.delete("/mcp/servers/{server_id}")
    async def delete_mcp_server(server_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            deleted = await rt.mcp_hub.delete_server(server_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if not deleted:
            raise HTTPException(status_code=404, detail=f"MCP Server 不存在: {server_id}")
        return {
            "deleted": True,
            "id": server_id,
            "servers": rt.mcp_hub.list_servers(),
        }

    @router.post("/mcp/servers/{server_id}/reconnect")
    async def reconnect_mcp_server(server_id: str, request: Request) -> dict[str, Any]:
        rt = _get_runtime(request)
        try:
            server = await rt.mcp_hub.reconnect_server(server_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return {
            "server": server,
            "servers": rt.mcp_hub.list_servers(),
        }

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

    @router.get("/media")
    async def list_media_assets(
        request: Request,
        card_id: str | None = Query(default=None),
        media_status: str | None = Query(default=None, alias="status"),
        limit: int = Query(default=100, ge=1, le=500),
    ) -> list[dict[str, Any]]:
        rt = _get_runtime(request)
        assets = await rt.repo.list_media_assets(
            card_id=card_id,
            status=media_status,
            limit=limit,
        )
        return [
            {
                **a.model_dump(),
                "url": f"/api/v1/media/{a.id}",
            }
            for a in assets
        ]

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
