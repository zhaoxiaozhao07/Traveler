"""SQLite 数据访问层（Repository）：全表 CRUD、FTS5 增量索引、离线同步事件与事务操作。"""

from __future__ import annotations

import json
import logging
import re
import uuid
from typing import Any, Literal

import aiosqlite

from app.db.database import Database
from app.db.models import (
    ArchitectDraftFileRecord,
    ArchitectSessionRecord,
    CardRecord,
    CardStylePresetOverrides,
    CompactionRecord,
    DreamConfig,
    FtsDocHit,
    FtsScope,
    HeartbeatConfig,
    ImageGenConfig,
    JobStatus,
    JobType,
    MediaAssetRecord,
    ModelRecord,
    ModelSlotRecord,
    PlayerAssistConfig,
    ProviderRecord,
    ScheduledJobRecord,
    SlotName,
    StateConfig,
    STCardGalleryRecord,
    StylePresetMode,
    StylePresetRecord,
    SyncEventRecord,
    TriggerConfig,
    TurnRecord,
    new_uuid7,
    now_ts,
)
from app.llm.st_preset_parser import (
    StylePresetPolicy,
    StylePresetPromptItem,
    StylePresetRegexRule,
    StylePresetSampling,
    StylePresetUIGroup,
    apply_card_overrides_to_preset,
)

logger = logging.getLogger(__name__)

# 提取连续中英文/数字词段，避免标点符号触发 FTS5 语法错误
_QUERY_TOKEN_RE = re.compile(r"[\w\u4e00-\u9fff]+", re.UNICODE)
_CJK_SPAN_RE = re.compile(r"[\u4e00-\u9fff]+")
# 拆分世界书 keywords 字段中的常见中英文分隔符
_ENTITY_KEYWORD_SPLIT_RE = re.compile(r"[,，、;；|\r\n]+")


def _extract_doc_entity_terms(title: str, keywords: str) -> list[str]:
    """提取文档标题与显式关键词中的有效实体触发词（严格过滤长度小于 2 的单字与空占位）。"""
    candidates: list[str] = []
    if title:
        candidates.append(title)
    if keywords:
        candidates.extend(_ENTITY_KEYWORD_SPLIT_RE.split(keywords))

    terms: list[str] = []
    seen: set[str] = set()
    for raw in candidates:
        cleaned = raw.strip().strip("\"'`")
        if len(cleaned) < 2:
            continue
        key = cleaned.lower()
        if key in seen:
            continue
        seen.add(key)
        terms.append(cleaned)
    return terms


def _entity_term_matches_query(term: str, query_lower: str) -> bool:
    """判断实体触发词是否在查询原文中精确命中（中文直接子串匹配，纯西文按单词边界防误触）。"""
    if len(term) < 2 or not query_lower:
        return False
    term_lower = term.lower()
    if _CJK_SPAN_RE.search(term):
        return term_lower in query_lower
    return (
        re.search(
            rf"(?<![A-Za-z0-9_]){re.escape(term_lower)}(?![A-Za-z0-9_])",
            query_lower,
        )
        is not None
    )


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


