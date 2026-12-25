"""FastAPI 守护进程入口与全组件生命周期装配（DB / LLMRegistry / MCPHub / Orchestrator / Scheduler）。"""

from __future__ import annotations

import logging
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from croniter import croniter
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse

from app.architect.service import ArchitectService
from app.config import Settings
from app.db.database import Database
from app.db.repositories import Repository
from app.engine.orchestrator import TurnOrchestrator
from app.llm.registry import LLMRegistry
from app.sandbox.mcp_hub import MCPHub
from app.sandbox.script_runner import ScriptRunner
from app.transport.asgi_tunnel import ASGITunnelExecutor
from app.transport.relay_adapter import RelayAdapter
from app.transport.relay_identity import RelayIdentityStore, load_effective_relay_config
from app.transport.rest_api import build_api_router, register_ws_route
from app.transport.ws_manager import ChannelSessionHandler, WSManager
from app.workers.compactor import ContextCompactor
from app.workers.dreamer import MemoryDreamer
from app.workers.media_worker import MediaWorker
from app.workers.memory_extractor import MemoryExtractor
from app.workers.scheduler import IdleScheduler

logger = logging.getLogger(__name__)


@dataclass
class AppRuntime:
    """集中持有守护进程全部运行时单例，便于依赖注入与测试替换。"""

    settings: Settings
    db: Database
    repo: Repository
    llm_registry: LLMRegistry
    mcp_hub: MCPHub
    ws_manager: WSManager
    channel_session_handler: ChannelSessionHandler
    relay_identity_store: RelayIdentityStore
    asgi_tunnel: ASGITunnelExecutor
    relay_adapter: RelayAdapter
    script_runner: ScriptRunner
    media_worker: MediaWorker
    orchestrator: TurnOrchestrator
    memory_extractor: MemoryExtractor
    compactor: ContextCompactor
    dreamer: MemoryDreamer
    scheduler: IdleScheduler
    architect_service: ArchitectService


