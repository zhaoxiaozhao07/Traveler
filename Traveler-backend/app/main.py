"""FastAPI 守护进程入口与全组件生命周期装配（DB / LLMRegistry / MCPHub / Orchestrator / Scheduler）。"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass

from fastapi import FastAPI

from app.config import Settings
from app.db.database import Database
from app.db.repositories import Repository
from app.engine.orchestrator import TurnOrchestrator
from app.llm.registry import LLMRegistry
from app.sandbox.mcp_hub import MCPHub
from app.sandbox.script_runner import ScriptRunner
from app.transport.relay_adapter import RelayAdapter, RelayConfig
from app.transport.rest_api import build_api_router, register_ws_route
from app.transport.ws_manager import WSManager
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
    relay_adapter: RelayAdapter
    script_runner: ScriptRunner
    media_worker: MediaWorker
    orchestrator: TurnOrchestrator
    memory_extractor: MemoryExtractor
    compactor: ContextCompactor
    dreamer: MemoryDreamer
    scheduler: IdleScheduler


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

        # 1. 初始化 SQLite WAL 与仓储层
        db = Database(cfg.db_path)
        await db.connect()
        repo = Repository(db)

        # 2. 初始化多供应商 LLM 注册表并从数据库热加载
        registry = llm_registry or LLMRegistry(fernet=cfg.get_fernet())
        await registry.reload_from_db(db)

        # 3. 初始化传输层、安全执行器、MCPHub 与异步生图 Worker
        ws_manager = WSManager()
        relay_adapter = RelayAdapter(RelayConfig(enabled=False))
        mcp_hub = MCPHub(cfg.mcp_config_path)
        await mcp_hub.start()

        script_runner = ScriptRunner(
            default_timeout_seconds=cfg.script_timeout_seconds,
            max_output_bytes=cfg.script_max_output_bytes,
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

        orchestrator.on_turn_completed = _on_turn_completed

        # 启动时自动扫描工作区角色卡并初始化 Git/共享技能/FTS5
        await orchestrator.rescan_cards()
        if cfg.enable_scheduler:
            await scheduler.start()

        await relay_adapter.start(ws_manager.register)

        app.state.runtime = AppRuntime(
            settings=cfg,
            db=db,
            repo=repo,
            llm_registry=registry,
            mcp_hub=mcp_hub,
            ws_manager=ws_manager,
            relay_adapter=relay_adapter,
            script_runner=script_runner,
            media_worker=media_worker,
            orchestrator=orchestrator,
            memory_extractor=memory_extractor,
            compactor=compactor,
            dreamer=dreamer,
            scheduler=scheduler,
        )

        try:
            yield
        finally:
            # 严格按逆序优雅停机：先停止后台派发与外设，再关闭在线通道，最后安全关闭 SQLite WAL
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
    return app


app = create_app()