def _escape_like(term: str) -> str:
    """转义 SQLite LIKE 通配符，配合 ESCAPE '\\' 防止意外宽泛匹配。"""
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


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

    async def find_slots_referencing_provider(self, provider_id: str) -> list[ModelSlotRecord]:
        """查询所有引用了指定供应商下任意模型的槽位记录。"""
        rows = await self.db.fetchall(
            """
            SELECT ms.* FROM model_slots ms
            INNER JOIN models m ON m.id = ms.model_id
            WHERE m.provider_id = ?
            ORDER BY ms.scope_id ASC, ms.slot_name ASC
            """,
            (provider_id,),
        )
        return [self._row_to_slot(r) for r in rows]

    async def delete_provider(self, provider_id: str, *, force: bool = False) -> bool:
        """删除供应商（级联删除其关联模型；force=True 时在事务内同步解除关联槽位绑定）。"""
        if force:
            async with self.db.transaction() as conn:
                await conn.execute(
                    """
                    DELETE FROM model_slots
                    WHERE model_id IN (SELECT id FROM models WHERE provider_id = ?)
                    """,
                    (provider_id,),
                )
                cursor = await conn.execute("DELETE FROM providers WHERE id = ?", (provider_id,))
                return cursor.rowcount > 0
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

    async def find_slots_referencing_model(self, model_id: str) -> list[ModelSlotRecord]:
        """查询所有正在引用指定模型的槽位记录。"""
        rows = await self.db.fetchall(
            """
            SELECT * FROM model_slots
            WHERE model_id = ?
            ORDER BY scope_id ASC, slot_name ASC
            """,
            (model_id,),
        )
        return [self._row_to_slot(r) for r in rows]

    async def delete_model(self, model_id: str, *, force: bool = False) -> bool:
        """删除模型记录（force=True 时在事务内同步清除引用该模型的槽位）。"""
        if force:
            async with self.db.transaction() as conn:
                await conn.execute("DELETE FROM model_slots WHERE model_id = ?", (model_id,))
                cursor = await conn.execute("DELETE FROM models WHERE id = ?", (model_id,))
                return cursor.rowcount > 0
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

    async def replace_scope_model_slots(
        self,
        scope_id: str,
        *,
        upserts: list[ModelSlotRecord],
        deletes: list[SlotName],
    ) -> list[ModelSlotRecord]:
        """在单个写事务内批量写入与清除同一作用域下的多个模型槽位。"""
        ts = now_ts()
        async with self.db.transaction() as conn:
            for slot_name in deletes:
                await conn.execute(
                    "DELETE FROM model_slots WHERE scope_id = ? AND slot_name = ?",
                    (scope_id, slot_name),
                )
            for slot in upserts:
                await conn.execute(
                    """
                    INSERT INTO model_slots (
                        scope_id, slot_name, model_id, temperature, thinking_level, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(scope_id, slot_name) DO UPDATE SET
                        model_id = excluded.model_id,
                        temperature = excluded.temperature,
                        thinking_level = excluded.thinking_level,
                        updated_at = excluded.updated_at
                    """,
                    (
                        scope_id,
                        slot.slot_name,
                        slot.model_id,
                        slot.temperature,
                        slot.thinking_level,
                        ts,
                    ),
                )
        return await self.list_model_slots(scope_id=scope_id)

    # =========================================================================
    # 4. Cards
    # =========================================================================

    @staticmethod
    def _row_to_card(row: aiosqlite.Row) -> CardRecord:
        keys = row.keys()
        dream_raw = row["dream_config_json"] if "dream_config_json" in keys else None
        state_raw = row["state_config_json"] if "state_config_json" in keys else None
        player_assist_raw = (
            row["player_assist_config_json"]
            if "player_assist_config_json" in keys
            else None
        )
        image_gen_raw = (
            row["image_gen_config_json"]
            if "image_gen_config_json" in keys
            else None
        )
        ui_unread = (
            int(row["ui_unread_proactive_count"])
            if "ui_unread_proactive_count" in keys and row["ui_unread_proactive_count"] is not None
            else int(row["unread_proactive_count"] or 0)
        )
        last_dream_at = (
            int(row["last_dream_at"])
            if "last_dream_at" in keys and row["last_dream_at"] is not None
            else 0
        )
        use_pinned_prompts = (
            bool(row["use_pinned_system_prompts"])
            if "use_pinned_system_prompts" in keys and row["use_pinned_system_prompts"] is not None
            else True
        )
        raw_preset_mode = (
            str(row["style_preset_mode"] or "inherit")
            if "style_preset_mode" in keys
            else "inherit"
        )
        style_preset_mode: StylePresetMode = (
            raw_preset_mode if raw_preset_mode in ("inherit", "custom", "off") else "inherit"
        )
        style_preset_id = (
            row["style_preset_id"]
            if "style_preset_id" in keys and row["style_preset_id"]
            else None
        )
        style_preset_overrides_raw = (
            row["style_preset_overrides_json"]
            if "style_preset_overrides_json" in keys
            else None
        )
        frozen_preset_fp = (
            str(row["frozen_preset_fingerprint"] or "")
            if "frozen_preset_fingerprint" in keys and row["frozen_preset_fingerprint"] is not None
            else ""
        )
        contract_raw = _json_loads(row["role_contract_json"], None)
        if not isinstance(contract_raw, dict):
            raise ValueError(f"角色卡 {row['id']} 缺少 narrative/cast/player 契约，请重建后扫描")
        return CardRecord(
            id=row["id"],
            name=row["name"],
            role_contract=contract_raw,
            avatar_media_id=row["avatar_media_id"],
            trigger_config=TriggerConfig.model_validate(_json_loads(row["trigger_config_json"], {})),
            heartbeat_config=HeartbeatConfig.model_validate(_json_loads(row["heartbeat_config_json"], {})),
            dream_config=DreamConfig.model_validate(_json_loads(dream_raw, {})),
            state_config=StateConfig.model_validate(_json_loads(state_raw, {})),
            player_assist_config=PlayerAssistConfig.model_validate(
                _json_loads(player_assist_raw, {})
            ),
            image_gen_config=ImageGenConfig.model_validate(
                _json_loads(image_gen_raw, {})
            ),
            compact_ratio=row["compact_ratio"],
            compact_max_tokens=row["compact_max_tokens"],
            retain_director_notes=bool(row["retain_director_notes"]),
            use_pinned_system_prompts=use_pinned_prompts,
            style_preset_mode=style_preset_mode,
            style_preset_id=style_preset_id,
            style_preset_overrides=CardStylePresetOverrides.model_validate(
                _json_loads(style_preset_overrides_raw, {})
            ),
            frozen_preset_fingerprint=frozen_preset_fp,
            turns_since_back=row["turns_since_back"],
            next_back_threshold=row["next_back_threshold"],
            unread_proactive_count=row["unread_proactive_count"],
            ui_unread_proactive_count=ui_unread,
            last_user_activity_at=row["last_user_activity_at"],
            last_dream_at=last_dream_at,
            frozen_system_prompt=row["frozen_system_prompt"],
            frozen_prompt_version=row["frozen_prompt_version"],
            prefix_dirty=bool(row["prefix_dirty"]),
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    async def list_cards(self) -> list[CardRecord]:
        """列出有效的结构化角色卡；旧格式数据库记录不参与运行，需重建后重扫。"""
        rows = await self.db.fetchall("SELECT * FROM cards ORDER BY updated_at DESC, id ASC")
        cards: list[CardRecord] = []
        for row in rows:
            try:
                cards.append(self._row_to_card(row))
            except ValueError as exc:
                logger.warning("忽略没有有效角色契约的数据库记录 %s: %s", row["id"], exc)
        return cards

    async def get_card(self, card_id: str) -> CardRecord | None:
        """按 ID 获取单张结构化角色卡；不推断旧卡主角。"""
        row = await self.db.fetchone("SELECT * FROM cards WHERE id = ?", (card_id,))
        if not row:
            return None
        try:
            return self._row_to_card(row)
        except ValueError:
            return None

    async def upsert_card(self, card: CardRecord) -> CardRecord:
        """创建或更新角色卡主记录。"""
        ts = now_ts()
        updated = card.model_copy(update={"updated_at": ts})
        await self.db.execute_write(
            """
            INSERT INTO cards (
                id, name, role_contract_json, avatar_media_id, trigger_config_json, heartbeat_config_json,
                dream_config_json, state_config_json, player_assist_config_json, image_gen_config_json,
                compact_ratio, compact_max_tokens, retain_director_notes,
                use_pinned_system_prompts, style_preset_mode, style_preset_id,
                style_preset_overrides_json, frozen_preset_fingerprint,
                turns_since_back, next_back_threshold, unread_proactive_count,
                ui_unread_proactive_count, last_user_activity_at, last_dream_at,
                frozen_system_prompt, frozen_prompt_version,
                prefix_dirty, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                role_contract_json = excluded.role_contract_json,
                avatar_media_id = excluded.avatar_media_id,
                trigger_config_json = excluded.trigger_config_json,
                heartbeat_config_json = excluded.heartbeat_config_json,
                dream_config_json = excluded.dream_config_json,
                state_config_json = excluded.state_config_json,
                player_assist_config_json = excluded.player_assist_config_json,
                image_gen_config_json = excluded.image_gen_config_json,
                compact_ratio = excluded.compact_ratio,
                compact_max_tokens = excluded.compact_max_tokens,
                retain_director_notes = excluded.retain_director_notes,
                use_pinned_system_prompts = excluded.use_pinned_system_prompts,
                style_preset_mode = excluded.style_preset_mode,
                style_preset_id = excluded.style_preset_id,
                style_preset_overrides_json = excluded.style_preset_overrides_json,
                frozen_preset_fingerprint = excluded.frozen_preset_fingerprint,
                turns_since_back = excluded.turns_since_back,
                next_back_threshold = excluded.next_back_threshold,
                unread_proactive_count = excluded.unread_proactive_count,
                ui_unread_proactive_count = excluded.ui_unread_proactive_count,
                last_user_activity_at = excluded.last_user_activity_at,
                last_dream_at = excluded.last_dream_at,
                frozen_system_prompt = excluded.frozen_system_prompt,
                frozen_prompt_version = excluded.frozen_prompt_version,
                prefix_dirty = excluded.prefix_dirty,
                updated_at = excluded.updated_at
            """,
            (
                updated.id,
                updated.name,
                updated.role_contract.model_dump_json(),
                updated.avatar_media_id,
                _json_dumps(updated.trigger_config.model_dump()),
                _json_dumps(updated.heartbeat_config.model_dump()),
                _json_dumps(updated.dream_config.model_dump()),
                _json_dumps(updated.state_config.model_dump()),
                _json_dumps(updated.player_assist_config.model_dump()),
                _json_dumps(updated.image_gen_config.model_dump()),
                updated.compact_ratio,
                updated.compact_max_tokens,
                1 if updated.retain_director_notes else 0,
                1 if updated.use_pinned_system_prompts else 0,
                updated.style_preset_mode,
                updated.style_preset_id,
                _json_dumps(updated.style_preset_overrides.model_dump()),
                updated.frozen_preset_fingerprint,
                updated.turns_since_back,
                updated.next_back_threshold,
                updated.unread_proactive_count,
                updated.ui_unread_proactive_count,
                updated.last_user_activity_at,
                updated.last_dream_at,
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
            "role_contract": "role_contract_json",
            "avatar_media_id": "avatar_media_id",
            "trigger_config": "trigger_config_json",
            "heartbeat_config": "heartbeat_config_json",
            "dream_config": "dream_config_json",
            "state_config": "state_config_json",
            "player_assist_config": "player_assist_config_json",
            "image_gen_config": "image_gen_config_json",
            "compact_ratio": "compact_ratio",
            "compact_max_tokens": "compact_max_tokens",
            "retain_director_notes": "retain_director_notes",
            "use_pinned_system_prompts": "use_pinned_system_prompts",
            "style_preset_mode": "style_preset_mode",
            "style_preset_id": "style_preset_id",
            "style_preset_overrides": "style_preset_overrides_json",
            "frozen_preset_fingerprint": "frozen_preset_fingerprint",
            "turns_since_back": "turns_since_back",
            "next_back_threshold": "next_back_threshold",
            "unread_proactive_count": "unread_proactive_count",
            "ui_unread_proactive_count": "ui_unread_proactive_count",
            "last_user_activity_at": "last_user_activity_at",
            "last_dream_at": "last_dream_at",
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
            if key in (
                "trigger_config",
                "heartbeat_config",
                "dream_config",
                "state_config",
                "player_assist_config",
                "image_gen_config",
                "style_preset_overrides",
                "role_contract",
            ):
                dumped = val.model_dump() if hasattr(val, "model_dump") else val
                values.append(_json_dumps(dumped))
            elif key in ("retain_director_notes", "use_pinned_system_prompts", "prefix_dirty"):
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

    async def save_frozen_system_prompt(
        self,
        card_id: str,
        prompt: str,
        *,
        preset_fingerprint: str | None = None,
    ) -> CardRecord | None:
        """刷新 Frozen System Prompt 快照与预设前区指纹并递增版本号，同时清除 prefix_dirty。"""
        ts = now_ts()
        if preset_fingerprint is not None:
            await self.db.execute_write(
                """
                UPDATE cards
                SET frozen_system_prompt = ?,
                    frozen_preset_fingerprint = ?,
                    frozen_prompt_version = frozen_prompt_version + 1,
                    prefix_dirty = 0,
                    updated_at = ?
                WHERE id = ?
                """,
                (prompt, preset_fingerprint, ts, card_id),
            )
        else:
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
        """记录用户活跃时间并同时清零熔断计数与 UI 未读红点计数。"""
        activity_ts = ts if ts is not None else now_ts()
        await self.db.execute_write(
            """
            UPDATE cards
            SET last_user_activity_at = ?,
                unread_proactive_count = 0,
                ui_unread_proactive_count = 0,
                updated_at = ?
            WHERE id = ?
            """,
            (activity_ts, now_ts(), card_id),
        )

    async def increment_unread_proactive(self, card_id: str) -> None:
        """递增连续未读主动消息计数（防刷屏熔断计数与 UI 红点计数同步递增）。"""
        await self.db.execute_write(
            """
            UPDATE cards
            SET unread_proactive_count = unread_proactive_count + 1,
                ui_unread_proactive_count = ui_unread_proactive_count + 1,
                updated_at = ?
            WHERE id = ?
            """,
            (now_ts(), card_id),
        )

    async def mark_card_ui_read(self, card_id: str) -> tuple[CardRecord | None, bool]:
        """仅清除前端 UI 未读红点计数，严格保留 unread_proactive_count 用于后台心跳熔断。"""
        cursor = await self.db.execute_write(
            """
            UPDATE cards
            SET ui_unread_proactive_count = 0,
                updated_at = ?
            WHERE id = ? AND ui_unread_proactive_count > 0
            """,
            (now_ts(), card_id),
        )
        card = await self.get_card(card_id)
        return card, cursor.rowcount > 0

    async def get_default_compact_ratio(self) -> float:
        """获取全局默认上下文压缩比例（默认 0.90）。"""
        raw = await self.get_app_setting("default_compact_ratio")
        if isinstance(raw, (int, float)) and 0.0 < float(raw) <= 1.0:
            return float(raw)
        return 0.90

    async def resolve_effective_compact_ratio(self, card: CardRecord) -> float:
        """解析单卡实际生效的压缩比例：单卡非空则用单卡值，否则继承全局默认。"""
        if card.compact_ratio is not None and 0.0 < float(card.compact_ratio) <= 1.0:
            return float(card.compact_ratio)
        return await self.get_default_compact_ratio()

    async def delete_card(self, card_id: str) -> bool:
        """删除角色卡及其级联数据（含 FTS5 索引、单卡模型槽位覆写、画廊关联解绑与同步事件）。"""
        cursor = await self.db.execute_write("DELETE FROM cards WHERE id = ?", (card_id,))
        await self.clear_card_fts_docs(card_id)
        await self.db.execute_write("DELETE FROM model_slots WHERE scope_id = ?", (card_id,))
        await self.db.execute_write("DELETE FROM sync_events WHERE card_id = ?", (card_id,))
        await self.db.execute_write("UPDATE st_card_gallery SET card_id = NULL WHERE card_id = ?", (card_id,))
        return cursor.rowcount > 0

    # =========================================================================
    # 5. Turns
    # =========================================================================

    @staticmethod
    def _row_to_turn(row: aiosqlite.Row) -> TurnRecord:
        keys = row.keys()
        api_type_main = row["api_type_used_main"] if "api_type_used_main" in keys else None
        raw_state_patches = (
            _json_loads(row["state_patches_json"], [])
            if "state_patches_json" in keys
            else []
        )
        state_patches = raw_state_patches if isinstance(raw_state_patches, list) else []
        raw_variants = (
            _json_loads(row["variants_json"], [])
            if "variants_json" in keys
            else []
        )
        variants = (
            [dict(item) for item in raw_variants if isinstance(item, dict)]
            if isinstance(raw_variants, list)
            else []
        )
        active_variant_index = (
            int(row["active_variant_index"])
            if "active_variant_index" in keys and row["active_variant_index"] is not None
            else 0
        )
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
            api_type_used_main=api_type_main,
            model_used_back=row["model_used_back"],
            usage=_json_loads(row["usage_json"], {}),
            state_patches=state_patches,
            role_snapshot=_json_loads(row["role_snapshot_json"], None),
            variants=variants,
            active_variant_index=active_variant_index,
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
        """仅完成的轮次可作为剧情历史；中断与失败记录仅供界面查阅。"""
        rows = await self.db.fetchall(
            """
            SELECT * FROM turns
            WHERE card_id = ? AND is_compacted = 0 AND status = 'completed'
            ORDER BY turn_index ASC
            """,
            (card_id,),
        )
        return [self._row_to_turn(r) for r in rows]

    async def list_all_turns(self, card_id: str) -> list[TurnRecord]:
        """按 turn_index 升序返回指定角色卡全部历史对话轮次（供导出与搜索使用）。"""
        rows = await self.db.fetchall(
            """
            SELECT * FROM turns
            WHERE card_id = ?
            ORDER BY turn_index ASC
            """,
            (card_id,),
        )
        return [self._row_to_turn(r) for r in rows]

    async def search_turns(
        self,
        card_id: str,
        query: str,
        *,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        """在指定角色卡全部对话轮次中按关键词大小写不敏感检索用户发言与角色回复文本。"""
        needle = (query or "").strip().lower()
        if not needle:
            return []
        safe_limit = max(1, min(200, int(limit)))
        turns = await self.list_all_turns(card_id)
        matches: list[dict[str, Any]] = []

        def _extract_text(blocks: list[dict[str, Any]] | None) -> str:
            if not blocks:
                return ""
            parts: list[str] = []
            for b in blocks:
                if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str):
                    txt = b["text"].strip()
                    if txt:
                        parts.append(txt)
            return "\n".join(parts)

        def _make_snippet(text: str, pos: int, needle_len: int) -> str:
            start = max(0, pos - 48)
            end = min(len(text), pos + needle_len + 96)
            prefix = "…" if start > 0 else ""
            suffix = "…" if end < len(text) else ""
            return f"{prefix}{text[start:end].replace(chr(10), ' ')}{suffix}"

        # 最新轮次优先返回，方便回查近期剧情
        for turn in reversed(turns):
            user_text = _extract_text(turn.user_content)
            assistant_text = _extract_text(turn.assistant_content)
            user_pos = user_text.lower().find(needle) if user_text else -1
            asst_pos = assistant_text.lower().find(needle) if assistant_text else -1
            if user_pos < 0 and asst_pos < 0:
                continue

            if asst_pos >= 0:
                role = "assistant"
                snippet = _make_snippet(assistant_text, asst_pos, len(needle))
            else:
                role = "user"
                snippet = _make_snippet(user_text, user_pos, len(needle))

            matches.append(
                {
                    "turn_id": turn.id,
                    "turn_index": turn.turn_index,
                    "origin": turn.origin,
                    "role": role,
                    "snippet": snippet,
                    "user_preview": user_text[:180],
                    "assistant_preview": assistant_text[:240],
                    "created_at": turn.created_at,
                }
            )
            if len(matches) >= safe_limit:
                break

        return matches

    async def has_user_turn(self, card_id: str) -> bool:
        """判断角色卡是否已有至少一轮用户主动发起的对话（不含开场白与系统主动消息）。"""
        row = await self.db.fetchone(
            "SELECT 1 FROM turns WHERE card_id = ? AND origin = 'user' LIMIT 1",
            (card_id,),
        )
        return row is not None

    async def create_turn(self, turn: TurnRecord) -> TurnRecord:
        """写入一条新的对话轮次记录。"""
        await self.db.execute_write(
            """
            INSERT INTO turns (
                id, card_id, turn_index, origin, user_content,
                director_tier, director_note, assistant_content, tool_trace_json,
                pre_turn_commit, post_back_commit, post_turn_commit,
                status, is_compacted, model_used_main, api_type_used_main, model_used_back,
                usage_json, state_patches_json, role_snapshot_json,
                variants_json, active_variant_index, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                turn.api_type_used_main,
                turn.model_used_back,
                _json_dumps(turn.usage),
                _json_dumps(turn.state_patches),
                turn.role_snapshot.model_dump_json() if turn.role_snapshot else None,
                _json_dumps(turn.variants),
                int(turn.active_variant_index),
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
            "api_type_used_main": "api_type_used_main",
            "model_used_back": "model_used_back",
            "usage": "usage_json",
            "state_patches": "state_patches_json",
            "role_snapshot": "role_snapshot_json",
            "variants": "variants_json",
            "active_variant_index": "active_variant_index",
        }
        assignments: list[str] = []
        values: list[Any] = []
        for key, val in fields.items():
            if key not in column_map:
                raise ValueError(f"不支持的 turns 更新字段: {key}")
            col = column_map[key]
            if key == "role_snapshot":
                values.append(val.model_dump_json() if val is not None else None)
            elif key in ("user_content", "tool_trace", "usage", "state_patches", "variants"):
                values.append(_json_dumps(val))
            elif key == "assistant_content":
                values.append(_json_dumps(val) if val is not None else None)
            elif key == "is_compacted":
                values.append(1 if val else 0)
            elif key == "active_variant_index":
                values.append(int(val))
            else:
                values.append(val)
            assignments.append(f"{col} = ?")

        values.append(turn_id)
        await self.db.execute_write(
            f"UPDATE turns SET {', '.join(assignments)} WHERE id = ?",
            values,
        )
        return await self.get_turn(turn_id)

    async def store_turn_facts(self, turn: TurnRecord, facts: list[dict[str, Any]]) -> None:
        """仅存已校验的结构化事实和引文，记录提取时磁盘已经到达的轮次。调用方持卡锁。"""
        if not facts or turn.status != 'completed':
            return
        async with self.db.transaction() as conn:
            await conn.executemany(
                '''INSERT OR IGNORE INTO turn_memory_facts
                   (turn_id, source_commit, written_after, visibility, fact, record_json)
                   VALUES (?, ?, (SELECT max(turn_index) FROM turns WHERE card_id=?), ?, ?, ?)''',
                [(turn.id, turn.post_turn_commit, turn.card_id, f['visibility'], f['fact'], _json_dumps(f))
                 for f in facts],
            )

    async def verified_records(self, card_id: str, visibility: str, indices: set[int]) -> list[dict[str, Any]]:
        """只返回同卡、同侧且来源轮次仍有效的事实；不从 Markdown 反推可信内容。"""
        result: list[dict[str, Any]] = []
        ordered = sorted(indices)
        for i in range(0, len(ordered), 400):
            batch = ordered[i:i+400]
            marks = ','.join('?' for _ in batch)
            rows = await self.db.fetchall(
                f'''SELECT f.record_json FROM turns t JOIN turn_memory_facts f ON t.id=f.turn_id
                    WHERE t.card_id=? AND f.visibility=? AND t.post_turn_commit=f.source_commit
                    AND t.status='completed' AND t.turn_index IN ({marks}) ORDER BY t.turn_index, f.rowid''',
                [card_id, visibility, *batch],
            )
            result.extend(_json_loads(row['record_json'], {}) for row in rows)
        return result

    async def late_turn_facts(self, card_id: str, through: int) -> list[tuple[TurnRecord, list[dict[str, Any]]]]:
        """回档点之前发生、但回档点之后才提取的事实；只恢复仍属于同一版本的轮次。"""
        rows = await self.db.fetchall(
            '''SELECT t.*, json_group_array(json(f.record_json)) AS records
               FROM turns t JOIN turn_memory_facts f ON t.id=f.turn_id AND t.post_turn_commit=f.source_commit
               WHERE t.card_id=? AND t.status='completed' AND t.turn_index<=? AND f.written_after>=?
               GROUP BY t.id ORDER BY t.turn_index''',
            (card_id, through, through),
        )
        return [(self._row_to_turn(row), _json_loads(row['records'], [])) for row in rows]

    async def clear_turn_facts(self, turn_id: str) -> int:
        """清除指定轮次已提取的记忆事实记录（供多版本切换后重新提取当前激活版本事实使用）。"""
        cursor = await self.db.execute_write(
            "DELETE FROM turn_memory_facts WHERE turn_id = ?",
            (turn_id,),
        )
        return int(cursor.rowcount or 0)

    async def restart_turn(self, turn_id: str) -> None:
        """main_only 复用同一个 turn_id，也必须移除旧版本的证据。"""
        async with self.db.transaction() as conn:
            await conn.execute('DELETE FROM turn_memory_facts WHERE turn_id = ?', (turn_id,))
            await conn.execute("UPDATE turns SET status='running', role_snapshot_json=NULL WHERE id=?", (turn_id,))

    async def rebind_turn_facts_commit(
        self,
        turn_id: str,
        old_commit: str,
        new_commit: str,
    ) -> int:
        """当 state_only 仅重跑状态师更新 post_turn_commit 时，同步重绑该轮已提取记忆事实的 source_commit。"""
        if not old_commit or not new_commit or old_commit == new_commit:
            return 0
        cursor = await self.db.execute_write(
            "UPDATE turn_memory_facts SET source_commit = ? WHERE turn_id = ? AND source_commit = ?",
            (new_commit, turn_id, old_commit),
        )
        return int(cursor.rowcount or 0)

    async def delete_turn(self, turn_id: str) -> bool:
        """删除单条对话轮次（用于 full_turn 重生成）。"""
        cursor = await self.db.execute_write("DELETE FROM turns WHERE id = ?", (turn_id,))
        return cursor.rowcount > 0

    async def has_user_started_chat(self, card_id: str) -> bool:
        """判断指定角色卡是否已由玩家发出过正式对话（用于控制首聊前多开局切换与未首聊门控）。"""
        row = await self.db.fetchone(
            """
            SELECT 1 AS hit FROM turns
            WHERE card_id = ? AND (origin = 'user' OR turn_index > 1)
            LIMIT 1
            """,
            (card_id,),
        )
        return row is not None

    async def update_turn_greeting_content(
        self,
        turn_id: str,
        *,
        assistant_content: list[dict[str, Any]],
        role_snapshot: Any | None = None,
    ) -> TurnRecord | None:
        """在未首聊状态下切换开局时，原地更新第 1 轮开场白正文与角色快照。"""
        snapshot_json = (
            role_snapshot.model_dump_json()
            if role_snapshot is not None and hasattr(role_snapshot, "model_dump_json")
            else (_json_dumps(role_snapshot) if role_snapshot is not None else None)
        )
        await self.db.execute_write(
            """
            UPDATE turns
            SET assistant_content = ?, role_snapshot_json = ?
            WHERE id = ?
            """,
            (_json_dumps(assistant_content), snapshot_json, turn_id),
        )
        return await self.get_turn(turn_id)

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
            WHERE card_id = ? AND status = 'completed' AND turn_index >= ? AND turn_index <= ?
            """,
            (card_id, from_index, to_index),
        )
        return cursor.rowcount

    async def recover_stale_running_turns(self) -> int:
        """服务启动时将遗留的 running 僵尸对话轮次收敛为 aborted。"""
        cursor = await self.db.execute_write(
            "UPDATE turns SET status = 'aborted' WHERE status = 'running'"
        )
        return cursor.rowcount

    # =========================================================================
    # 6. Compactions
    # =========================================================================

    @staticmethod
    def _row_to_compaction(row: aiosqlite.Row) -> CompactionRecord:
        keys = row.keys()
        importance = (
            int(row["importance"])
            if "importance" in keys and row["importance"] is not None
            else 50
        )
        raw_variants = (
            _json_loads(row["variants_json"], {})
            if "variants_json" in keys
            else {}
        )
        variants = (
            {str(k): str(v) for k, v in raw_variants.items() if isinstance(v, str) and v.strip()}
            if isinstance(raw_variants, dict)
            else {}
        )
        return CompactionRecord(
            id=row["id"],
            card_id=row["card_id"],
            from_turn_index=row["from_turn_index"],
            to_turn_index=row["to_turn_index"],
            summary_text=row["summary_text"],
            token_estimate=row["token_estimate"],
            importance=max(1, min(100, importance)),
            variants=variants,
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
                    summary_text, token_estimate, importance, variants_json, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    compaction.id,
                    compaction.card_id,
                    compaction.from_turn_index,
                    compaction.to_turn_index,
                    compaction.summary_text,
                    compaction.token_estimate,
                    compaction.importance,
                    _json_dumps(compaction.variants),
                    compaction.created_at,
                ),
            )
            await conn.execute(
                """
                UPDATE turns SET is_compacted = 1
                WHERE card_id = ? AND status = 'completed' AND turn_index >= ? AND turn_index <= ?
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
        limit: int | None = None,
        offset: int = 0,
    ) -> list[ScheduledJobRecord]:
        """按条件过滤查询调度任务列表，支持可选分页。"""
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
        limit_sql = ""
        if limit is not None:
            safe_limit = max(1, min(1000, int(limit)))
            safe_offset = max(0, int(offset))
            limit_sql = " LIMIT ? OFFSET ?"
            params.extend([safe_limit, safe_offset])
        rows = await self.db.fetchall(
            f"SELECT * FROM scheduled_jobs {where} ORDER BY run_at ASC, updated_at DESC{limit_sql}",
            params,
        )
        return [self._row_to_job(r) for r in rows]

    async def claim_job_for_immediate_retry(
        self,
        job_id: str,
        *,
        new_payload: dict[str, Any] | None = None,
    ) -> ScheduledJobRecord | None:
        """原子抢占指定非运行态任务为 running（供立即重试使用，避免与轮询双跑）。"""
        ts = now_ts()
        async with self.db.transaction() as conn:
            async with conn.execute(
                """
                SELECT * FROM scheduled_jobs
                WHERE id = ? AND status IN ('failed', 'cancelled', 'pending')
                """,
                (job_id,),
            ) as cursor:
                row = await cursor.fetchone()
            if row is None:
                return None
            payload_val = (
                _json_dumps(new_payload)
                if new_payload is not None
                else row["payload_json"]
            )
            await conn.execute(
                """
                UPDATE scheduled_jobs
                SET status = 'running', run_at = ?, payload_json = ?, last_error = NULL, updated_at = ?
                WHERE id = ? AND status IN ('failed', 'cancelled', 'pending')
                """,
                (ts, payload_val, ts, job_id),
            )
            async with conn.execute(
                "SELECT * FROM scheduled_jobs WHERE id = ?",
                (job_id,),
            ) as verify_cur:
                updated_row = await verify_cur.fetchone()
            return self._row_to_job(updated_row) if updated_row else None

    async def prune_terminal_jobs(
        self,
        *,
        max_age_seconds: int = 30 * 86400,
        keep_recent: int = 500,
    ) -> int:
        """清理过期且超出保留窗口的终态调度任务，防止 scheduled_jobs 无限膨胀。"""
        cutoff = now_ts() - max(60, int(max_age_seconds))
        cursor = await self.db.execute_write(
            """
            DELETE FROM scheduled_jobs
            WHERE status IN ('done', 'cancelled', 'failed')
              AND updated_at < ?
              AND id NOT IN (
                  SELECT id FROM scheduled_jobs
                  WHERE status IN ('done', 'cancelled', 'failed')
                  ORDER BY updated_at DESC
                  LIMIT ?
              )
            """,
            (cutoff, max(0, int(keep_recent))),
        )
        return cursor.rowcount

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
        retain_turns_through: int = 0,
        generation: int = 0,
    ) -> int:
        """只取消失效任务。留存轮次尚未执行的记忆提取任务随分支更新代际。"""
        ts = now_ts()
        if job_types:
            placeholders = ",".join("?" for _ in job_types)
            async with self.db.transaction() as conn:
                if retain_turns_through > 0 and 'memory_extract' in job_types:
                    await conn.execute(
                        '''UPDATE scheduled_jobs SET payload_json=json_set(payload_json, '$.generation', ?)
                           WHERE card_id=? AND status='pending' AND job_type='memory_extract'
                           AND EXISTS (SELECT 1 FROM turns t WHERE t.card_id=scheduled_jobs.card_id
                               AND t.id=json_extract(scheduled_jobs.payload_json, '$.turn_id')
                               AND t.turn_index<=? AND t.status='completed'
                               AND t.post_turn_commit=json_extract(scheduled_jobs.payload_json, '$.source_commit'))''',
                        (generation, card_id, retain_turns_through),
                    )
                cursor = await conn.execute(
                    f'''UPDATE scheduled_jobs SET status = 'cancelled', updated_at = ?
                        WHERE card_id = ? AND status = 'pending' AND job_type IN ({placeholders})
                        AND NOT (? > 0 AND job_type='memory_extract' AND coalesce(json_extract(payload_json, '$.generation'), -1)=?)''',
                    [ts, card_id, *job_types, retain_turns_through, generation],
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

    async def cancel_job(self, job_id: str) -> ScheduledJobRecord | None:
        """取消单条待执行（pending）调度任务并置为 cancelled。"""
        ts = now_ts()
        async with self.db.transaction() as conn:
            cursor = await conn.execute(
                """
                UPDATE scheduled_jobs
                SET status = 'cancelled', updated_at = ?
                WHERE id = ? AND status = 'pending'
                """,
                (ts, job_id),
            )
            if cursor.rowcount <= 0:
                return None
            async with conn.execute(
                "SELECT * FROM scheduled_jobs WHERE id = ?",
                (job_id,),
            ) as cur:
                row = await cur.fetchone()
            return self._row_to_job(row) if row else None

    async def clear_finished_jobs(
        self,
        *,
        card_id: str | None = None,
        status: Literal["done", "cancelled", "failed"] | None = None,
    ) -> int:
        """清理终态调度任务历史记录（禁止删除 pending 与 running）。"""
        clauses: list[str] = []
        params: list[Any] = []
        if status is not None:
            clauses.append("status = ?")
            params.append(status)
        else:
            clauses.append("status IN ('done', 'cancelled', 'failed')")
        if card_id is not None:
            clauses.append("card_id = ?")
            params.append(card_id)
        where = " AND ".join(clauses)
        cursor = await self.db.execute_write(
            f"DELETE FROM scheduled_jobs WHERE {where}",
            params,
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

    async def delete_media_asset(self, media_id: str) -> tuple[MediaAssetRecord | None, list[str]]:
        """删除单条多媒体记录，并自动解除任何引用该媒体为头像或生图参考图的角色卡绑定。"""
        async with self.db.transaction() as conn:
            async with conn.execute("SELECT * FROM media_assets WHERE id = ?", (media_id,)) as cur:
                row = await cur.fetchone()
            if row is None:
                return None, []
            asset = self._row_to_media(row)
            ts_now = now_ts()
            affected_set: set[str] = set()
            async with conn.execute(
                "SELECT id FROM cards WHERE avatar_media_id = ?",
                (media_id,),
            ) as card_cur:
                affected_rows = await card_cur.fetchall()
            avatar_card_ids = [str(r["id"]) for r in affected_rows]
            if avatar_card_ids:
                await conn.execute(
                    "UPDATE cards SET avatar_media_id = NULL, updated_at = ? WHERE avatar_media_id = ?",
                    (ts_now, media_id),
                )
                affected_set.update(avatar_card_ids)

            async with conn.execute(
                "SELECT id, image_gen_config_json FROM cards WHERE instr(image_gen_config_json, ?) > 0",
                (media_id,),
            ) as ref_cur:
                ref_rows = await ref_cur.fetchall()
            for ref_row in ref_rows:
                raw_cfg = _json_loads(ref_row["image_gen_config_json"], {})
                if not isinstance(raw_cfg, dict):
                    continue
                if str(raw_cfg.get("reference_media_id") or "") != media_id:
                    continue
                updated_cfg = dict(raw_cfg)
                updated_cfg["reference_media_id"] = None
                if updated_cfg.get("reference_image_source") == "media":
                    updated_cfg["reference_image_source"] = "none"
                validated_cfg = ImageGenConfig.model_validate(updated_cfg)
                cid = str(ref_row["id"])
                await conn.execute(
                    "UPDATE cards SET image_gen_config_json = ?, updated_at = ? WHERE id = ?",
                    (_json_dumps(validated_cfg.model_dump()), ts_now, cid),
                )
                affected_set.add(cid)

            await conn.execute("DELETE FROM media_assets WHERE id = ?", (media_id,))
            return asset, sorted(affected_set)

    async def list_media_assets(
        self,
        *,
        card_id: str | None = None,
        status: str | None = None,
        source: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> list[MediaAssetRecord]:
        """按条件查询多媒体资产列表（按 created_at DESC 倒序，支持分页与来源过滤）。"""
        clauses: list[str] = []
        params: list[Any] = []
        if card_id is not None:
            clauses.append("card_id = ?")
            params.append(card_id)
        if status is not None:
            clauses.append("status = ?")
            params.append(status)
        if source == "generated":
            clauses.append("prompt_used IS NOT NULL AND TRIM(prompt_used) != ''")
        elif source == "uploaded":
            clauses.append("(prompt_used IS NULL OR TRIM(prompt_used) = '')")
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        safe_limit = max(1, min(500, int(limit)))
        safe_offset = max(0, int(offset))
        params.extend([safe_limit, safe_offset])
        rows = await self.db.fetchall(
            f"SELECT * FROM media_assets {where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
            params,
        )
        return [self._row_to_media(r) for r in rows]

    async def count_media_assets(
        self,
        *,
        card_id: str | None = None,
        status: str | None = None,
        source: str | None = None,
    ) -> int:
        """按条件统计多媒体资产总数。"""
        clauses: list[str] = []
        params: list[Any] = []
        if card_id is not None:
            clauses.append("card_id = ?")
            params.append(card_id)
        if status is not None:
            clauses.append("status = ?")
            params.append(status)
        if source == "generated":
            clauses.append("prompt_used IS NOT NULL AND TRIM(prompt_used) != ''")
        elif source == "uploaded":
            clauses.append("(prompt_used IS NULL OR TRIM(prompt_used) = '')")
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        row = await self.db.fetchone(
            f"SELECT COUNT(*) AS cnt FROM media_assets {where}",
            params,
        )
        return int(row["cnt"]) if row else 0

    async def update_media_asset(
        self,
        media_id: str,
        *,
        status: str | None = None,
        rel_path: str | None = None,
        mime_type: str | None = None,
        turn_id: str | None = None,
    ) -> MediaAssetRecord | None:
        """更新多媒体资产状态、落盘路径或关联轮次。"""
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
        if turn_id is not None:
            assignments.append("turn_id = ?")
            values.append(turn_id)
        if not assignments:
            return await self.get_media_asset(media_id)
        values.append(media_id)
        await self.db.execute_write(
            f"UPDATE media_assets SET {', '.join(assignments)} WHERE id = ?",
            values,
        )
        return await self.get_media_asset(media_id)

    async def fail_stale_pending_media(self) -> list[MediaAssetRecord]:
        """服务重启时将遗留的 pending 僵尸媒体资产置为 failed 并返回受影响列表。"""
        async with self.db.transaction() as conn:
            async with conn.execute(
                "SELECT * FROM media_assets WHERE status = 'pending'"
            ) as cursor:
                rows = list(await cursor.fetchall())
            if not rows:
                return []
            await conn.execute(
                "UPDATE media_assets SET status = 'failed' WHERE status = 'pending'"
            )
            return [
                self._row_to_media(r).model_copy(update={"status": "failed"})
                for r in rows
            ]

    async def fail_media_for_rewound_turns(
        self,
        card_id: str,
        target_turn_index: int,
    ) -> list[MediaAssetRecord]:
        """在 Rewind 前将属于被回退轮次的未完成生图资产标记为 failed，避免幽灵回填与冷却污染。"""
        async with self.db.transaction() as conn:
            async with conn.execute(
                """
                SELECT m.* FROM media_assets m
                INNER JOIN turns t ON t.id = m.turn_id
                WHERE m.card_id = ? AND t.turn_index > ? AND m.status = 'pending'
                """,
                (card_id, target_turn_index),
            ) as cursor:
                rows = list(await cursor.fetchall())
            if not rows:
                return []
            ids = [str(r["id"]) for r in rows]
            placeholders = ",".join("?" for _ in ids)
            await conn.execute(
                f"UPDATE media_assets SET status = 'failed' WHERE id IN ({placeholders})",
                ids,
            )
            return [
                self._row_to_media(r).model_copy(update={"status": "failed"})
                for r in rows
            ]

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
        """统计某时间戳之后该卡新增的有效已完成对话轮次数（用于生图轮次冷却判断）。"""
        row = await self.db.fetchone(
            """
            SELECT COUNT(*) AS cnt FROM turns
            WHERE card_id = ? AND created_at > ? AND status = 'completed'
            """,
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

    async def public_worldbook(self, card_id: str, paths: set[str]) -> dict[str, FtsDocHit]:
        """按路径核对本卡已经公开的快照，只读前台作用域。"""
        ordered = sorted(paths)
        hits: dict[str, FtsDocHit] = {}
        for i in range(0, len(ordered), 400):
            batch = ordered[i : i + 400]
            placeholders = ','.join('?' for _ in batch)
            rows = await self.db.fetchall(
                f"SELECT * FROM fts_docs WHERE card_id = ? AND scope = 'main_worldbook' AND rel_path IN ({placeholders})",
                [card_id, *batch],
            )
            for row in rows:
                hits[row["rel_path"]] = FtsDocHit.model_validate(dict(row))
        return hits

    async def search_fts_docs(
        self,
        card_id: str,
        query: str,
        *,
        scopes: list[FtsScope] | None = None,
        limit: int = 8,
        entity_only: bool = False,
    ) -> list[FtsDocHit]:
        """三阶混合检索世界书与记忆：显式标题/关键词反向精准命中 -> FTS5 trigram BM25 -> 短词 LIKE 兜底。

        当 entity_only=True 时，仅执行第 1 阶显式标题与关键词反向精准匹配，
        彻底避免正文 3-gram 模糊撞词与短词 LIKE 扫描污染前台世界书召回。
        """
        if limit <= 0:
            return []

        query_stripped = query.strip()
        raw_tokens = _QUERY_TOKEN_RE.findall(query_stripped)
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

        # 第 1 阶：显式 title / keywords 反向精准命中（解决连续中文句中二字人名/地名被 3-gram 漏检的问题）
        query_lower = query_stripped.lower()
        meta_rows = await self.db.fetchall(
            f"""
            SELECT scope, rel_path, title, keywords
            FROM fts_docs
            WHERE card_id = ? {scope_clause}
            """,
            [card_id, *scope_params],
        )
        ranked_entity_matches: list[tuple[tuple[int, int, int, str, str], tuple[str, str], int]] = []
        for mrow in meta_rows:
            title_val = str(mrow["title"] or "")
            keywords_val = str(mrow["keywords"] or "")
            terms = _extract_doc_entity_terms(title_val, keywords_val)
            if not terms:
                continue
            matched_terms = [t for t in terms if _entity_term_matches_query(t, query_lower)]
            if not matched_terms:
                continue
            clean_title = title_val.strip().strip("\"'`")
            title_exact_hit = 1 if (len(clean_title) >= 2 and _entity_term_matches_query(clean_title, query_lower)) else 0
            max_matched_len = max(len(t) for t in matched_terms)
            matched_count = len(matched_terms)
            scope_str = str(mrow["scope"])
            rel_path_str = str(mrow["rel_path"])
            sort_key = (-title_exact_hit, -max_matched_len, -matched_count, scope_str, rel_path_str)
            ranked_entity_matches.append((sort_key, (scope_str, rel_path_str), max_matched_len))

        if ranked_entity_matches:
            ranked_entity_matches.sort(key=lambda item: item[0])
            top_entity_matches = ranked_entity_matches[:limit]
            pair_clauses: list[str] = []
            pair_params: list[Any] = [card_id]
            for _, (sc, rp), _ in top_entity_matches:
                pair_clauses.append("(scope = ? AND rel_path = ?)")
                pair_params.extend([sc, rp])
            full_rows = await self.db.fetchall(
                f"""
                SELECT card_id, scope, rel_path, title, keywords, content
                FROM fts_docs
                WHERE card_id = ? AND ({' OR '.join(pair_clauses)})
                """,
                pair_params,
            )
            full_by_key = {(str(r["scope"]), str(r["rel_path"])): r for r in full_rows}
            for _, key, max_len in top_entity_matches:
                row = full_by_key.get(key)
                if row is None or key in seen_keys:
                    continue
                seen_keys.add(key)
                hits.append(
                    FtsDocHit(
                        card_id=row["card_id"],
                        scope=row["scope"],
                        rel_path=row["rel_path"],
                        title=row["title"],
                        keywords=row["keywords"],
                        content=row["content"],
                        score=float(-1000.0 - max_len),
                        entity_match=True,
                    )
                )

        if entity_only:
            return hits

        # 第 2 阶：使用 FTS5 trigram 索引进行高速模糊召回（按 BM25 排序）
        if len(hits) < limit and trigram_tokens:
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
                    if len(hits) >= limit:
                        break

        # 第 3 阶：对长度 < 3 的独立短词（如 1-2 字正文词）或长词无命中时，降级到精确子串扫描兜底
        short_tokens = [tok for tok in raw_tokens if 1 <= len(tok) < 3]
        if scopes == ["main_worldbook"]:
            # 实体关键词已精确检索；普通代词/语气词不能通过正文 LIKE 占满人物名额。
            short_tokens = [t for t in short_tokens if len(t) >= 2 and not re.fullmatch(
                r"[我他她它你您谁那这][们的呢吗啊呀在是说好个里]?|然后|继续|什么|怎么|好吧|好的", t
            )]
        fallback_tokens = short_tokens if short_tokens else (trigram_tokens if not hits else [])
        if len(hits) < limit and fallback_tokens:
            like_clauses: list[str] = []
            like_params: list[Any] = []
            for tok in fallback_tokens[:8]:
                escaped = _escape_like(tok)
                pat = f"%{escaped}%"
                like_clauses.append(
                    "(title LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')"
                )
                like_params.extend([pat, pat, pat])
            rows = await self.db.fetchall(
                f"""
                SELECT card_id, scope, rel_path, title, keywords, content
                FROM fts_docs
                WHERE card_id = ? {scope_clause} AND ({' OR '.join(like_clauses)})
                LIMIT ?
                """,
                [card_id, *scope_params, *like_params, limit],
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
                    if len(hits) >= limit:
                        break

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
            SELECT e.*, t.state_patches_json AS active_patches FROM sync_events e
            LEFT JOIN turns t ON e.event_type = 'state_updated' AND e.card_id = t.card_id
                AND t.id = json_extract(e.payload_json, '$.turn_id') AND t.status = 'completed'
            WHERE e.seq_id > ?
            ORDER BY e.seq_id ASC
            LIMIT ?
            """,
            (after_seq, limit),
        )
        events = []
        for row in rows:
            event_type = row['event_type']
            payload = _json_loads(row['payload_json'], {})
            if event_type == 'state_updated' and payload.get('turn_id'):
                patches = _json_loads(row['active_patches'], [])
                visible = [p for p in patches if not p.get('hidden')]
                if row['active_patches'] is None or payload.get('visible_patches', []) != visible:
                    # 保留同步序号、禁止离线设备回放已回档或同 ID 重生成前的旧数值。
                    event_type = 'turn_updated'
                    payload = {'card_id': row['card_id'], 'superseded': True}
            events.append(SyncEventRecord(
                seq_id=row['seq_id'], card_id=row['card_id'], event_type=event_type,
                payload=payload, created_at=row['created_at'],
            ))
        return events

    async def get_latest_sync_seq(self) -> int:
        """获取当前 sync_events 表最新 seq_id。"""
        row = await self.db.fetchone("SELECT COALESCE(MAX(seq_id), 0) AS max_seq FROM sync_events")
        return int(row["max_seq"]) if row else 0

    async def get_or_create_sync_epoch(self) -> str:
        """获取或初始化当前数据库同步纪元标识，用于前端识别清库或备份还原。"""
        existing = await self.get_app_setting("sync_epoch")
        if isinstance(existing, str) and existing.strip():
            return existing.strip()
        epoch = uuid.uuid4().hex
        await self.set_app_setting("sync_epoch", epoch)
        return epoch

    async def rotate_sync_epoch(self) -> str:
        """主动轮换数据库同步纪元（用于全量备份还原后强制所有在线端刷新本地缓存）。"""
        epoch = uuid.uuid4().hex
        await self.set_app_setting("sync_epoch", epoch)
        return epoch

    async def get_usage_stats(
        self,
        *,
        days: int = 30,
        card_id: str | None = None,
    ) -> dict[str, Any]:
        """汇总指定时间窗口内的 Token 消耗、缓存命中率与估算费用（按全局、角色卡、日期与模型多维聚合）。"""
        import datetime

        clauses: list[str] = ["t.status = 'completed'"]
        params: list[Any] = []
        if days > 0:
            cutoff = now_ts() - int(days) * 86400
            clauses.append("t.created_at >= ?")
            params.append(cutoff)
        if card_id:
            clauses.append("t.card_id = ?")
            params.append(card_id)
        where = " AND ".join(clauses)
        rows = await self.db.fetchall(
            f"""
            SELECT t.card_id, c.name AS card_name, t.model_used_main, t.model_used_back,
                   t.usage_json, t.created_at
            FROM turns t
            LEFT JOIN cards c ON c.id = t.card_id
            WHERE {where}
            ORDER BY t.created_at ASC
            """,
            params,
        )

        def _num(val: Any) -> float:
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                return float(val)
            return 0.0

        def _int(val: Any) -> int:
            return int(round(_num(val)))

        total_turns = 0
        total_input = 0
        total_output = 0
        total_cache_read = 0
        total_cache_write = 0
        total_reasoning = 0
        total_tokens = 0
        total_cost = 0.0

        by_card: dict[str, dict[str, Any]] = {}
        by_day: dict[str, dict[str, Any]] = {}
        by_model: dict[str, dict[str, Any]] = {}

        for row in rows:
            usage = _json_loads(row["usage_json"], {})
            if not isinstance(usage, dict):
                usage = {}
            inp = _int(usage.get("input"))
            out = _int(usage.get("output"))
            cread = _int(usage.get("cache_read"))
            cwrite = _int(usage.get("cache_write"))
            reas = _int(usage.get("reasoning"))
            tot = _int(usage.get("total_tokens")) or (inp + out + cread + cwrite + reas)
            cost = _num(usage.get("cost"))

            total_turns += 1
            total_input += inp
            total_output += out
            total_cache_read += cread
            total_cache_write += cwrite
            total_reasoning += reas
            total_tokens += tot
            total_cost += cost

            cid = str(row["card_id"])
            cname = str(row["card_name"] or cid)
            c_bucket = by_card.setdefault(
                cid,
                {
                    "card_id": cid,
                    "card_name": cname,
                    "turns": 0,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cache_read_tokens": 0,
                    "total_tokens": 0,
                    "total_cost_usd": 0.0,
                },
            )
            c_bucket["turns"] += 1
            c_bucket["input_tokens"] += inp
            c_bucket["output_tokens"] += out
            c_bucket["cache_read_tokens"] += cread
            c_bucket["total_tokens"] += tot
            c_bucket["total_cost_usd"] = round(c_bucket["total_cost_usd"] + cost, 6)

            ts_val = int(row["created_at"] or 0)
            date_key = (
                datetime.datetime.fromtimestamp(ts_val).strftime("%Y-%m-%d")
                if ts_val > 0
                else "unknown"
            )
            d_bucket = by_day.setdefault(
                date_key,
                {
                    "date": date_key,
                    "turns": 0,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cache_read_tokens": 0,
                    "total_tokens": 0,
                    "total_cost_usd": 0.0,
                },
            )
            d_bucket["turns"] += 1
            d_bucket["input_tokens"] += inp
            d_bucket["output_tokens"] += out
            d_bucket["cache_read_tokens"] += cread
            d_bucket["total_tokens"] += tot
            d_bucket["total_cost_usd"] = round(d_bucket["total_cost_usd"] + cost, 6)

            # 按模型细分（若 usage 含 main/back 明细则分别记账，否则归入主模型）
            has_split = False
            for agent_key, model_col in (("main", "model_used_main"), ("back", "model_used_back")):
                sub = usage.get(agent_key)
                mid = str(row[model_col] or "").strip()
                if isinstance(sub, dict) and mid:
                    has_split = True
                    s_inp = _int(sub.get("input"))
                    s_out = _int(sub.get("output"))
                    s_cr = _int(sub.get("cache_read"))
                    s_tot = _int(sub.get("total_tokens")) or (s_inp + s_out + s_cr)
                    s_cost = _num(sub.get("cost"))
                    m_bucket = by_model.setdefault(
                        mid,
                        {"model_id": mid, "turns": 0, "total_tokens": 0, "total_cost_usd": 0.0},
                    )
                    m_bucket["turns"] += 1
                    m_bucket["total_tokens"] += s_tot
                    m_bucket["total_cost_usd"] = round(m_bucket["total_cost_usd"] + s_cost, 6)
            if not has_split:
                mid = str(row["model_used_main"] or "unknown").strip() or "unknown"
                m_bucket = by_model.setdefault(
                    mid,
                    {"model_id": mid, "turns": 0, "total_tokens": 0, "total_cost_usd": 0.0},
                )
                m_bucket["turns"] += 1
                m_bucket["total_tokens"] += tot
                m_bucket["total_cost_usd"] = round(m_bucket["total_cost_usd"] + cost, 6)

        denom = total_input + total_cache_read
        cache_hit_rate = round(total_cache_read / denom, 4) if denom > 0 else 0.0

        return {
            "days": int(days),
            "card_id": card_id,
            "summary": {
                "total_turns": total_turns,
                "input_tokens": total_input,
                "output_tokens": total_output,
                "cache_read_tokens": total_cache_read,
                "cache_write_tokens": total_cache_write,
                "reasoning_tokens": total_reasoning,
                "total_tokens": total_tokens,
                "total_cost_usd": round(total_cost, 6),
                "cache_hit_rate": cache_hit_rate,
            },
            "by_card": sorted(by_card.values(), key=lambda x: x["total_tokens"], reverse=True),
            "by_day": sorted(by_day.values(), key=lambda x: x["date"]),
            "by_model": sorted(by_model.values(), key=lambda x: x["total_tokens"], reverse=True),
        }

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

    async def get_fts_recall_max_tokens(self, *, default: int = 3600) -> int:
        """读取持久化世界书被动召回 Token 预算，未配置或越界时回退默认值。"""
        saved = await self.get_app_setting("fts_recall_max_tokens")
        if isinstance(saved, int) and not isinstance(saved, bool) and 800 <= saved <= 12000:
            return saved
        return int(default)

    # =========================================================================
    # 11.5 Style Presets（酒馆文风预设库与全局/单卡解析）
    # =========================================================================

    @staticmethod
    def _row_to_style_preset(row: aiosqlite.Row) -> StylePresetRecord:
        raw_prompts = _json_loads(row["prompts_json"], [])
        raw_groups = _json_loads(row["ui_groups_json"], [])
        raw_lite = _json_loads(row["lite_ids_json"], [])
        raw_sampling = _json_loads(row["sampling_json"], {})
        raw_regex = _json_loads(row["regex_rules_json"], [])
        raw_policy = _json_loads(row["policy_json"], {})
        raw_report = _json_loads(row["import_report_json"], {})
        return StylePresetRecord(
            id=row["id"],
            name=row["name"],
            description=row["description"] or "",
            source_format=(
                row["source_format"]
                if row["source_format"] in ("sillytavern_oai", "native")
                else "sillytavern_oai"
            ),
            prompts=[
                StylePresetPromptItem.model_validate(item)
                for item in raw_prompts
                if isinstance(item, dict)
            ],
            ui_groups=[
                StylePresetUIGroup.model_validate(g)
                for g in raw_groups
                if isinstance(g, dict)
            ],
            lite_identifiers=[str(x) for x in raw_lite if isinstance(x, str)],
            sampling=StylePresetSampling.model_validate(
                raw_sampling if isinstance(raw_sampling, dict) else {}
            ),
            regex_rules=[
                StylePresetRegexRule.model_validate(r)
                for r in raw_regex
                if isinstance(r, dict)
            ],
            policy=StylePresetPolicy.model_validate(
                raw_policy if isinstance(raw_policy, dict) else {}
            ),
            import_report=raw_report if isinstance(raw_report, dict) else {},
            created_at=int(row["created_at"] or 0),
            updated_at=int(row["updated_at"] or 0),
        )

    async def list_style_presets(self) -> list[StylePresetRecord]:
        """按最近更新时间倒序列出全部已导入或创建的文风预设。"""
        rows = await self.db.fetchall(
            "SELECT * FROM style_presets ORDER BY updated_at DESC, id ASC"
        )
        return [self._row_to_style_preset(r) for r in rows]

    async def get_style_preset(self, preset_id: str) -> StylePresetRecord | None:
        """按 ID 查询单个文风预设。"""
        pid = (preset_id or "").strip()
        if not pid:
            return None
        row = await self.db.fetchone(
            "SELECT * FROM style_presets WHERE id = ?",
            (pid,),
        )
        return self._row_to_style_preset(row) if row else None

    async def upsert_style_preset(self, preset: StylePresetRecord) -> StylePresetRecord:
        """新增或更新文风预设记录。"""
        ts = now_ts()
        pid = (preset.id or "").strip() or new_uuid7()
        created = preset.created_at if preset.created_at > 0 else ts
        updated = preset.model_copy(update={"id": pid, "created_at": created, "updated_at": ts})
        await self.db.execute_write(
            """
            INSERT INTO style_presets (
                id, name, description, source_format, prompts_json, ui_groups_json,
                lite_ids_json, sampling_json, regex_rules_json, policy_json,
                import_report_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                description = excluded.description,
                source_format = excluded.source_format,
                prompts_json = excluded.prompts_json,
                ui_groups_json = excluded.ui_groups_json,
                lite_ids_json = excluded.lite_ids_json,
                sampling_json = excluded.sampling_json,
                regex_rules_json = excluded.regex_rules_json,
                policy_json = excluded.policy_json,
                import_report_json = excluded.import_report_json,
                updated_at = excluded.updated_at
            """,
            (
                updated.id,
                updated.name,
                updated.description,
                updated.source_format,
                _json_dumps([p.model_dump() for p in updated.prompts]),
                _json_dumps([g.model_dump() for g in updated.ui_groups]),
                _json_dumps(updated.lite_identifiers),
                _json_dumps(updated.sampling.model_dump()),
                _json_dumps([r.model_dump() for r in updated.regex_rules]),
                _json_dumps(updated.policy.model_dump()),
                _json_dumps(updated.import_report),
                updated.created_at,
                updated.updated_at,
            ),
        )
        return updated

    async def delete_style_preset(self, preset_id: str) -> bool:
        """删除文风预设，并同步清理关联卡片引用与全局默认配置。"""
        pid = (preset_id or "").strip()
        if not pid:
            return False
        ts = now_ts()
        async with self.db.transaction() as conn:
            cursor = await conn.execute("DELETE FROM style_presets WHERE id = ?", (pid,))
            if cursor.rowcount <= 0:
                return False
            await conn.execute(
                """
                UPDATE cards
                SET style_preset_mode = 'inherit',
                    style_preset_id = NULL,
                    style_preset_overrides_json = '{}',
                    frozen_system_prompt = NULL,
                    frozen_preset_fingerprint = '',
                    prefix_dirty = 1,
                    updated_at = ?
                WHERE style_preset_id = ?
                """,
                (ts, pid),
            )
            async with conn.execute(
                "SELECT value_json FROM app_settings WHERE key = 'default_style_preset_id'"
            ) as cur:
                row = await cur.fetchone()
            if row is not None:
                try:
                    cur_default = json.loads(row["value_json"])
                except (TypeError, json.JSONDecodeError):
                    cur_default = None
                if cur_default == pid:
                    await conn.execute(
                        """
                        INSERT INTO app_settings (key, value_json, updated_at)
                        VALUES ('default_style_preset_id', 'null', ?)
                        ON CONFLICT(key) DO UPDATE SET
                            value_json = excluded.value_json,
                            updated_at = excluded.updated_at
                        """,
                        (ts,),
                    )
                    await conn.execute(
                        """
                        UPDATE cards
                        SET frozen_system_prompt = NULL,
                            frozen_preset_fingerprint = '',
                            prefix_dirty = 1,
                            updated_at = ?
                        WHERE style_preset_mode = 'inherit'
                        """,
                        (ts,),
                    )
        return True

    async def get_default_style_preset_id(self) -> str | None:
        """获取全局默认文风预设 ID（未配置返回 None）。"""
        val = await self.get_app_setting("default_style_preset_id")
        if isinstance(val, str) and val.strip():
            return val.strip()
        return None

    async def set_default_style_preset_id(self, preset_id: str | None) -> str | None:
        """设置或清空全局默认文风预设，并自动失效继承全局的卡片冻结前缀。"""
        cleaned = (preset_id or "").strip() or None
        await self.set_app_setting("default_style_preset_id", cleaned)
        await self.invalidate_cards_frozen_prompt_for_preset(inherit_only=True)
        return cleaned

    async def invalidate_cards_frozen_prompt_for_preset(
        self,
        preset_id: str | None = None,
        *,
        inherit_only: bool = False,
    ) -> int:
        """将受预设变更影响的卡片冻结前缀置空，确保下次请求按新前区重建并更新指纹。"""
        ts = now_ts()
        if inherit_only:
            cur = await self.db.execute_write(
                """
                UPDATE cards
                SET frozen_system_prompt = NULL,
                    frozen_preset_fingerprint = '',
                    prefix_dirty = 1,
                    updated_at = ?
                WHERE style_preset_mode = 'inherit'
                """,
                (ts,),
            )
            return int(cur.rowcount or 0)
        if preset_id:
            default_id = await self.get_default_style_preset_id()
            if default_id == preset_id:
                cur = await self.db.execute_write(
                    """
                    UPDATE cards
                    SET frozen_system_prompt = NULL,
                        frozen_preset_fingerprint = '',
                        prefix_dirty = 1,
                        updated_at = ?
                    WHERE style_preset_id = ? OR style_preset_mode = 'inherit'
                    """,
                    (ts, preset_id),
                )
            else:
                cur = await self.db.execute_write(
                    """
                    UPDATE cards
                    SET frozen_system_prompt = NULL,
                        frozen_preset_fingerprint = '',
                        prefix_dirty = 1,
                        updated_at = ?
                    WHERE style_preset_id = ?
                    """,
                    (ts, preset_id),
                )
            return int(cur.rowcount or 0)
        return 0

    async def resolve_effective_style_preset(
        self,
        card: CardRecord,
    ) -> StylePresetRecord | None:
        """解析指定角色卡最终生效的文风预设（含单卡局部覆写合并）；停用或缺失返回 None。"""
        if card.style_preset_mode == "off":
            return None
        target_id: str | None = None
        if card.style_preset_mode == "custom":
            target_id = card.style_preset_id
        else:
            target_id = await self.get_default_style_preset_id()
        if not target_id:
            return None
        base_preset = await self.get_style_preset(target_id)
        if base_preset is None:
            return None
        return apply_card_overrides_to_preset(base_preset, card.style_preset_overrides)

    # =========================================================================
    # 12. Architect Sessions & Draft Files（全局单活跃构建师草稿会话与虚拟文件表）
    # =========================================================================

    @staticmethod
    def _row_to_architect_session(row: aiosqlite.Row) -> ArchitectSessionRecord:
        keys = row.keys()
        raw_source = _json_loads(row["raw_source_json"], {})
        greetings = _json_loads(row["greetings_json"], [])
        messages = _json_loads(row["messages_json"], [])
        blueprint = _json_loads(row["blueprint_json"], {})
        pending_manual = (
            _json_loads(row["pending_manual_edits_json"], [])
            if "pending_manual_edits_json" in keys
            else []
        )
        raw_stage = int(row["stage"] or 1)
        clamped_stage = raw_stage if raw_stage in (1, 2, 3, 4) else 1
        return ArchitectSessionRecord(
            id=row["id"],
            mode=row["mode"],
            revision=row["revision"],
            target_card_id=row["target_card_id"],
            base_commit_sha=row["base_commit_sha"],
            stage=clamped_stage,  # type: ignore[arg-type]
            status=row["status"],
            model_id=row["model_id"],
            player_name=row["player_name"] if "player_name" in keys else None,
            gallery_item_id=row["gallery_item_id"] if "gallery_item_id" in keys else None,
            raw_source=raw_source if isinstance(raw_source, dict) else {},
            avatar_temp_path=row["avatar_temp_path"],
            greetings=greetings if isinstance(greetings, list) else [],
            selected_greeting=row["selected_greeting"],
            messages=messages if isinstance(messages, list) else [],
            blueprint=blueprint if isinstance(blueprint, dict) else {},
            pending_manual_edits=pending_manual if isinstance(pending_manual, list) else [],
            has_dirty_changes=bool(row["has_dirty_changes"]),
            updated_at=row["updated_at"],
        )

    @staticmethod
    def _row_to_architect_draft_file(row: aiosqlite.Row) -> ArchitectDraftFileRecord:
        return ArchitectDraftFileRecord(
            session_id=row["session_id"],
            rel_path=row["rel_path"],
            base_content=row["base_content"],
            draft_content=row["draft_content"],
            source_type=row["source_type"],
            review_status=row["review_status"],
            is_locked=bool(row["is_locked"]),
            is_deleted=bool(row["is_deleted"]),
            summary=row["summary"] or "",
            updated_at=row["updated_at"],
        )

    async def get_active_architect_session(self) -> ArchitectSessionRecord | None:
        """获取全局唯一的活跃构建师会话（按更新时间倒序取最新 1 条）。"""
        row = await self.db.fetchone(
            "SELECT * FROM architect_sessions ORDER BY updated_at DESC LIMIT 1"
        )
        return self._row_to_architect_session(row) if row else None

    async def upsert_architect_session(
        self,
        session: ArchitectSessionRecord,
    ) -> ArchitectSessionRecord:
        """新增或覆盖保存构建师会话记录。"""
        ts = now_ts()
        updated = session.model_copy(update={"updated_at": ts})
        await self.db.execute_write(
            """
            INSERT INTO architect_sessions (
                id, mode, target_card_id, base_commit_sha, stage, status,
                model_id, player_name, gallery_item_id, raw_source_json,
                avatar_temp_path, greetings_json, selected_greeting,
                messages_json, blueprint_json, pending_manual_edits_json,
                has_dirty_changes, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                revision = architect_sessions.revision + 1,
                mode = excluded.mode,
                target_card_id = excluded.target_card_id,
                base_commit_sha = excluded.base_commit_sha,
                stage = excluded.stage,
                status = excluded.status,
                model_id = excluded.model_id,
                player_name = excluded.player_name,
                gallery_item_id = excluded.gallery_item_id,
                raw_source_json = excluded.raw_source_json,
                avatar_temp_path = excluded.avatar_temp_path,
                greetings_json = excluded.greetings_json,
                selected_greeting = excluded.selected_greeting,
                messages_json = excluded.messages_json,
                blueprint_json = excluded.blueprint_json,
                pending_manual_edits_json = excluded.pending_manual_edits_json,
                has_dirty_changes = excluded.has_dirty_changes,
                updated_at = excluded.updated_at
            """,
            (
                updated.id,
                updated.mode,
                updated.target_card_id,
                updated.base_commit_sha,
                int(updated.stage),
                updated.status,
                updated.model_id,
                updated.player_name,
                updated.gallery_item_id,
                _json_dumps(updated.raw_source),
                updated.avatar_temp_path,
                _json_dumps(updated.greetings),
                updated.selected_greeting,
                _json_dumps(updated.messages),
                _json_dumps(updated.blueprint),
                _json_dumps(updated.pending_manual_edits),
                1 if updated.has_dirty_changes else 0,
                updated.updated_at,
            ),
        )
        current = await self.update_architect_session_fields(updated.id)
        assert current is not None
        return current

    async def update_architect_session_fields(
        self,
        session_id: str,
        **fields: Any,
    ) -> ArchitectSessionRecord | None:
        """按字段局部更新构建师会话记录。"""
        if not fields:
            row = await self.db.fetchone(
                "SELECT * FROM architect_sessions WHERE id = ?",
                (session_id,),
            )
            return self._row_to_architect_session(row) if row else None

        column_map: dict[str, str] = {
            "mode": "mode",
            "target_card_id": "target_card_id",
            "base_commit_sha": "base_commit_sha",
            "stage": "stage",
            "status": "status",
            "model_id": "model_id",
            "player_name": "player_name",
            "gallery_item_id": "gallery_item_id",
            "raw_source": "raw_source_json",
            "avatar_temp_path": "avatar_temp_path",
            "greetings": "greetings_json",
            "selected_greeting": "selected_greeting",
            "messages": "messages_json",
            "blueprint": "blueprint_json",
            "pending_manual_edits": "pending_manual_edits_json",
            "has_dirty_changes": "has_dirty_changes",
        }
        assignments: list[str] = []
        values: list[Any] = []
        for key, val in fields.items():
            if key not in column_map:
                raise ValueError(f"不支持的 architect_sessions 更新字段: {key}")
            col = column_map[key]
            if key in ("raw_source", "greetings", "messages", "blueprint", "pending_manual_edits"):
                values.append(_json_dumps(val))
            elif key == "has_dirty_changes":
                values.append(1 if val else 0)
            elif key == "stage":
                values.append(int(val))
            else:
                values.append(val)
            assignments.append(f"{col} = ?")

        assignments.extend(("revision = revision + 1", "updated_at = ?"))
        values.append(now_ts())
        values.append(session_id)
        await self.db.execute_write(
            f"UPDATE architect_sessions SET {', '.join(assignments)} WHERE id = ?",
            values,
        )
        row = await self.db.fetchone(
            "SELECT * FROM architect_sessions WHERE id = ?",
            (session_id,),
        )
        return self._row_to_architect_session(row) if row else None

    async def delete_all_architect_sessions(self) -> int:
        """清空全局所有构建师会话（通过外键 ON DELETE CASCADE 同步清空全部草稿文件）。"""
        async with self.db.transaction() as conn:
            await conn.execute("DELETE FROM architect_draft_files")
            cursor = await conn.execute("DELETE FROM architect_sessions")
            return int(cursor.rowcount or 0)

    async def list_architect_draft_files(self, session_id: str) -> list[ArchitectDraftFileRecord]:
        """按相对路径字典序获取指定会话的全部虚拟草稿文件记录。"""
        rows = await self.db.fetchall(
            """
            SELECT * FROM architect_draft_files
            WHERE session_id = ?
            ORDER BY rel_path ASC
            """,
            (session_id,),
        )
        return [self._row_to_architect_draft_file(r) for r in rows]

    async def get_architect_draft_file(
        self,
        session_id: str,
        rel_path: str,
    ) -> ArchitectDraftFileRecord | None:
        """按 (session_id, rel_path) 查询单条虚拟草稿文件记录。"""
        row = await self.db.fetchone(
            """
            SELECT * FROM architect_draft_files
            WHERE session_id = ? AND rel_path = ?
            """,
            (session_id, rel_path),
        )
        return self._row_to_architect_draft_file(row) if row else None

    async def upsert_architect_draft_file(
        self,
        draft: ArchitectDraftFileRecord,
    ) -> ArchitectDraftFileRecord:
        """新增或覆盖保存虚拟草稿文件记录。"""
        ts = now_ts()
        updated = draft.model_copy(update={"updated_at": ts})
        await self.db.execute_write(
            """
            INSERT INTO architect_draft_files (
                session_id, rel_path, base_content, draft_content, source_type,
                review_status, is_locked, is_deleted, summary, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(session_id, rel_path) DO UPDATE SET
                base_content = excluded.base_content,
                draft_content = excluded.draft_content,
                source_type = excluded.source_type,
                review_status = excluded.review_status,
                is_locked = excluded.is_locked,
                is_deleted = excluded.is_deleted,
                summary = excluded.summary,
                updated_at = excluded.updated_at
            """,
            (
                updated.session_id,
                updated.rel_path,
                updated.base_content,
                updated.draft_content,
                updated.source_type,
                updated.review_status,
                1 if updated.is_locked else 0,
                1 if updated.is_deleted else 0,
                updated.summary,
                updated.updated_at,
            ),
        )
        return updated

    async def delete_architect_draft_file_row(self, session_id: str, rel_path: str) -> bool:
        """物理删除指定虚拟草稿文件行（常用于二次改造落盘后清理已删除项）。"""
        cursor = await self.db.execute_write(
            """
            DELETE FROM architect_draft_files
            WHERE session_id = ? AND rel_path = ?
            """,
            (session_id, rel_path),
        )
        return cursor.rowcount > 0

    # =========================================================================
    # 13. ST Card Gallery（上传的酒馆原始角色卡画廊归档）
    # =========================================================================

    @staticmethod
    def _row_to_gallery_item(row: aiosqlite.Row) -> STCardGalleryRecord:
        raw_tags = _json_loads(row["tags_json"], [])
        raw_meta = _json_loads(row["metadata_json"], {})
        return STCardGalleryRecord(
            id=row["id"],
            card_id=row["card_id"],
            card_name=row["card_name"],
            creator=row["creator"] or "",
            character_version=row["character_version"] or "",
            card_spec=row["card_spec"] or "",
            source_format=row["source_format"],
            original_filename=row["original_filename"],
            stored_rel_path=row["stored_rel_path"],
            mime_type=row["mime_type"],
            file_size=int(row["file_size"] or 0),
            sha256=row["sha256"] or "",
            tags=[str(t) for t in raw_tags if str(t).strip()] if isinstance(raw_tags, list) else [],
            scenario=row["scenario"] or "",
            creator_notes=row["creator_notes"] or "",
            greetings_count=int(row["greetings_count"] or 0),
            worldbook_count=int(row["worldbook_count"] or 0),
            has_cover_image=bool(row["has_cover_image"]),
            metadata=raw_meta if isinstance(raw_meta, dict) else {},
            created_at=int(row["created_at"] or 0),
            updated_at=int(row["updated_at"] or 0),
        )

    async def upsert_gallery_item(self, item: STCardGalleryRecord) -> STCardGalleryRecord:
        """新增或更新一条酒馆原卡画廊归档记录。"""
        ts = now_ts()
        updated = item.model_copy(update={"updated_at": ts})
        await self.db.execute_write(
            """
            INSERT INTO st_card_gallery (
                id, card_id, card_name, creator, character_version, card_spec,
                source_format, original_filename, stored_rel_path, mime_type,
                file_size, sha256, tags_json, scenario, creator_notes,
                greetings_count, worldbook_count, has_cover_image, metadata_json,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                card_id = excluded.card_id,
                card_name = excluded.card_name,
                creator = excluded.creator,
                character_version = excluded.character_version,
                card_spec = excluded.card_spec,
                source_format = excluded.source_format,
                original_filename = excluded.original_filename,
                stored_rel_path = excluded.stored_rel_path,
                mime_type = excluded.mime_type,
                file_size = excluded.file_size,
                sha256 = excluded.sha256,
                tags_json = excluded.tags_json,
                scenario = excluded.scenario,
                creator_notes = excluded.creator_notes,
                greetings_count = excluded.greetings_count,
                worldbook_count = excluded.worldbook_count,
                has_cover_image = excluded.has_cover_image,
                metadata_json = excluded.metadata_json,
                updated_at = excluded.updated_at
            """,
            (
                updated.id,
                updated.card_id,
                updated.card_name,
                updated.creator,
                updated.character_version,
                updated.card_spec,
                updated.source_format,
                updated.original_filename,
                updated.stored_rel_path,
                updated.mime_type,
                int(updated.file_size),
                updated.sha256,
                _json_dumps(updated.tags),
                updated.scenario,
                updated.creator_notes,
                int(updated.greetings_count),
                int(updated.worldbook_count),
                1 if updated.has_cover_image else 0,
                _json_dumps(updated.metadata),
                int(updated.created_at),
                int(updated.updated_at),
            ),
        )
        return updated

    async def get_gallery_item(self, item_id: str) -> STCardGalleryRecord | None:
        """按 ID 查询单条画廊归档记录。"""
        row = await self.db.fetchone(
            "SELECT * FROM st_card_gallery WHERE id = ?",
            (item_id,),
        )
        return self._row_to_gallery_item(row) if row else None

    async def get_gallery_item_by_sha256(self, sha256_hex: str) -> STCardGalleryRecord | None:
        """按内容 SHA-256 查询是否已存在相同原卡归档（避免重复占盘）。"""
        row = await self.db.fetchone(
            "SELECT * FROM st_card_gallery WHERE sha256 = ? ORDER BY created_at DESC LIMIT 1",
            (sha256_hex,),
        )
        return self._row_to_gallery_item(row) if row else None

    async def list_gallery_items(self, *, limit: int = 200, offset: int = 0) -> list[STCardGalleryRecord]:
        """按上传时间倒序列出酒馆原卡画廊记录。"""
        rows = await self.db.fetchall(
            "SELECT * FROM st_card_gallery ORDER BY updated_at DESC, created_at DESC LIMIT ? OFFSET ?",
            (limit, offset),
        )
        return [self._row_to_gallery_item(r) for r in rows]

    async def count_gallery_items(self) -> int:
        """统计酒馆原卡画廊总数。"""
        row = await self.db.fetchone("SELECT COUNT(*) AS cnt FROM st_card_gallery")
        return int(row["cnt"]) if row else 0

    async def link_gallery_item_to_card(self, item_id: str, card_id: str | None) -> STCardGalleryRecord | None:
        """将画廊原卡条目与已落盘的 Traveler 角色卡 ID 关联。"""
        await self.db.execute_write(
            "UPDATE st_card_gallery SET card_id = ?, updated_at = ? WHERE id = ?",
            (card_id, now_ts(), item_id),
        )
        return await self.get_gallery_item(item_id)

    async def delete_gallery_item(self, item_id: str) -> bool:
        """删除单条酒馆原卡画廊数据库记录。"""
        cursor = await self.db.execute_write(
            "DELETE FROM st_card_gallery WHERE id = ?",
            (item_id,),
        )
        return cursor.rowcount > 0
