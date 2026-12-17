"""SQLite 数据访问层（Repository）：全表 CRUD、FTS5 增量索引、离线同步事件与事务操作。"""

from __future__ import annotations

import json
import re
from typing import Any

import aiosqlite

from app.db.database import Database
from app.db.models import (
    CardRecord,
    CompactionRecord,
    DreamConfig,
    FtsDocHit,
    FtsScope,
    HeartbeatConfig,
    JobStatus,
    JobType,
    MediaAssetRecord,
    ModelRecord,
    ModelSlotRecord,
    ProviderRecord,
    ScheduledJobRecord,
    SlotName,
    SyncEventRecord,
    TriggerConfig,
    TurnRecord,
    now_ts,
)

# 提取连续中英文/数字词段，避免标点符号触发 FTS5 语法错误
_QUERY_TOKEN_RE = re.compile(r"[\w\u4e00-\u9fff]+", re.UNICODE)
_CJK_SPAN_RE = re.compile(r"[\u4e00-\u9fff]+")


def _expand_trigram_terms(tokens: list[str], *, max_terms: int = 24) -> list[str]:
    """将连续词段扩展为 FTS5 trigram 检索词：英文词保持整体，超长中文整句切分为 3-gram 滑窗。"""
    terms: list[str] = []
    seen: set[str] = set()

    def _add(term: str) -> None:
        if len(term) >= 3 and term not in seen and len(terms) < max_terms:
            seen.add(term)
            terms.append(term)

    for tok in tokens:
        if len(tok) < 3:
            continue
        cjk_spans = _CJK_SPAN_RE.findall(tok)
        if not cjk_spans:
            _add(tok)
            continue
        # 包含中文的长句按 3-gram 滑窗拆解，确保自然语言整句也能命中世界书实体词
        for span in cjk_spans:
            if len(span) <= 3:
                _add(span)
            else:
                for i in range(len(span) - 2):
                    _add(span[i : i + 3])
        # 同时保留嵌入其中的英文/数字长词
        for ascii_part in re.findall(r"[A-Za-z0-9_]{3,}", tok):
            _add(ascii_part)

    return terms


def _json_dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def _json_loads(raw: str | None, default: Any) -> Any:
    if not raw:
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