def create_app(
    settings: Settings | None = None,
    *,
    llm_registry: LLMRegistry | None = None,
) -> FastAPI:
    """工厂方法创建完整装配的 FastAPI 应用（支持测试注入自定义 Settings 与 LLMRegistry）。"""
    cfg = settings or Settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        logging.basicConfig(
            level=getattr(logging, cfg.log_level.upper(), logging.INFO),
            format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        )
        cfg.ensure_workspace_layout()

        # 1. 初始化 SQLite WAL 与仓储层，并恢复上次异常退出的僵尸回合与待生图资产
        db = Database(cfg.db_path)
        await db.connect()
        repo = Repository(db)

        recovered_turns = await repo.recover_stale_running_turns()
        if recovered_turns:
            logger.info("启动恢复：已将 %d 条遗留的 running 对话轮次收敛为 aborted", recovered_turns)

        stale_pending_media = await repo.fail_stale_pending_media()
        if stale_pending_media:
            logger.info("启动恢复：已将 %d 条遗留的 pending 媒体资产标记为 failed", len(stale_pending_media))

        # 启动时从 app_settings 恢复持久化全局运行策略（如 default_dream_cron）
        saved_dream_cron = await repo.get_app_setting("default_dream_cron")
        if isinstance(saved_dream_cron, str) and saved_dream_cron.strip():
            candidate_cron = saved_dream_cron.strip()
            if croniter.is_valid(candidate_cron):
                cfg.default_dream_cron = candidate_cron
            else:
                logger.warning("忽略 app_settings 中非法的 default_dream_cron: %r", candidate_cron)

        # 2. 初始化多供应商 LLM 注册表并从数据库热加载（同步恢复持久化超时配置）
        saved_llm_timeout = await repo.get_app_setting("llm_timeout_seconds")
        if isinstance(saved_llm_timeout, (int, float)) and 30 <= float(saved_llm_timeout) <= 1800:
            cfg.llm_timeout_seconds = float(saved_llm_timeout)
        saved_state_timeout = await repo.get_app_setting("state_agent_timeout_seconds")
        if isinstance(saved_state_timeout, (int, float)) and 15 <= float(saved_state_timeout) <= 600:
            cfg.state_agent_timeout_seconds = float(saved_state_timeout)

        registry = llm_registry or LLMRegistry(
            fernet=cfg.get_fernet(),
            default_timeout_seconds=cfg.llm_timeout_seconds,
        )
        registry.set_default_timeout_seconds(cfg.llm_timeout_seconds)
        await registry.reload_from_db(db)

        # 3. 初始化传输层（Relay 静态身份 / WSManager / ASGI 隧道 / 统一会话分发器 / RelayAdapter）
        relay_identity_store = RelayIdentityStore(cfg)
        relay_identity_store.load_or_create()
        effective_relay_cfg = await load_effective_relay_config(cfg, repo, relay_identity_store)

        ws_manager = WSManager()
        asgi_tunnel = ASGITunnelExecutor(
            app,
            auth_token_provider=lambda: (cfg.auth_token or "").strip(),
        )
        channel_session_handler = ChannelSessionHandler(
            ws_manager,
            auth_token_provider=lambda: (cfg.auth_token or "").strip(),
            asgi_tunnel=asgi_tunnel,
            server_version=app.version,
        )
        relay_adapter = RelayAdapter(
            effective_relay_cfg,
            identity_store=relay_identity_store,
            ws_manager=ws_manager,
        )

        # 为启动恢复置为 failed 的遗留媒体补记同步事件，方便离线重连端更新占位状态
        for stale_asset in stale_pending_media:
            await ws_manager.emit_sync_event(
                repo,
                "media_ready",
                {
                    "media_id": stale_asset.id,
                    "turn_id": stale_asset.turn_id,
                    "status": "failed",
                    "error": "服务重启导致未完成生图任务已终止",
                },
                card_id=stale_asset.card_id,
            )

        mcp_hub = MCPHub(cfg.mcp_config_path)
        await mcp_hub.start()

        def _collect_runtime_secrets() -> list[str]:
            """动态汇总所有供应商已解密密钥及全局鉴权/加密密钥供脚本沙箱流式脱敏。"""
            secrets = list(registry.iter_decrypted_api_keys())
            live_relay_secret = getattr(relay_adapter.config, "auth_secret", "")
            for candidate in (cfg.auth_token, cfg.secret_key, cfg.relay_auth_secret, live_relay_secret):
                cleaned = (candidate or "").strip()
                if cleaned and cleaned not in secrets:
                    secrets.append(cleaned)
            return secrets

        script_runner = ScriptRunner(
            default_timeout_seconds=cfg.script_timeout_seconds,
            max_output_bytes=cfg.script_max_output_bytes,
            extra_secrets_provider=_collect_runtime_secrets,
        )
        media_worker = MediaWorker(
            settings=cfg,
            repo=repo,
            mcp_hub=mcp_hub,
            ws_manager=ws_manager,
        )

        # 4. 装配双 Agent 核心编排引擎
        orchestrator = TurnOrchestrator(
            settings=cfg,
            repo=repo,
            llm_registry=registry,
            mcp_hub=mcp_hub,
            media_worker=media_worker,
            ws_manager=ws_manager,
            script_runner=script_runner,
        )

        # 5. 装配 M3 影子 Worker 与持久化空闲调度器
        memory_extractor = MemoryExtractor(
            settings=cfg,
            repo=repo,
            llm_registry=registry,
            runtime=orchestrator,
        )
        compactor = ContextCompactor(
            settings=cfg,
            repo=repo,
            llm_registry=registry,
            runtime=orchestrator,
            ws_manager=ws_manager,
        )
        dreamer = MemoryDreamer(
            settings=cfg,
            repo=repo,
            llm_registry=registry,
            runtime=orchestrator,
            ws_manager=ws_manager,
        )
        scheduler = IdleScheduler(
            settings=cfg,
            repo=repo,
            runtime=orchestrator,
            memory_extractor=memory_extractor,
            compactor=compactor,
            dreamer=dreamer,
            media_worker=media_worker,
            ws_manager=ws_manager,
            heartbeat_decider=orchestrator.back_agent,
            proactive_runner=orchestrator,
        )

        # 注入对话完成回调：每轮结束后自动排队记忆提取、阈值压缩检测并重置心跳倒计时
        async def _on_turn_completed(card_id: str, turn_id: str) -> None:
            await scheduler.schedule_post_turn_jobs(card_id, turn_id)

        # 注入时空回退回调：Rewind 后按角色卡 heartbeat_config.enabled 重排或清理心跳任务
        async def _on_card_rewound(card_id: str) -> None:
            card = await repo.get_card(card_id)
            if card is not None:
                await scheduler.ensure_heartbeat_job(card, reset_existing=True)

        orchestrator.on_turn_completed = _on_turn_completed
        orchestrator.on_card_rewound = _on_card_rewound

        architect_service = ArchitectService(
            settings=cfg,
            repo=repo,
            llm_registry=registry,
            orchestrator=orchestrator,
            media_worker=media_worker,
            ws_manager=ws_manager,
            scheduler=scheduler,
        )

        # 启动时自动扫描工作区角色卡并初始化 Git/共享技能/FTS5
        await orchestrator.rescan_cards()
        if cfg.enable_scheduler:
            await scheduler.start()

        app.state.runtime = AppRuntime(
            settings=cfg,
            db=db,
            repo=repo,
            llm_registry=registry,
            mcp_hub=mcp_hub,
            ws_manager=ws_manager,
            channel_session_handler=channel_session_handler,
            relay_identity_store=relay_identity_store,
            asgi_tunnel=asgi_tunnel,
            relay_adapter=relay_adapter,
            script_runner=script_runner,
            media_worker=media_worker,
            orchestrator=orchestrator,
            memory_extractor=memory_extractor,
            compactor=compactor,
            dreamer=dreamer,
            scheduler=scheduler,
            architect_service=architect_service,
        )

        # 在 runtime 就绪后再启动后台 Relay 控制通道，避免首连隧道请求遇到 503 且绝不阻塞应用启动
        await relay_adapter.start(channel_session_handler.handle_channel)

        try:
            yield
        finally:
            # 严格按逆序优雅停机：先中断构建师在途流并排空在途前台对话，再停后台调度与外设，最后关闭在线通道与 SQLite WAL
            architect_service.abort_chat()
            drain_fn = getattr(orchestrator, "drain_active_turns", None)
            if callable(drain_fn):
                try:
                    await drain_fn()
                except Exception as exc:
                    logger.warning("停机排空在途对话轮次时发生异常: %s", exc)
            await relay_adapter.stop()
            await scheduler.stop()
            await media_worker.shutdown()
            await mcp_hub.stop()
            await ws_manager.close_all()
            await registry.aclose()
            await db.close()

    app = FastAPI(
        title="Traveler RP 多工作区多 Agent 后端守护进程",
        version="0.1.0",
        lifespan=lifespan,
    )

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    app.include_router(build_api_router())
    register_ws_route(app)
    _register_spa_static_routes(app, _resolve_web_dist_dir())
    return app


