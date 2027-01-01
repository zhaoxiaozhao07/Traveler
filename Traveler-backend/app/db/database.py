"""SQLite (aiosqlite) 连接管理、WAL/FTS5 初始化与事务封装。"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

import aiosqlite

# 严格对齐工程规格书第 4 节的全部 10 张表与索引 DDL
SCHEMA_SQL = """
-- 1. 供应商配置表
CREATE TABLE IF NOT EXISTS providers (
    id              TEXT PRIMARY KEY,
    display_name    TEXT NOT NULL,
    api_type        TEXT NOT NULL,
    base_url        TEXT NOT NULL,
    api_key_enc     TEXT NOT NULL,
    extra_headers   TEXT DEFAULT '{}',
    compat_json     TEXT DEFAULT '{}',
    enabled         INTEGER DEFAULT 1,
    updated_at      INTEGER NOT NULL
);

-- 2. 模型注册表
CREATE TABLE IF NOT EXISTS models (
    id                      TEXT PRIMARY KEY,
    provider_id             TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    model_name              TEXT NOT NULL,
    context_window          INTEGER NOT NULL,
    max_output_tokens       INTEGER DEFAULT 8192,
    supports_vision         INTEGER DEFAULT 0,
    supports_reasoning      INTEGER DEFAULT 0,
    default_thinking_level  TEXT DEFAULT 'high',
    cache_retention         TEXT DEFAULT 'auto',
    json_output_mode        TEXT NOT NULL DEFAULT 'auto',
    input_price_per_m       REAL DEFAULT 0.0,
    output_price_per_m      REAL DEFAULT 0.0
);

-- 3. 模型槽位配置表
CREATE TABLE IF NOT EXISTS model_slots (
    scope_id        TEXT NOT NULL,
    slot_name       TEXT NOT NULL,
    model_id        TEXT NOT NULL REFERENCES models(id),
    temperature     REAL DEFAULT 0.8,
    thinking_level  TEXT,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (scope_id, slot_name)
);

-- 4. 角色卡主表与运行态配置
CREATE TABLE IF NOT EXISTS cards (
    id                          TEXT PRIMARY KEY,
    name                        TEXT NOT NULL,
    role_contract_json          TEXT NOT NULL,
    avatar_media_id             TEXT,
    trigger_config_json         TEXT NOT NULL,
    heartbeat_config_json       TEXT NOT NULL,
    dream_config_json           TEXT NOT NULL DEFAULT '{"enabled":true,"cron_expr":null}',
    state_config_json           TEXT NOT NULL DEFAULT '{"enabled": true}',
    player_assist_config_json   TEXT NOT NULL DEFAULT '{"enabled": false, "recent_turns_window": 6}',
    image_gen_config_json       TEXT NOT NULL DEFAULT '{"mode": "auto", "style_prompt": "", "preferred_tool": null, "cooldown_turns": null, "enforce_fallback": true}',
    compact_ratio               REAL DEFAULT NULL,
    compact_max_tokens          INTEGER,
    retain_director_notes       INTEGER DEFAULT 1,
    use_pinned_system_prompts   INTEGER NOT NULL DEFAULT 1,
    style_preset_mode           TEXT NOT NULL DEFAULT 'inherit',
    style_preset_id             TEXT,
    style_preset_overrides_json TEXT NOT NULL DEFAULT '{}',
    frozen_preset_fingerprint   TEXT NOT NULL DEFAULT '',
    turns_since_back            INTEGER DEFAULT 0,
    next_back_threshold         INTEGER DEFAULT 3,
    unread_proactive_count      INTEGER DEFAULT 0,
    ui_unread_proactive_count   INTEGER NOT NULL DEFAULT 0,
    last_user_activity_at       INTEGER DEFAULT 0,
    last_dream_at               INTEGER NOT NULL DEFAULT 0,
    frozen_system_prompt        TEXT,
    frozen_prompt_version       INTEGER DEFAULT 0,
    prefix_dirty                INTEGER DEFAULT 1,
    created_at                  INTEGER NOT NULL,
    updated_at                  INTEGER NOT NULL
);