class Repository:
    """面向业务层与传输层的统一异步数据访问对象。"""

    def __init__(self, db: Database) -> None:
        self.db = db

    # =========================================================================
    # 1. Providers
    # =========================================================================

    @staticmethod
    def _row_to_provider(row: aiosqlite.Row) -> ProviderRecord:
        return ProviderRecord(
            id=row["id"],
            display_name=row["display_name"],
            api_type=row["api_type"],
            base_url=row["base_url"],
            api_key_enc=row["api_key_enc"],
            extra_headers=_json_loads(row["extra_headers"], {}),
            compat_json=_json_loads(row["compat_json"], {}),
            enabled=bool(row["enabled"]),
            updated_at=row["updated_at"],
        )

    async def list_providers(self, *, enabled_only: bool = False) -> list[ProviderRecord]:
        """列出全部或已启用的供应商配置。"""
        if enabled_only:
            rows = await self.db.fetchall(
                "SELECT * FROM providers WHERE enabled = 1 ORDER BY id ASC"
            )
        else:
            rows = await self.db.fetchall("SELECT * FROM providers ORDER BY id ASC")
        return [self._row_to_provider(r) for r in rows]

    async def get_provider(self, provider_id: str) -> ProviderRecord | None:
        """按 ID 查询单个供应商。"""
        row = await self.db.fetchone("SELECT * FROM providers WHERE id = ?", (provider_id,))
        return self._row_to_provider(row) if row else None

    async def upsert_provider(self, provider: ProviderRecord) -> ProviderRecord:
        """新增或覆盖保存供应商配置。"""
        ts = now_ts()
        updated = provider.model_copy(update={"updated_at": ts})
        await self.db.execute_write(
            """
            INSERT INTO providers (
                id, display_name, api_type, base_url, api_key_enc,
                extra_headers, compat_json, enabled, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                display_name = excluded.display_name,
                api_type = excluded.api_type,
                base_url = excluded.base_url,
                api_key_enc = excluded.api_key_enc,
                extra_headers = excluded.extra_headers,
                compat_json = excluded.compat_json,
                enabled = excluded.enabled,
                updated_at = excluded.updated_at
            """,
            (
                updated.id,
                updated.display_name,
                updated.api_type,
                updated.base_url,
                updated.api_key_enc,
                _json_dumps(updated.extra_headers),
                _json_dumps(updated.compat_json),
                1 if updated.enabled else 0,
                updated.updated_at,
            ),
        )
        return updated

    async def delete_provider(self, provider_id: str) -> bool:
        """删除供应商（级联删除其关联模型）。"""
        cursor = await self.db.execute_write("DELETE FROM providers WHERE id = ?", (provider_id,))
        return cursor.rowcount > 0

    # =========================================================================
    # 2. Models
    # =========================================================================

    @staticmethod
    def _row_to_model(row: aiosqlite.Row) -> ModelRecord:
        keys = row.keys()
        raw_json_mode = row["json_output_mode"] if "json_output_mode" in keys and row["json_output_mode"] else "auto"
        return ModelRecord(
            id=row["id"],
            provider_id=row["provider_id"],
            model_name=row["model_name"],
            context_window=row["context_window"],
            max_output_tokens=row["max_output_tokens"],
            supports_vision=bool(row["supports_vision"]),
            supports_reasoning=bool(row["supports_reasoning"]),
            default_thinking_level=row["default_thinking_level"],
            cache_retention=row["cache_retention"],
            json_output_mode=raw_json_mode,
            input_price_per_m=row["input_price_per_m"],
            output_price_per_m=row["output_price_per_m"],
        )

    async def list_models(self, *, provider_id: str | None = None) -> list[ModelRecord]:
        """列出模型注册表，可按供应商过滤。"""
        if provider_id:
            rows = await self.db.fetchall(
                "SELECT * FROM models WHERE provider_id = ? ORDER BY id ASC",
                (provider_id,),
            )
        else:
            rows = await self.db.fetchall("SELECT * FROM models ORDER BY id ASC")
        return [self._row_to_model(r) for r in rows]

    async def get_model(self, model_id: str) -> ModelRecord | None:
        """按 ID（provider_id/model_name）查询模型。"""
        row = await self.db.fetchone("SELECT * FROM models WHERE id = ?", (model_id,))
        return self._row_to_model(row) if row else None

    async def upsert_model(self, model: ModelRecord) -> ModelRecord:
        """新增或覆盖更新模型注册信息。"""
        await self.db.execute_write(
            """
            INSERT INTO models (
                id, provider_id, model_name, context_window, max_output_tokens,
                supports_vision, supports_reasoning, default_thinking_level,
                cache_retention, json_output_mode, input_price_per_m, output_price_per_m
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                provider_id = excluded.provider_id,
                model_name = excluded.model_name,
                context_window = excluded.context_window,
                max_output_tokens = excluded.max_output_tokens,
                supports_vision = excluded.supports_vision,
                supports_reasoning = excluded.supports_reasoning,
                default_thinking_level = excluded.default_thinking_level,
                cache_retention = excluded.cache_retention,
                json_output_mode = excluded.json_output_mode,
                input_price_per_m = excluded.input_price_per_m,
                output_price_per_m = excluded.output_price_per_m
            """,
            (
                model.id,
                model.provider_id,
                model.model_name,
                model.context_window,
                model.max_output_tokens,
                1 if model.supports_vision else 0,
                1 if model.supports_reasoning else 0,
                model.default_thinking_level,
                model.cache_retention,
                model.json_output_mode,
                model.input_price_per_m,
                model.output_price_per_m,
            ),
        )
        return model

    async def delete_model(self, model_id: str) -> bool:
        """删除模型记录。"""
        cursor = await self.db.execute_write("DELETE FROM models WHERE id = ?", (model_id,))
        return cursor.rowcount > 0

    # =========================================================================
    # 3. Model Slots
    # =========================================================================

    @staticmethod
    def _row_to_slot(row: aiosqlite.Row) -> ModelSlotRecord:
        return ModelSlotRecord(
            scope_id=row["scope_id"],
            slot_name=row["slot_name"],
            model_id=row["model_id"],
            temperature=row["temperature"],
            thinking_level=row["thinking_level"],
            updated_at=row["updated_at"],
        )

    async def list_model_slots(self, *, scope_id: str | None = None) -> list[ModelSlotRecord]:
        """列出全部或指定作用域（__global__ / card_id）的模型槽位。"""
        if scope_id is not None:
            rows = await self.db.fetchall(
                "SELECT * FROM model_slots WHERE scope_id = ? ORDER BY slot_name ASC",
                (scope_id,),
            )
        else:
            rows = await self.db.fetchall(
                "SELECT * FROM model_slots ORDER BY scope_id ASC, slot_name ASC"
            )
        return [self._row_to_slot(r) for r in rows]

    async def get_model_slot(self, scope_id: str, slot_name: SlotName) -> ModelSlotRecord | None:
        """获取指定作用域与槽位的精确配置。"""
        row = await self.db.fetchone(
            "SELECT * FROM model_slots WHERE scope_id = ? AND slot_name = ?",
            (scope_id, slot_name),
        )
        return self._row_to_slot(row) if row else None

    async def resolve_model_slot(self, card_id: str | None, slot_name: SlotName) -> ModelSlotRecord | None:
        """解析实际生效槽位：优先单卡覆写，未命中回退至 __global__。"""
        if card_id:
            slot = await self.get_model_slot(card_id, slot_name)
            if slot is not None:
                return slot
        return await self.get_model_slot("__global__", slot_name)

    async def upsert_model_slot(self, slot: ModelSlotRecord) -> ModelSlotRecord:
        """新增或更新单条模型槽位配置。"""
        ts = now_ts()
        updated = slot.model_copy(update={"updated_at": ts})
        await self.db.execute_write(
            """
            INSERT INTO model_slots (scope_id, slot_name, model_id, temperature, thinking_level, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(scope_id, slot_name) DO UPDATE SET
                model_id = excluded.model_id,
                temperature = excluded.temperature,
                thinking_level = excluded.thinking_level,
                updated_at = excluded.updated_at
            """,
            (
                updated.scope_id,
                updated.slot_name,
                updated.model_id,
                updated.temperature,
                updated.thinking_level,
                updated.updated_at,
            ),
        )
        return updated

    async def delete_model_slot(self, scope_id: str, slot_name: SlotName) -> bool:
        """删除某条模型槽位配置（如清除单卡覆写以回退全局）。"""
        cursor = await self.db.execute_write(
            "DELETE FROM model_slots WHERE scope_id = ? AND slot_name = ?",
            (scope_id, slot_name),
        )
        return cursor.rowcount > 0

    # =========================================================================
    # 4. Cards
    # =========================================================================

    @staticmethod
    def _row_to_card(row: aiosqlite.Row) -> CardRecord:
        dream_raw = row["dream_config_json"] if "dream_config_json" in row.keys() else None
        return CardRecord(
            id=row["id"],
            name=row["name"],
            avatar_media_id=row["avatar_media_id"],
            trigger_config=TriggerConfig.model_validate(_json_loads(row["trigger_config_json"], {})),
            heartbeat_config=HeartbeatConfig.model_validate(_json_loads(row["heartbeat_config_json"], {})),
            dream_config=DreamConfig.model_validate(_json_loads(dream_raw, {})),
            compact_ratio=row["compact_ratio"],
            compact_max_tokens=row["compact_max_tokens"],
            retain_director_notes=bool(row["retain_director_notes"]),
            turns_since_back=row["turns_since_back"],
            next_back_threshold=row["next_back_threshold"],
            unread_proactive_count=row["unread_proactive_count"],
            last_user_activity_at=row["last_user_activity_at"],
            frozen_system_prompt=row["frozen_system_prompt"],
            frozen_prompt_version=row["frozen_prompt_version"],
            prefix_dirty=bool(row["prefix_dirty"]),
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    async def list_cards(self) -> list[CardRecord]:
        """列出所有角色卡。"""
        rows = await self.db.fetchall("SELECT * FROM cards ORDER BY updated_at DESC, id ASC")
        return [self._row_to_card(r) for r in rows]

    async def get_card(self, card_id: str) -> CardRecord | None:
        """按 ID 获取单张角色卡。"""
        row = await self.db.fetchone("SELECT * FROM cards WHERE id = ?", (card_id,))
        return self._row_to_card(row) if row else None

    async def upsert_card(self, card: CardRecord) -> CardRecord:
        """创建或更新角色卡主记录。"""
        ts = now_ts()
        updated = card.model_copy(update={"updated_at": ts})
        await self.db.execute_write(
            """
            INSERT INTO cards (
                id, name, avatar_media_id, trigger_config_json, heartbeat_config_json,
                dream_config_json, compact_ratio, compact_max_tokens, retain_director_notes,
                turns_since_back, next_back_threshold, unread_proactive_count,
                last_user_activity_at, frozen_system_prompt, frozen_prompt_version,
                prefix_dirty, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                avatar_media_id = excluded.avatar_media_id,
                trigger_config_json = excluded.trigger_config_json,
                heartbeat_config_json = excluded.heartbeat_config_json,
                dream_config_json = excluded.dream_config_json,
                compact_ratio = excluded.compact_ratio,
                compact_max_tokens = excluded.compact_max_tokens,
                retain_director_notes = excluded.retain_director_notes,
                turns_since_back = excluded.turns_since_back,
                next_back_threshold = excluded.next_back_threshold,
                unread_proactive_count = excluded.unread_proactive_count,
                last_user_activity_at = excluded.last_user_activity_at,
                frozen_system_prompt = excluded.frozen_system_prompt,
                frozen_prompt_version = excluded.frozen_prompt_version,
                prefix_dirty = excluded.prefix_dirty,
                updated_at = excluded.updated_at
            """,
            (
                updated.id,
                updated.name,
                updated.avatar_media_id,
                _json_dumps(updated.trigger_config.model_dump()),
                _json_dumps(updated.heartbeat_config.model_dump()),
                _json_dumps(updated.dream_config.model_dump()),
                updated.compact_ratio,
                updated.compact_max_tokens,
                1 if updated.retain_director_notes else 0,
                updated.turns_since_back,
                updated.next_back_threshold,
                updated.unread_proactive_count,
                updated.last_user_activity_at,
                updated.frozen_system_prompt,
                updated.frozen_prompt_version,
                1 if updated.prefix_dirty else 0,
                updated.created_at,
                updated.updated_at,
            ),
        )
        return updated

    async def update_card_fields(self, card_id: str, **fields: Any) -> CardRecord | None:
        """按字段局部更新角色卡配置或运行态字段。"""
        if not fields:
            return await self.get_card(card_id)

        column_map: dict[str, str] = {
            "name": "name",
            "avatar_media_id": "avatar_media_id",
            "trigger_config": "trigger_config_json",
            "heartbeat_config": "heartbeat_config_json",
            "dream_config": "dream_config_json",
            "compact_ratio": "compact_ratio",
            "compact_max_tokens": "compact_max_tokens",
            "retain_director_notes": "retain_director_notes",
            "turns_since_back": "turns_since_back",
            "next_back_threshold": "next_back_threshold",
            "unread_proactive_count": "unread_proactive_count",
            "last_user_activity_at": "last_user_activity_at",
            "frozen_system_prompt": "frozen_system_prompt",
            "frozen_prompt_version": "frozen_prompt_version",
            "prefix_dirty": "prefix_dirty",
        }
        assignments: list[str] = []
        values: list[Any] = []
        for key, val in fields.items():
            if key not in column_map:
                raise ValueError(f"不支持的 cards 更新字段: {key}")
            col = column_map[key]
            if key in ("trigger_config", "heartbeat_config", "dream_config"):
                dumped = val.model_dump() if hasattr(val, "model_dump") else val
                values.append(_json_dumps(dumped))
            elif key in ("retain_director_notes", "prefix_dirty"):
                values.append(1 if val else 0)
            else:
                values.append(val)
            assignments.append(f"{col} = ?")

        assignments.append("updated_at = ?")
        values.append(now_ts())
        values.append(card_id)
        await self.db.execute_write(
            f"UPDATE cards SET {', '.join(assignments)} WHERE id = ?",
            values,
        )
        return await self.get_card(card_id)

    async def mark_prefix_dirty(self, card_id: str) -> None:
        """将角色卡前缀缓存标记为脏（在下次压缩或做梦后刷新，不在对话中途热改）。"""
        await self.db.execute_write(
            "UPDATE cards SET prefix_dirty = 1, updated_at = ? WHERE id = ?",
            (now_ts(), card_id),
        )

    async def save_frozen_system_prompt(self, card_id: str, prompt: str) -> CardRecord | None:
        """刷新 Frozen System Prompt 快照并递增值版本号，同时清除 prefix_dirty。"""
        ts = now_ts()
        await self.db.execute_write(
            """
            UPDATE cards
            SET frozen_system_prompt = ?,
                frozen_prompt_version = frozen_prompt_version + 1,
                prefix_dirty = 0,
                updated_at = ?
            WHERE id = ?
            """,
            (prompt, ts, card_id),
        )
        return await self.get_card(card_id)

    async def record_user_activity(self, card_id: str, ts: int | None = None) -> None:
        """记录用户活跃时间并清零连续未读主动消息计数。"""
        activity_ts = ts if ts is not None else now_ts()
        await self.db.execute_write(
            """
            UPDATE cards
            SET last_user_activity_at = ?,
                unread_proactive_count = 0,
                updated_at = ?
            WHERE id = ?
            """,
            (activity_ts, now_ts(), card_id),
        )

    async def increment_unread_proactive(self, card_id: str) -> None:
        """递增连续未读主动消息计数（防刷屏熔断依据）。"""
        await self.db.execute_write(
            """
            UPDATE cards
            SET unread_proactive_count = unread_proactive_count + 1,
                updated_at = ?
            WHERE id = ?
            """,
            (now_ts(), card_id),
        )

    async def delete_card(self, card_id: str) -> bool:
        """删除角色卡及其级联数据。"""
        cursor = await self.db.execute_write("DELETE FROM cards WHERE id = ?", (card_id,))
        await self.clear_card_fts_docs(card_id)
        return cursor.rowcount > 0

    # =========================================================================
    # 5. Turns
    # =========================================================================

    @staticmethod
    def _row_to_turn(row: aiosqlite.Row) -> TurnRecord:
        return TurnRecord(
            id=row["id"],
            card_id=row["card_id"],
            turn_index=row["turn_index"],
            origin=row["origin"],
            user_content=_json_loads(row["user_content"], []),
            director_tier=row["director_tier"],
            director_note=row["director_note"],
            assistant_content=_json_loads(row["assistant_content"], None),
            tool_trace=_json_loads(row["tool_trace_json"], []),
            pre_turn_commit=row["pre_turn_commit"],
            post_back_commit=row["post_back_commit"],
            post_turn_commit=row["post_turn_commit"],
            status=row["status"],
            is_compacted=bool(row["is_compacted"]),
            model_used_main=row["model_used_main"],
            model_used_back=row["model_used_back"],
            usage=_json_loads(row["usage_json"], {}),
            created_at=row["created_at"],
        )

    async def get_turn(self, turn_id: str) -> TurnRecord | None:
        """按 turn_id 查询单轮记录。"""
        row = await self.db.fetchone("SELECT * FROM turns WHERE id = ?", (turn_id,))
        return self._row_to_turn(row) if row else None

    async def get_turn_by_index(self, card_id: str, turn_index: int) -> TurnRecord | None:
        """按卡片与轮次序号查询单轮记录。"""
        row = await self.db.fetchone(
            "SELECT * FROM turns WHERE card_id = ? AND turn_index = ?",
            (card_id, turn_index),
        )
        return self._row_to_turn(row) if row else None

    async def get_latest_turn(self, card_id: str) -> TurnRecord | None:
        """获取指定卡片最新一轮记录。"""
        row = await self.db.fetchone(
            "SELECT * FROM turns WHERE card_id = ? ORDER BY turn_index DESC LIMIT 1",
            (card_id,),
        )
        return self._row_to_turn(row) if row else None

    async def get_next_turn_index(self, card_id: str) -> int:
        """计算下一轮严格递增序号（首轮为 1）。"""
        row = await self.db.fetchone(
            "SELECT COALESCE(MAX(turn_index), 0) AS max_idx FROM turns WHERE card_id = ?",
            (card_id,),
        )
        return int(row["max_idx"]) + 1 if row else 1

    async def list_turns(
        self,
        card_id: str,
        *,
        before_index: int | None = None,
        limit: int = 50,
    ) -> list[TurnRecord]:
        """分页查询角色卡对话轮次（返回按 turn_index 升序排列）。"""
        if before_index is not None:
            rows = await self.db.fetchall(
                """
                SELECT * FROM turns
                WHERE card_id = ? AND turn_index < ?
                ORDER BY turn_index DESC
                LIMIT ?
                """,
                (card_id, before_index, limit),
            )
        else:
            rows = await self.db.fetchall(
                """
                SELECT * FROM turns
                WHERE card_id = ?
                ORDER BY turn_index DESC
                LIMIT ?
                """,
                (card_id, limit),
            )
        rows.reverse()
        return [self._row_to_turn(r) for r in rows]

    async def list_active_turns(self, card_id: str) -> list[TurnRecord]:
        """获取未被压缩归档的全部活跃轮次（按 turn_index 升序）。"""
        rows = await self.db.fetchall(
            """
            SELECT * FROM turns
            WHERE card_id = ? AND is_compacted = 0
            ORDER BY turn_index ASC
            """,
            (card_id,),
        )
        return [self._row_to_turn(r) for r in rows]

    async def create_turn(self, turn: TurnRecord) -> TurnRecord:
        """写入一条新的对话轮次记录。"""
        await self.db.execute_write(
            """
            INSERT INTO turns (
                id, card_id, turn_index, origin, user_content,
                director_tier, director_note, assistant_content, tool_trace_json,
                pre_turn_commit, post_back_commit, post_turn_commit,
                status, is_compacted, model_used_main, model_used_back,
                usage_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                turn.id,
                turn.card_id,
                turn.turn_index,
                turn.origin,
                _json_dumps(turn.user_content),
                turn.director_tier,
                turn.director_note,
                _json_dumps(turn.assistant_content) if turn.assistant_content is not None else None,
                _json_dumps(turn.tool_trace),
                turn.pre_turn_commit,
                turn.post_back_commit,
                turn.post_turn_commit,
                turn.status,
                1 if turn.is_compacted else 0,
                turn.model_used_main,
                turn.model_used_back,
                _json_dumps(turn.usage),
                turn.created_at,
            ),
        )
        return turn

    async def update_turn(self, turn_id: str, **fields: Any) -> TurnRecord | None:
        """按字段局部更新单轮记录。"""
        if not fields:
            return await self.get_turn(turn_id)

        column_map: dict[str, str] = {
            "user_content": "user_content",
            "director_tier": "director_tier",
            "director_note": "director_note",
            "assistant_content": "assistant_content",
            "tool_trace": "tool_trace_json",
            "pre_turn_commit": "pre_turn_commit",
            "post_back_commit": "post_back_commit",
            "post_turn_commit": "post_turn_commit",
            "status": "status",
            "is_compacted": "is_compacted",
            "model_used_main": "model_used_main",
            "model_used_back": "model_used_back",
            "usage": "usage_json",
        }
        assignments: list[str] = []
        values: list[Any] = []
        for key, val in fields.items():
            if key not in column_map:
                raise ValueError(f"不支持的 turns 更新字段: {key}")
            col = column_map[key]
            if key in ("user_content", "tool_trace", "usage"):
                values.append(_json_dumps(val))
            elif key == "assistant_content":
                values.append(_json_dumps(val) if val is not None else None)
            elif key == "is_compacted":
                values.append(1 if val else 0)
            else:
                values.append(val)
            assignments.append(f"{col} = ?")

        values.append(turn_id)
        await self.db.execute_write(
            f"UPDATE turns SET {', '.join(assignments)} WHERE id = ?",
            values,
        )
        return await self.get_turn(turn_id)

    async def delete_turn(self, turn_id: str) -> bool:
        """删除单条对话轮次（用于 full_turn 重生成）。"""
        cursor = await self.db.execute_write("DELETE FROM turns WHERE id = ?", (turn_id,))
        return cursor.rowcount > 0

    async def rewind_turns_and_compactions(self, card_id: str, target_turn_index: int) -> int:
        """原子回退到第 target_turn_index 轮：删除后续轮次与失效压缩，并解封受影响轮次。"""
        async with self.db.transaction() as conn:
            # 找出所有覆盖超过目标轮次的压缩记录，回退后它们不再有效
            async with conn.execute(
                """
                SELECT id, from_turn_index, to_turn_index FROM compactions
                WHERE card_id = ? AND to_turn_index > ?
                """,
                (card_id, target_turn_index),
            ) as cursor:
                invalid_compactions = await cursor.fetchall()

            if invalid_compactions:
                min_affected = min(int(r["from_turn_index"]) for r in invalid_compactions)
                await conn.execute(
                    "DELETE FROM compactions WHERE card_id = ? AND to_turn_index > ?",
                    (card_id, target_turn_index),
                )
                # 恢复已被失效摘要折叠的留存轮次为未压缩状态
                await conn.execute(
                    """
                    UPDATE turns SET is_compacted = 0
                    WHERE card_id = ? AND turn_index >= ? AND turn_index <= ?
                    """,
                    (card_id, min_affected, target_turn_index),
                )

            del_cursor = await conn.execute(
                "DELETE FROM turns WHERE card_id = ? AND turn_index > ?",
                (card_id, target_turn_index),
            )
            deleted_count = del_cursor.rowcount

            await conn.execute(
                "UPDATE cards SET prefix_dirty = 1, updated_at = ? WHERE id = ?",
                (now_ts(), card_id),
            )
            return deleted_count

    async def mark_turns_compacted(self, card_id: str, from_index: int, to_index: int) -> int:
        """将指定区间内的轮次标记为已压缩归档。"""
        cursor = await self.db.execute_write(
            """
            UPDATE turns SET is_compacted = 1
            WHERE card_id = ? AND turn_index >= ? AND turn_index <= ?
            """,
            (card_id, from_index, to_index),
        )
        return cursor.rowcount

    # =========================================================================
    # 6. Compactions
    # =========================================================================

    @staticmethod
    def _row_to_compaction(row: aiosqlite.Row) -> CompactionRecord:
        return CompactionRecord(
            id=row["id"],
            card_id=row["card_id"],
            from_turn_index=row["from_turn_index"],
            to_turn_index=row["to_turn_index"],
            summary_text=row["summary_text"],
            token_estimate=row["token_estimate"],
            created_at=row["created_at"],
        )

    async def list_compactions(self, card_id: str) -> list[CompactionRecord]:
        """按时间/起始轮次升序列出角色卡的全部历史压缩摘要。"""
        rows = await self.db.fetchall(
            "SELECT * FROM compactions WHERE card_id = ? ORDER BY from_turn_index ASC, created_at ASC",
            (card_id,),
        )
        return [self._row_to_compaction(r) for r in rows]

    async def create_compaction_and_mark_turns(self, compaction: CompactionRecord) -> CompactionRecord:
        """原子写入一条上下文压缩摘要，并将对应轮次标记为已压缩。"""
        async with self.db.transaction() as conn:
            await conn.execute(
                """
                INSERT INTO compactions (
                    id, card_id, from_turn_index, to_turn_index,
                    summary_text, token_estimate, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    compaction.id,
                    compaction.card_id,
                    compaction.from_turn_index,
                    compaction.to_turn_index,
                    compaction.summary_text,
                    compaction.token_estimate,
                    compaction.created_at,
                ),
            )
            await conn.execute(
                """
                UPDATE turns SET is_compacted = 1
                WHERE card_id = ? AND turn_index >= ? AND turn_index <= ?
                """,
                (compaction.card_id, compaction.from_turn_index, compaction.to_turn_index),
            )
        return compaction

    # =========================================================================
    # 7. Scheduled Jobs
    # =========================================================================

    @staticmethod
    def _row_to_job(row: aiosqlite.Row) -> ScheduledJobRecord:
        return ScheduledJobRecord(
            id=row["id"],
            card_id=row["card_id"],
            job_type=row["job_type"],
            run_at=row["run_at"],
            cron_expr=row["cron_expr"],
            status=row["status"],
            payload=_json_loads(row["payload_json"], {}),
            last_error=row["last_error"],
            updated_at=row["updated_at"],
        )

    async def create_job(self, job: ScheduledJobRecord) -> ScheduledJobRecord:
        """创建一条持久化调度任务。"""
        ts = now_ts()
        record = job.model_copy(update={"updated_at": ts})
        await self.db.execute_write(
            """
            INSERT INTO scheduled_jobs (
                id, card_id, job_type, run_at, cron_expr,
                status, payload_json, last_error, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                record.id,
                record.card_id,
                record.job_type,
                record.run_at,
                record.cron_expr,
                record.status,
                _json_dumps(record.payload),
                record.last_error,
                record.updated_at,
            ),
        )
        return record

    async def get_job(self, job_id: str) -> ScheduledJobRecord | None:
        """按 ID 查询调度任务。"""
        row = await self.db.fetchone("SELECT * FROM scheduled_jobs WHERE id = ?", (job_id,))
        return self._row_to_job(row) if row else None

    async def list_jobs(
        self,
        *,
        card_id: str | None = None,
        status: JobStatus | None = None,
        job_type: JobType | None = None,
    ) -> list[ScheduledJobRecord]:
        """按条件过滤查询调度任务列表。"""
        clauses: list[str] = []
        params: list[Any] = []
        if card_id is not None:
            clauses.append("card_id = ?")
            params.append(card_id)
        if status is not None:
            clauses.append("status = ?")
            params.append(status)
        if job_type is not None:
            clauses.append("job_type = ?")
            params.append(job_type)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = await self.db.fetchall(
            f"SELECT * FROM scheduled_jobs {where} ORDER BY run_at ASC",
            params,
        )
        return [self._row_to_job(r) for r in rows]

    async def claim_due_jobs(self, now_epoch: int, *, limit: int = 20) -> list[ScheduledJobRecord]:
        """原子抢占已到期的 pending 调度任务并置为 running，防止并发重复执行。"""
        async with self.db.transaction() as conn:
            async with conn.execute(
                """
                SELECT * FROM scheduled_jobs
                WHERE status = 'pending' AND run_at <= ?
                ORDER BY run_at ASC
                LIMIT ?
                """,
                (now_epoch, limit),
            ) as cursor:
                rows = list(await cursor.fetchall())

            if not rows:
                return []

            ids = [r["id"] for r in rows]
            placeholders = ",".join("?" for _ in ids)
            ts = now_ts()
            await conn.execute(
                f"UPDATE scheduled_jobs SET status = 'running', updated_at = ? WHERE id IN ({placeholders})",
                [ts, *ids],
            )
            return [
                self._row_to_job(r).model_copy(update={"status": "running", "updated_at": ts})
                for r in rows
            ]

    async def finish_job(
        self,
        job_id: str,
        *,
        status: JobStatus = "done",
        last_error: str | None = None,
    ) -> None:
        """更新任务终态（done / failed / cancelled）。"""
        await self.db.execute_write(
            """
            UPDATE scheduled_jobs
            SET status = ?, last_error = ?, updated_at = ?
            WHERE id = ?
            """,
            (status, last_error, now_ts(), job_id),
        )

    async def reschedule_job(
        self,
        job_id: str,
        next_run_at: int,
        *,
        last_error: str | None = None,
    ) -> None:
        """将任务重置为 pending 并顺延或排入下次执行时间。"""
        await self.db.execute_write(
            """
            UPDATE scheduled_jobs
            SET status = 'pending', run_at = ?, last_error = ?, updated_at = ?
            WHERE id = ?
            """,
            (next_run_at, last_error, now_ts(), job_id),
        )

    async def cancel_pending_jobs(
        self,
        card_id: str,
        *,
        job_types: list[JobType] | None = None,
    ) -> int:
        """取消指定角色卡排队中的影子/心跳任务（用于 Rewind / full_turn 重生成）。"""
        ts = now_ts()
        if job_types:
            placeholders = ",".join("?" for _ in job_types)
            cursor = await self.db.execute_write(
                f"""
                UPDATE scheduled_jobs
                SET status = 'cancelled', updated_at = ?
                WHERE card_id = ? AND status = 'pending' AND job_type IN ({placeholders})
                """,
                [ts, card_id, *job_types],
            )
        else:
            cursor = await self.db.execute_write(
                """
                UPDATE scheduled_jobs
                SET status = 'cancelled', updated_at = ?
                WHERE card_id = ? AND status = 'pending'
                """,
                (ts, card_id),
            )
        return cursor.rowcount

    async def recover_stale_running_jobs(self) -> int:
        """服务重启时将上次异常退出的 running 任务恢复为 pending。"""
        cursor = await self.db.execute_write(
            "UPDATE scheduled_jobs SET status = 'pending', updated_at = ? WHERE status = 'running'",
            (now_ts(),),
        )
        return cursor.rowcount

    # =========================================================================
    # 8. Media Assets
    # =========================================================================

    @staticmethod
    def _row_to_media(row: aiosqlite.Row) -> MediaAssetRecord:
        return MediaAssetRecord(
            id=row["id"],
            card_id=row["card_id"],
            turn_id=row["turn_id"],
            mime_type=row["mime_type"],
            rel_path=row["rel_path"],
            prompt_used=row["prompt_used"],
            status=row["status"],
            created_at=row["created_at"],
        )

    async def create_media_asset(self, media: MediaAssetRecord) -> MediaAssetRecord:
        """记录一条多媒体资产（含异步生图占位符或用户上传图）。"""
        await self.db.execute_write(
            """
            INSERT INTO media_assets (
                id, card_id, turn_id, mime_type, rel_path, prompt_used, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                media.id,
                media.card_id,
                media.turn_id,
                media.mime_type,
                media.rel_path,
                media.prompt_used,
                media.status,
                media.created_at,
            ),
        )
        return media

    async def get_media_asset(self, media_id: str) -> MediaAssetRecord | None:
        """按 media_id 查询多媒体记录。"""
        row = await self.db.fetchone("SELECT * FROM media_assets WHERE id = ?", (media_id,))
        return self._row_to_media(row) if row else None

    async def list_media_assets(
        self,
        *,
        card_id: str | None = None,
        status: str | None = None,
        limit: int = 100,
    ) -> list[MediaAssetRecord]:
        """按条件查询多媒体资产列表（按 created_at DESC 倒序）。"""
        clauses: list[str] = []
        params: list[Any] = []
        if card_id is not None:
            clauses.append("card_id = ?")
            params.append(card_id)
        if status is not None:
            clauses.append("status = ?")
            params.append(status)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        safe_limit = max(1, min(500, int(limit)))
        params.append(safe_limit)
        rows = await self.db.fetchall(
            f"SELECT * FROM media_assets {where} ORDER BY created_at DESC, id DESC LIMIT ?",
            params,
        )
        return [self._row_to_media(r) for r in rows]

    async def update_media_asset(
        self,
        media_id: str,
        *,
        status: str | None = None,
        rel_path: str | None = None,
        mime_type: str | None = None,
    ) -> MediaAssetRecord | None:
        """更新多媒体资产状态与落盘路径。"""
        assignments: list[str] = []
        values: list[Any] = []
        if status is not None:
            assignments.append("status = ?")
            values.append(status)
        if rel_path is not None:
            assignments.append("rel_path = ?")
            values.append(rel_path)
        if mime_type is not None:
            assignments.append("mime_type = ?")
            values.append(mime_type)
        if not assignments:
            return await self.get_media_asset(media_id)
        values.append(media_id)
        await self.db.execute_write(
            f"UPDATE media_assets SET {', '.join(assignments)} WHERE id = ?",
            values,
        )
        return await self.get_media_asset(media_id)

    async def get_latest_generated_media(self, card_id: str) -> MediaAssetRecord | None:
        """获取该卡最近一次由生图工具产生的媒体记录（prompt_used 非空，用于冷却校验）。"""
        row = await self.db.fetchone(
            """
            SELECT * FROM media_assets
            WHERE card_id = ? AND prompt_used IS NOT NULL AND status IN ('pending', 'ready')
            ORDER BY created_at DESC
            LIMIT 1
            """,
            (card_id,),
        )
        return self._row_to_media(row) if row else None

    async def count_turns_after_timestamp(self, card_id: str, after_ts: int) -> int:
        """统计某时间戳之后该卡新增的对话轮次数（用于生图轮次冷却判断）。"""
        row = await self.db.fetchone(
            "SELECT COUNT(*) AS cnt FROM turns WHERE card_id = ? AND created_at > ?",
            (card_id, after_ts),
        )
        return int(row["cnt"]) if row else 0

    # =========================================================================
    # 9. FTS5 增量索引与 trigram 检索
    # =========================================================================

    async def upsert_fts_doc(
        self,
        *,
        card_id: str,
        scope: FtsScope,
        rel_path: str,
        title: str,
        keywords: str,
        content: str,
    ) -> None:
        """增量更新单篇世界书或记忆文档的 FTS5 索引。"""
        async with self.db.transaction() as conn:
            await conn.execute(
                "DELETE FROM fts_docs WHERE card_id = ? AND scope = ? AND rel_path = ?",
                (card_id, scope, rel_path),
            )
            await conn.execute(
                """
                INSERT INTO fts_docs (card_id, scope, rel_path, title, keywords, content)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (card_id, scope, rel_path, title, keywords, content),
            )

    async def delete_fts_doc(self, *, card_id: str, scope: FtsScope, rel_path: str) -> None:
        """删除单篇文档的 FTS5 索引记录。"""
        await self.db.execute_write(
            "DELETE FROM fts_docs WHERE card_id = ? AND scope = ? AND rel_path = ?",
            (card_id, scope, rel_path),
        )

    async def clear_card_fts_docs(self, card_id: str, *, scope: FtsScope | None = None) -> None:
        """清空指定角色卡（或单个作用域）的全部 FTS5 索引。"""
        if scope is not None:
            await self.db.execute_write(
                "DELETE FROM fts_docs WHERE card_id = ? AND scope = ?",
                (card_id, scope),
            )
        else:
            await self.db.execute_write("DELETE FROM fts_docs WHERE card_id = ?", (card_id,))

    async def search_fts_docs(
        self,
        card_id: str,
        query: str,
        *,
        scopes: list[FtsScope] | None = None,
        limit: int = 8,
    ) -> list[FtsDocHit]:
        """检索世界书与记忆：长度 >= 3 走 FTS5 trigram MATCH+BM25，短词自动降级安全 LIKE。"""
        raw_tokens = _QUERY_TOKEN_RE.findall(query.strip())
        if not raw_tokens:
            return []

        scope_clause = ""
        scope_params: list[Any] = []
        if scopes:
            placeholders = ",".join("?" for _ in scopes)
            scope_clause = f" AND scope IN ({placeholders})"
            scope_params = list(scopes)

        trigram_tokens = _expand_trigram_terms(raw_tokens)
        hits: list[FtsDocHit] = []
        seen_keys: set[tuple[str, str]] = set()

        # 优先使用 FTS5 trigram 索引进行高速模糊召回
        if trigram_tokens:
            # 用双引号包裹避免保留字冲突，使用 OR 提升自然语言语句的召回率
            match_expr = " OR ".join(f'"{tok.replace(chr(34), "")}"' for tok in trigram_tokens)
            rows = await self.db.fetchall(
                f"""
                SELECT card_id, scope, rel_path, title, keywords, content, bm25(fts_docs) AS score
                FROM fts_docs
                WHERE fts_docs MATCH ? AND card_id = ? {scope_clause}
                ORDER BY score ASC
                LIMIT ?
                """,
                [match_expr, card_id, *scope_params, limit],
            )
            for row in rows:
                key = (row["scope"], row["rel_path"])
                if key not in seen_keys:
                    seen_keys.add(key)
                    hits.append(
                        FtsDocHit(
                            card_id=row["card_id"],
                            scope=row["scope"],
                            rel_path=row["rel_path"],
                            title=row["title"],
                            keywords=row["keywords"],
                            content=row["content"],
                            score=float(row["score"]),
                        )
                    )

        # 对长度 < 3 的短词（如 1-2 字中文词）或长词无命中时，降级到精确子串扫描兜底
        short_tokens = [tok for tok in raw_tokens if 1 <= len(tok) < 3]
        fallback_tokens = short_tokens if short_tokens else (trigram_tokens if not hits else [])
        if len(hits) < limit and fallback_tokens:
            like_clauses: list[str] = []
            like_params: list[Any] = []
            for tok in fallback_tokens[:8]:
                pat = f"%{tok}%"
                like_clauses.append("(title LIKE ? OR keywords LIKE ? OR content LIKE ?)")
                like_params.extend([pat, pat, pat])
            rows = await self.db.fetchall(
                f"""
                SELECT card_id, scope, rel_path, title, keywords, content
                FROM fts_docs
                WHERE card_id = ? {scope_clause} AND ({' OR '.join(like_clauses)})
                LIMIT ?
                """,
                [card_id, *scope_params, *like_params, limit - len(hits)],
            )
            for row in rows:
                key = (row["scope"], row["rel_path"])
                if key not in seen_keys:
                    seen_keys.add(key)
                    hits.append(
                        FtsDocHit(
                            card_id=row["card_id"],
                            scope=row["scope"],
                            rel_path=row["rel_path"],
                            title=row["title"],
                            keywords=row["keywords"],
                            content=row["content"],
                            score=0.0,
                        )
                    )

        return hits

    # =========================================================================
    # 10. Sync Events
    # =========================================================================

    async def append_sync_event(
        self,
        *,
        card_id: str | None,
        event_type: str,
        payload: dict[str, Any],
    ) -> SyncEventRecord:
        """追加持久化同步事件并返回带严格递增 seq_id 的事件记录。"""
        ts = now_ts()
        async with self.db.transaction() as conn:
            cursor = await conn.execute(
                """
                INSERT INTO sync_events (card_id, event_type, payload_json, created_at)
                VALUES (?, ?, ?, ?)
                """,
                (card_id, event_type, _json_dumps(payload), ts),
            )
            seq_id = int(cursor.lastrowid)
        return SyncEventRecord(
            seq_id=seq_id,
            card_id=card_id,
            event_type=event_type,
            payload=payload,
            created_at=ts,
        )

    async def list_sync_events(
        self,
        *,
        after_seq: int = 0,
        limit: int = 200,
    ) -> list[SyncEventRecord]:
        """按 seq_id 升序补拉离线错过的持久化同步事件。"""
        rows = await self.db.fetchall(
            """
            SELECT * FROM sync_events
            WHERE seq_id > ?
            ORDER BY seq_id ASC
            LIMIT ?
            """,
            (after_seq, limit),
        )
        return [
            SyncEventRecord(
                seq_id=row["seq_id"],
                card_id=row["card_id"],
                event_type=row["event_type"],
                payload=_json_loads(row["payload_json"], {}),
                created_at=row["created_at"],
            )
            for row in rows
        ]

    # =========================================================================
    # 11. App Settings
    # =========================================================================

    async def get_app_setting(self, key: str, default: Any = None) -> Any:
        """按 key 读取持久化全局运行策略配置，不存在时返回 default。"""
        row = await self.db.fetchone(
            "SELECT value_json FROM app_settings WHERE key = ?",
            (key,),
        )
        if row is None:
            return default
        try:
            return json.loads(row["value_json"])
        except (TypeError, json.JSONDecodeError):
            return default

    async def set_app_setting(self, key: str, value: Any) -> Any:
        """新增或覆盖保存单条全局运行策略配置。"""
        ts = now_ts()
        await self.db.execute_write(
            """
            INSERT INTO app_settings (key, value_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET
                value_json = excluded.value_json,
                updated_at = excluded.updated_at
            """,
            (key, _json_dumps(value), ts),
        )
        return value