def _resolve_web_dist_dir() -> Path:
    """解析前端静态产物目录：优先 WEB_DIST_DIR / RP_WEB_DIST_DIR，默认同级 Traveler-web/dist。"""
    env_dir = (os.environ.get("WEB_DIST_DIR") or os.environ.get("RP_WEB_DIST_DIR") or "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    return (Path(__file__).resolve().parents[2] / "Traveler-web" / "dist").resolve()


def _register_spa_static_routes(app: FastAPI, web_dist_dir: Path) -> None:
    """挂载同机前端静态产物托管与 SPA 回退路由（严禁拦截 /api 与 /ws 命名空间，缺失 assets 返回 404）。"""

    @app.api_route("/{full_path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    async def serve_spa_or_static(full_path: str) -> FileResponse:
        normalized_req = full_path.lstrip("/")
        if (
            normalized_req == "api"
            or normalized_req.startswith("api/")
            or normalized_req == "ws"
            or normalized_req.startswith("ws/")
        ):
            raise HTTPException(status_code=404, detail="接口路由不存在")

        dist_root = web_dist_dir.resolve()
        index_file = dist_root / "index.html"
        if not dist_root.is_dir() or not index_file.is_file():
            raise HTTPException(
                status_code=404,
                detail="前端静态产物尚未构建，请先在 Traveler-web 目录构建静态资源",
            )

        if normalized_req:
            if "\\" in normalized_req or "\x00" in normalized_req:
                raise HTTPException(status_code=403, detail="非法的静态资源路径")
            if ".." in PurePosixPath(normalized_req).parts:
                raise HTTPException(status_code=403, detail="非法的静态资源路径")

            candidate = (dist_root / normalized_req).resolve()
            try:
                candidate.relative_to(dist_root)
            except ValueError as exc:
                raise HTTPException(status_code=403, detail="非法的静态资源路径") from exc

            if candidate.is_file():
                headers = (
                    {"Cache-Control": "public, max-age=31536000, immutable"}
                    if normalized_req.startswith("assets/")
                    else None
                )
                return FileResponse(path=candidate, headers=headers)

            if normalized_req == "assets" or normalized_req.startswith("assets/"):
                raise HTTPException(status_code=404, detail="静态资源不存在")

        return FileResponse(
            path=index_file,
            media_type="text/html; charset=utf-8",
            headers={"Cache-Control": "no-cache"},
        )


app = create_app()