-- 5. 单主线对话轮次表
CREATE TABLE IF NOT EXISTS turns (
    id                  TEXT PRIMARY KEY,
    card_id             TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    turn_index          INTEGER NOT NULL,
    origin              TEXT NOT NULL,
    user_content        TEXT NOT NULL,
    director_tier       TEXT,
    director_note       TEXT,
    assistant_content   TEXT,
    tool_trace_json     TEXT DEFAULT '[]',
    pre_turn_commit     TEXT NOT NULL,
    post_back_commit    TEXT NOT NULL,
    post_turn_commit    TEXT NOT NULL,
    status              TEXT NOT NULL,
    is_compacted        INTEGER DEFAULT 0,
    model_used_main     TEXT,
    api_type_used_main  TEXT,
    model_used_back     TEXT,
    usage_json          TEXT DEFAULT '{}',
    state_patches_json  TEXT NOT NULL DEFAULT '[]',
    role_snapshot_json  TEXT,
    variants_json       TEXT NOT NULL DEFAULT '[]',
    active_variant_index INTEGER NOT NULL DEFAULT 0,
    created_at          INTEGER NOT NULL,
    UNIQUE(card_id, turn_index)
);
CREATE INDEX IF NOT EXISTS idx_turns_card_active ON turns(card_id, is_compacted, turn_index);

-- 事实是按轮次提交的源数据；Markdown 只是供阅读与召回的投影。
-- 不通过 /turns 暴露证据或导演侧事实，删除轮次时级联清理。
CREATE TABLE IF NOT EXISTS turn_memory_facts (
    turn_id             TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    source_commit       TEXT NOT NULL,
    written_after       INTEGER NOT NULL,
    visibility          TEXT NOT NULL,
    fact                TEXT NOT NULL,
    record_json         TEXT NOT NULL,
    PRIMARY KEY (turn_id, visibility, fact)
);

-- 6. 上下文压缩摘要表
CREATE TABLE IF NOT EXISTS compactions (
    id                  TEXT PRIMARY KEY,
    card_id             TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    from_turn_index     INTEGER NOT NULL,
    to_turn_index       INTEGER NOT NULL,
    summary_text        TEXT NOT NULL,
    token_estimate      INTEGER NOT NULL,
    importance          INTEGER NOT NULL DEFAULT 50,
    variants_json       TEXT NOT NULL DEFAULT '{}',
    created_at          INTEGER NOT NULL
);

-- 7. 持久化调度任务表
CREATE TABLE IF NOT EXISTS scheduled_jobs (
    id                  TEXT PRIMARY KEY,
    card_id             TEXT REFERENCES cards(id) ON DELETE CASCADE,
    job_type            TEXT NOT NULL,
    run_at              INTEGER NOT NULL,
    cron_expr           TEXT,
    status              TEXT NOT NULL,
    payload_json        TEXT DEFAULT '{}',
    last_error          TEXT,
    updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_due ON scheduled_jobs(status, run_at);

-- 8. 多媒体资产表
CREATE TABLE IF NOT EXISTS media_assets (
    id                  TEXT PRIMARY KEY,
    card_id             TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    turn_id             TEXT REFERENCES turns(id) ON DELETE SET NULL,
    mime_type           TEXT NOT NULL,
    rel_path            TEXT NOT NULL,
    prompt_used         TEXT,
    status              TEXT NOT NULL,
    created_at          INTEGER NOT NULL
);

-- 9. 世界书与记忆全文索引 (FTS5 trigram 支持中文模糊匹配)
CREATE VIRTUAL TABLE IF NOT EXISTS fts_docs USING fts5(
    card_id UNINDEXED,
    scope UNINDEXED,
    rel_path UNINDEXED,
    title,
    keywords,
    content,
    tokenize = 'trigram'
);

-- 10. 离线增量同步事件日志
CREATE TABLE IF NOT EXISTS sync_events (
    seq_id              INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id             TEXT,
    event_type          TEXT NOT NULL,
    payload_json        TEXT NOT NULL,
    created_at          INTEGER NOT NULL
);

-- 11. 全局运行时策略配置表
CREATE TABLE IF NOT EXISTS app_settings (
    key                 TEXT PRIMARY KEY,
    value_json          TEXT NOT NULL,
    updated_at          INTEGER NOT NULL
);

-- 12. 角色卡构建师会话表 (业务逻辑约束：全局同一时间仅保留 1 条活跃会话记录)
CREATE TABLE IF NOT EXISTS architect_sessions (
    id                          TEXT PRIMARY KEY,
    revision                    INTEGER NOT NULL DEFAULT 1,
    mode                        TEXT NOT NULL,
    target_card_id              TEXT,
    base_commit_sha             TEXT,
    stage                       INTEGER DEFAULT 1,
    status                      TEXT NOT NULL,
    model_id                    TEXT,
    player_name                 TEXT,
    gallery_item_id             TEXT,
    raw_source_json             TEXT,
    avatar_temp_path            TEXT,
    greetings_json              TEXT DEFAULT '[]',
    selected_greeting           TEXT,
    messages_json               TEXT DEFAULT '[]',
    blueprint_json              TEXT DEFAULT '{}',
    pending_manual_edits_json   TEXT NOT NULL DEFAULT '[]',
    has_dirty_changes           INTEGER DEFAULT 0,
    updated_at                  INTEGER NOT NULL
);

-- 13. 角色卡构建师虚拟草稿文件表 (未最终确认落盘前不污染磁盘 CharacterCards 目录)
CREATE TABLE IF NOT EXISTS architect_draft_files (
    session_id          TEXT NOT NULL REFERENCES architect_sessions(id) ON DELETE CASCADE,
    rel_path            TEXT NOT NULL,
    base_content        TEXT,
    draft_content       TEXT NOT NULL,
    source_type         TEXT NOT NULL,
    review_status       TEXT NOT NULL,
    is_locked           INTEGER DEFAULT 0,
    is_deleted          INTEGER DEFAULT 0,
    summary             TEXT,
    updated_at          INTEGER NOT NULL,
    PRIMARY KEY (session_id, rel_path)
);

-- 14. 酒馆原始角色卡画廊归档表（保存上传的原卡文件与解析元信息，支持查看与下载）
CREATE TABLE IF NOT EXISTS st_card_gallery (
    id                  TEXT PRIMARY KEY,
    card_id             TEXT REFERENCES cards(id) ON DELETE SET NULL,
    card_name           TEXT NOT NULL,
    creator             TEXT NOT NULL DEFAULT '',
    character_version   TEXT NOT NULL DEFAULT '',
    card_spec           TEXT NOT NULL DEFAULT '',
    source_format       TEXT NOT NULL,
    original_filename   TEXT NOT NULL,
    stored_rel_path     TEXT NOT NULL,
    mime_type           TEXT NOT NULL,
    file_size           INTEGER NOT NULL,
    sha256              TEXT NOT NULL,
    tags_json           TEXT NOT NULL DEFAULT '[]',
    scenario            TEXT NOT NULL DEFAULT '',
    creator_notes       TEXT NOT NULL DEFAULT '',
    greetings_count     INTEGER NOT NULL DEFAULT 0,
    worldbook_count     INTEGER NOT NULL DEFAULT 0,
    has_cover_image     INTEGER NOT NULL DEFAULT 0,
    metadata_json       TEXT NOT NULL DEFAULT '{}',
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_st_card_gallery_created ON st_card_gallery(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_st_card_gallery_sha256 ON st_card_gallery(sha256);

-- 15. 酒馆文风预设库表（全局预设定义与模块化分组开关，仅作用于 MainAgent）
CREATE TABLE IF NOT EXISTS style_presets (
    id                  TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    description         TEXT NOT NULL DEFAULT '',
    source_format       TEXT NOT NULL DEFAULT 'sillytavern_oai',
    prompts_json        TEXT NOT NULL DEFAULT '[]',
    ui_groups_json      TEXT NOT NULL DEFAULT '[]',
    lite_ids_json       TEXT NOT NULL DEFAULT '[]',
    sampling_json       TEXT NOT NULL DEFAULT '{}',
    regex_rules_json    TEXT NOT NULL DEFAULT '[]',
    policy_json         TEXT NOT NULL DEFAULT '{}',
    import_report_json  TEXT NOT NULL DEFAULT '{}',
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_style_presets_updated ON style_presets(updated_at DESC);
"""


class Database:
    """异步 SQLite 数据库连接与生命周期管理器。"""

    def __init__(self, db_path: Path | str) -> None:
        self.db_path = Path(db_path)
        self._conn: aiosqlite.Connection | None = None
        self._write_lock = asyncio.Lock()

    @property
    def conn(self) -> aiosqlite.Connection:
        """获取当前活跃连接；未初始化时抛出异常。"""
        if self._conn is None:
            raise RuntimeError("数据库尚未初始化，请先调用 await db.connect()")
        return self._conn

    async def connect(self) -> None:
        """打开 SQLite 连接、启用 WAL/外键/忙等待并初始化全部表结构。"""
        if self._conn is not None:
            return
        if str(self.db_path) != ":memory:":
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = await aiosqlite.connect(str(self.db_path), isolation_level=None)
        conn.row_factory = aiosqlite.Row
        await conn.execute("PRAGMA journal_mode=WAL;")
        await conn.execute("PRAGMA foreign_keys=ON;")
        await conn.execute("PRAGMA busy_timeout=5000;")
        await conn.executescript(SCHEMA_SQL)
        await self._run_migrations(conn)
        self._conn = conn

    async def _run_migrations(self, conn: aiosqlite.Connection) -> None:
        """执行增量表结构幂等迁移，确保已有旧数据库平滑升级。"""
        async with conn.execute("PRAGMA table_info(cards)") as cursor:
            rows = await cursor.fetchall()
        existing_cols = {str(row["name"]) for row in rows}
        if "dream_config_json" not in existing_cols:
            await conn.execute(
                """
                ALTER TABLE cards
                ADD COLUMN dream_config_json TEXT NOT NULL
                DEFAULT '{"enabled":true,"cron_expr":null}'
                """
            )
        if "ui_unread_proactive_count" not in existing_cols:
            await conn.execute(
                """
                ALTER TABLE cards
                ADD COLUMN ui_unread_proactive_count INTEGER NOT NULL DEFAULT 0
                """
            )
            await conn.execute(
                "UPDATE cards SET ui_unread_proactive_count = COALESCE(unread_proactive_count, 0)"
            )
        if "last_dream_at" not in existing_cols:
            await conn.execute(
                """
                ALTER TABLE cards
                ADD COLUMN last_dream_at INTEGER NOT NULL DEFAULT 0
                """
            )
        if "state_config_json" not in existing_cols:
            await conn.execute(
                """
                ALTER TABLE cards
                ADD COLUMN state_config_json TEXT NOT NULL
                DEFAULT '{"enabled": true}'
                """
            )
        if "player_assist_config_json" not in existing_cols:
            await conn.execute(
                """
                ALTER TABLE cards
                ADD COLUMN player_assist_config_json TEXT NOT NULL
                DEFAULT '{"enabled": false, "recent_turns_window": 6}'
                """
            )
        if "image_gen_config_json" not in existing_cols:
            await conn.execute(
                """
                ALTER TABLE cards
                ADD COLUMN image_gen_config_json TEXT NOT NULL
                DEFAULT '{"mode": "auto", "style_prompt": "", "preferred_tool": null, "cooldown_turns": null, "enforce_fallback": true}'
                """
            )
        if "use_pinned_system_prompts" not in existing_cols:
            await conn.execute(
                """
                ALTER TABLE cards
                ADD COLUMN use_pinned_system_prompts INTEGER NOT NULL DEFAULT 1
                """
            )
        if "style_preset_mode" not in existing_cols:
            await conn.execute(
                """
                ALTER TABLE cards
                ADD COLUMN style_preset_mode TEXT NOT NULL DEFAULT 'inherit'
                """
            )
        if "style_preset_id" not in existing_cols:
            await conn.execute("ALTER TABLE cards ADD COLUMN style_preset_id TEXT")
        if "style_preset_overrides_json" not in existing_cols:
            await conn.execute(
                """
                ALTER TABLE cards
                ADD COLUMN style_preset_overrides_json TEXT NOT NULL DEFAULT '{}'
                """
            )
        if "frozen_preset_fingerprint" not in existing_cols:
            await conn.execute(
                """
                ALTER TABLE cards
                ADD COLUMN frozen_preset_fingerprint TEXT NOT NULL DEFAULT ''
                """
            )
        if "role_contract_json" not in existing_cols:
            await conn.execute("ALTER TABLE cards ADD COLUMN role_contract_json TEXT")
            if "frozen_system_prompt" in existing_cols:
                await conn.execute("UPDATE cards SET frozen_system_prompt = NULL")
        if "narrative_mode" in existing_cols:
            # 旧单人卡字段已废弃；叙事模式只允许存在 role_contract_json 的 narrative 段。
            await conn.execute("ALTER TABLE cards DROP COLUMN narrative_mode")

        async with conn.execute("PRAGMA table_info(models)") as cursor:
            model_rows = await cursor.fetchall()
        model_cols = {str(row["name"]) for row in model_rows}
        if "json_output_mode" not in model_cols:
            await conn.execute(
                """
                ALTER TABLE models
                ADD COLUMN json_output_mode TEXT NOT NULL
                DEFAULT 'auto'
                """
            )

        async with conn.execute("PRAGMA table_info(turns)") as cursor:
            turn_rows = await cursor.fetchall()
        turn_cols = {str(row["name"]) for row in turn_rows}
        if "role_snapshot_json" not in turn_cols:
            await conn.execute("ALTER TABLE turns ADD COLUMN role_snapshot_json TEXT")
        if "api_type_used_main" not in turn_cols:
            await conn.execute("ALTER TABLE turns ADD COLUMN api_type_used_main TEXT")
        if "state_patches_json" not in turn_cols:
            await conn.execute(
                "ALTER TABLE turns ADD COLUMN state_patches_json TEXT NOT NULL DEFAULT '[]'"
            )
        if "variants_json" not in turn_cols:
            await conn.execute(
                "ALTER TABLE turns ADD COLUMN variants_json TEXT NOT NULL DEFAULT '[]'"
            )
        if "active_variant_index" not in turn_cols:
            await conn.execute(
                "ALTER TABLE turns ADD COLUMN active_variant_index INTEGER NOT NULL DEFAULT 0"
            )

        async with conn.execute("PRAGMA table_info(compactions)") as cursor:
            comp_rows = await cursor.fetchall()
        comp_cols = {str(row["name"]) for row in comp_rows}
        if "importance" not in comp_cols:
            await conn.execute(
                "ALTER TABLE compactions ADD COLUMN importance INTEGER NOT NULL DEFAULT 50"
            )
        if "variants_json" not in comp_cols:
            await conn.execute(
                "ALTER TABLE compactions ADD COLUMN variants_json TEXT NOT NULL DEFAULT '{}'"
            )

        async with conn.execute("PRAGMA table_info(architect_sessions)") as cursor:
            arch_rows = await cursor.fetchall()
        arch_cols = {str(row["name"]) for row in arch_rows}
        if arch_cols and "revision" not in arch_cols:
            await conn.execute("ALTER TABLE architect_sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 1")
        if arch_cols and "pending_manual_edits_json" not in arch_cols:
            await conn.execute(
                "ALTER TABLE architect_sessions ADD COLUMN pending_manual_edits_json TEXT NOT NULL DEFAULT '[]'"
            )
        if arch_cols and "player_name" not in arch_cols:
            await conn.execute("ALTER TABLE architect_sessions ADD COLUMN player_name TEXT")
        if arch_cols and "gallery_item_id" not in arch_cols:
            await conn.execute("ALTER TABLE architect_sessions ADD COLUMN gallery_item_id TEXT")

    async def close(self) -> None:
        """关闭数据库连接。"""
        if self._conn is not None:
            await self._conn.close()
            self._conn = None

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[aiosqlite.Connection]:
        """串行化的显式写事务上下文，确保 WAL 模式下多协程写操作原子且不冲突。"""
        async with self._write_lock:
            conn = self.conn
            await conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
                await conn.execute("COMMIT")
            except BaseException:
                await conn.execute("ROLLBACK")
                raise

    async def execute_write(self, sql: str, params: tuple | list = ()) -> aiosqlite.Cursor:
        """执行单条写语句并自动提交（受写锁保护）。"""
        async with self._write_lock:
            cursor = await self.conn.execute(sql, params)
            return cursor

    async def fetchone(self, sql: str, params: tuple | list = ()) -> aiosqlite.Row | None:
        """执行只读单行查询。"""
        async with self.conn.execute(sql, params) as cursor:
            return await cursor.fetchone()

    async def fetchall(self, sql: str, params: tuple | list = ()) -> list[aiosqlite.Row]:
        """执行只读多行查询。"""
        async with self.conn.execute(sql, params) as cursor:
            rows = await cursor.fetchall()
            return list(rows)
