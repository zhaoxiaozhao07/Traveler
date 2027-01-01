/**
 * Traveler Android 移动端强类型领域契约定义。
 * 100% 对齐 Traveler-web/src/api/types.ts 与 Traveler-backend/app/db/models.py、rest_api.py、ws_manager.py。
 */

import type { MultipartFilePart } from '@/transport/types';

export type { MultipartFilePart } from '@/transport/types';

// =============================================================================
// 基础枚举与联合类型
// =============================================================================

export type ApiType =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-genai';

export type SlotName =
  | 'main'
  | 'back'
  | 'memory'
  | 'compact'
  | 'heartbeat'
  | 'state'
  | 'player'
  | 'architect';

export const ALL_SLOT_NAMES: readonly SlotName[] = [
  'main',
  'back',
  'memory',
  'compact',
  'heartbeat',
  'state',
  'player',
  'architect',
] as const;

/** 单卡设置中允许覆写的模型槽位列表（不含全局专属的 architect 槽位） */
export const CARD_SLOT_NAMES: readonly SlotName[] = [
  'main',
  'back',
  'memory',
  'compact',
  'heartbeat',
  'state',
  'player',
] as const;

export const GLOBAL_SCOPE_ID = '__global__';

export type StandardThinkingLevel =
  | 'off'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

/** 支持预设档位及用户手动输入的自定义思考档位 */
export type ThinkingLevel = StandardThinkingLevel | (string & {});

export type CacheRetention = 'none' | 'short' | 'long' | 'auto';
export type JsonOutputMode =
  | 'auto'
  | 'json_schema'
  | 'json_object'
  | 'tool_forcing'
  | 'prompt';

export type TurnOrigin = 'user' | 'proactive';

export type DirectorTier = 'PASS' | 'VIBE' | 'NUDGE' | 'STATE_SHIFT';

export type TurnStatus = 'running' | 'completed' | 'aborted' | 'error';

export type JobType = 'heartbeat' | 'dream' | 'memory_extract' | 'compact';

export type JobStatus = 'pending' | 'running' | 'done' | 'cancelled' | 'failed';

export type MediaStatus = 'pending' | 'ready' | 'failed';

export type SyncEventType =
  | 'turn_created'
  | 'turn_updated'
  | 'turn_completed'
  | 'rewound'
  | 'media_pending'
  | 'media_ready'
  | 'card_updated'
  | 'state_updated';

export type StreamPhase =
  | 'director_thinking'
  | 'main_streaming'
  | 'narrative_polishing'
  | 'tool_running'
  | 'state_settling'
  | 'main_completed'
  | 'heartbeat_checking'
  | 'idle';

export type MCPServerStatus =
  | 'stopped'
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'standby'
  | 'failed';

export type MCPReconnectPolicy = 'auto_disable' | 'standby_probe';

export type WsConnectionStatus =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'disconnected';

// =============================================================================
// 角色卡配置与领域模型
// =============================================================================

export type PacingStyle = 'slice_of_life' | 'slow_burn' | 'balanced' | 'fast_paced';

export type StateWatchOp = 'changed' | 'eq' | 'neq' | 'lte' | 'gte' | 'contains';

export interface StateWatchRule {
  field: string;
  op: StateWatchOp;
  value?: unknown;
  hint?: string;
}

export interface TriggerConfig {
  mode: 'fixed' | 'random';
  min_turns: number;
  max_turns: number;
  pacing_style?: PacingStyle;
  min_event_cooldown?: number;
  keywords: string[];
  regexes: string[];
  state_watch_fields?: string[];
  watch_rules?: StateWatchRule[];
}

export interface HeartbeatConfig {
  enabled: boolean;
  min_idle_min: number;
  max_idle_min: number;
  quiet_start: string;
  quiet_end: string;
  max_unread: number;
  allow_image: boolean;
}

export interface DreamConfig {
  enabled: boolean;
  cron_expr: string | null;
}

export interface StateConfig {
  enabled: boolean;
}

// =============================================================================
// 角色卡结构化状态引擎类型定义（StateAgent）
// =============================================================================

export type StateFieldType = 'gauge' | 'number' | 'text' | 'tags';

export interface StateGroup {
  id: string;
  label: string;
}

export interface StateField {
  key: string;
  owner_id?: string | null;
  label: string;
  type: StateFieldType;
  group?: string | null;
  default: unknown;
  min?: number | null;
  max?: number | null;
  max_delta_per_turn?: number | null;
  pinned?: boolean;
  hidden?: boolean;
  visible_to_main?: boolean;
  update_rule?: string;
}

export interface StateSchema {
  version: number;
  groups: StateGroup[];
  fields: StateField[];
}

export interface StatePatchRecord {
  key: string;
  owner_id?: string | null;
  label?: string;
  op: 'delta' | 'set' | 'add' | 'remove' | string;
  value: unknown;
  effective_delta?: number | null;
  before?: unknown;
  after?: unknown;
  reason?: string;
  hidden?: boolean;
}

export interface StateCurrent {
  values: Record<string, unknown>;
  last_turn_index: number;
  last_patches: StatePatchRecord[];
}

export interface CardStateResponse {
  card_id: string;
  enabled: boolean;
  has_schema: boolean;
  schema: StateSchema | null;
  current: StateCurrent | null;
}

export interface WsStateUpdatedPayload {
  card_id: string;
  turn_id?: string;
  turn_index?: number;
  values: Record<string, unknown>;
  visible_patches: StatePatchRecord[];
  has_hidden_changes: boolean;
  rewound?: boolean;
}

export type NarrativeMode = 'first_person' | 'third_person_limited' | 'third_person_ensemble';

export interface RoleContract {
  narrative: {
    mode: NarrativeMode;
    viewpoint_character_id?: string | null;
    player_reference: 'second_person' | 'name';
    allow_npc_inner_thoughts: boolean;
    allow_player_control: false;
  };
  cast: Array<{ id: string; name: string; role: 'protagonist' | 'supporting'; aliases: string[]; worldbook?: string | null }>;
  hidden_cast?: Array<{ id: string; name: string; role: 'protagonist' | 'supporting'; aliases: string[]; worldbook?: string | null }>;
  player: { id: 'player'; name: string; identity: string };
}

export interface CardGreetingOption {
  index: number;
  label: string;
  content: string;
  state_overrides?: Record<string, unknown>;
}

export interface SelectCardGreetingResponse {
  card: CardRecord;
  turn: TurnRecord | null;
  selected_greeting_index: number;
}

export interface STCardGalleryItem {
  id: string;
  card_id: string | null;
  card_name: string;
  creator: string;
  character_version: string;
  card_spec: string;
  source_format: string;
  original_filename: string;
  stored_rel_path: string;
  mime_type: string;
  file_size: number;
  sha256: string;
  tags: string[];
  scenario: string;
  creator_notes: string;
  greetings_count: number;
  worldbook_count: number;
  has_cover_image: boolean;
  cover_url: string | null;
  download_url: string;
  metadata?: {
    greetings_preview?: Array<{ index: number; label: string; preview: string }>;
    worldbook_titles?: string[];
  };
  created_at: number;
  updated_at: number;
}

export interface STCardGalleryListResponse {
  items: STCardGalleryItem[];
  total: number;
  limit: number;
  offset: number;
  has_more: boolean;
}

export interface CardRecord {
  id: string;
  role_contract: RoleContract;
  name: string;
  player_name?: string;
  /** 面向玩家的开局背景简报（Markdown，仅玩家与幕后导演可见，绝不注入 MainAgent） */
  player_brief?: string | null;
  greetings?: CardGreetingOption[];
  selected_greeting_index?: number;
  can_switch_greeting?: boolean;
  avatar_media_id: string | null;
  trigger_config: TriggerConfig;
  heartbeat_config: HeartbeatConfig;
  dream_config: DreamConfig;
  /** 单卡结构化状态追踪（StateAgent）开关配置 */
  state_config?: StateConfig;
  /** 单卡玩家输入预测/代笔（输入框骰子按钮）配置 */
  player_assist_config?: PlayerAssistConfig;
  /** 单卡异步生图 MCP 自动化与画风持久化配置 */
  image_gen_config?: ImageGenConfig;
  /** 单卡自定义压缩比例，null 表示继承全局默认压缩比例 */
  compact_ratio: number | null;
  /** 后端计算返回的实际生效压缩比例 */
  effective_compact_ratio?: number;
  compact_max_tokens: number | null;
  retain_director_notes: boolean;
  /** 单卡是否启用全局 Agent 置顶系统提示词（默认 true） */
  use_pinned_system_prompts?: boolean;
  /** 单卡酒馆文风预设绑定模式（inherit 继承全局 / custom 专属预设 / off 停用） */
  style_preset_mode?: StylePresetMode;
  /** 当 style_preset_mode === 'custom' 时绑定的文风预设 ID */
  style_preset_id?: string | null;
  /** 单卡级预设档位局部覆写 */
  style_preset_overrides?: CardStylePresetOverrides;
  /** 后端计算返回的当前实际生效文风预设 ID 与名称 */
  effective_style_preset_id?: string | null;
  effective_style_preset_name?: string | null;
  turns_since_back: number;
  next_back_threshold: number;
  /** 后台心跳熔断未读计数（仅用户发言回复时清零） */
  unread_proactive_count: number;
  /** 前端界面未读红点计数（点进角色卡阅读即清零） */
  ui_unread_proactive_count?: number;
  last_user_activity_at: number;
  /** 最近一次离线做梦完成水位时间戳（Unix 秒） */
  last_dream_at?: number;
  frozen_system_prompt: string | null;
  frozen_prompt_version: number;
  prefix_dirty: boolean;
  created_at: number;
  updated_at: number;
}

export interface CardConfigPatchRequest {
  name?: string;
  player_name?: string;
  player_brief?: string | null;
  narrative_mode?: NarrativeMode;
  role_contract?: RoleContract;
  avatar_media_id?: string | null;
  trigger_config?: TriggerConfig;
  heartbeat_config?: HeartbeatConfig;
  dream_config?: DreamConfig;
  state_config?: StateConfig;
  player_assist_config?: Partial<PlayerAssistConfig>;
  image_gen_config?: Partial<ImageGenConfig>;
  compact_ratio?: number | null;
  compact_max_tokens?: number | null;
  retain_director_notes?: boolean;
  use_pinned_system_prompts?: boolean;
  style_preset_mode?: StylePresetMode;
  style_preset_id?: string | null;
  style_preset_overrides?: CardStylePresetOverrides;
}

export type ImageGenMode = 'off' | 'auto' | 'every_turn';

export type ReferenceImageSource = 'none' | 'avatar' | 'media' | 'url';

export interface ImageGenConfig {
  mode: ImageGenMode;
  style_prompt: string;
  preferred_tool: string | null;
  cooldown_turns: number | null;
  enforce_fallback: boolean;
  /** 固定参考图来源：不使用 / 复用角色卡头像 / 上传本地参考图 / 外部图像链接 */
  reference_image_source?: ReferenceImageSource;
  /** 上传至本卡媒体库的固定参考图 media_id */
  reference_media_id?: string | null;
  /** 外部公网 HTTP(S) 参考图链接 */
  reference_image_url?: string;
  /** 可选：手动覆写目标图生图 MCP 工具的参考图参数名（为空则自动匹配 Schema） */
  reference_image_param?: string | null;
  /** 可选：参考图权重 / 重绘幅度（0~100，留空使用服务端默认） */
  reference_strength?: number | null;
}

export type PlayerAssistLengthPreset = 'short' | 'medium' | 'long' | 'custom';

export interface PlayerAssistConfig {
  enabled: boolean;
  recent_turns_window?: number;
  length_preset?: PlayerAssistLengthPreset;
  min_chars?: number;
  max_chars?: number;
  style_hint?: string;
  follow_player_length?: boolean;
}

export interface PredictPlayerInputRequest {
  draft_hint?: string | null;
  exclude_previous?: string | null;
  length_preset?: PlayerAssistLengthPreset | null;
  min_chars?: number | null;
  max_chars?: number | null;
  request_id?: string | null;
}

export interface PredictPlayerInputResponse {
  card_id: string;
  suggestion: string;
  mode: 'predict' | 'expand' | 'reroll';
  slot_used: SlotName;
  model_used: string | null;
  length_preset?: PlayerAssistLengthPreset;
  target_min_chars?: number;
  target_max_chars?: number;
}

export interface PlayerDirectionItem {
  label: string;
  intent: string;
}

export interface PredictPlayerDirectionsResponse {
  card_id: string;
  directions: PlayerDirectionItem[];
  slot_used: SlotName;
  model_used: string | null;
}

export interface MarkCardReadResponse {
  card_id: string;
  ui_unread_proactive_count: number;
  unread_proactive_count?: number;
  changed?: boolean;
}

export interface RescanCardsResponse {
  count: number;
  cards: CardRecord[];
}

// =============================================================================
// 角色卡工作区文件（VFS）
// =============================================================================

export interface CardFileEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size: number;
  read_only: boolean;
}

export interface CardFileReadResponse {
  card_id: string;
  path: string;
  content: string;
}

export interface CardFileWriteResponse {
  card_id: string;
  path: string;
  commit: string;
}

// =============================================================================
// 内容块、工具调用轨迹、Token 用量与对话轮次
// =============================================================================

export interface TextContentBlock {
  type: 'text';
  text: string;
  text_signature?: string | null;
}

export interface ThinkingContentBlock {
  type: 'thinking';
  thinking: string;
  thinking_signature?: string | null;
  redacted?: boolean;
}

export interface ImageContentBlock {
  type: 'image';
  data: string;
  mime_type: string;
}

export interface MediaVariantItem {
  media_id: string;
  status?: MediaStatus;
}

export interface MediaRefContentBlock {
  type: 'media_ref';
  media_id: string;
  mime_type?: string;
  status?: MediaStatus;
  /** 同提示词多版本重绘历史列表（按生成先后顺序排列） */
  variants?: MediaVariantItem[];
}

export interface RegenerateMediaResponse {
  status: 'queued';
  media_id: string;
  turn_id: string;
  variants: MediaVariantItem[];
}

export interface ToolCallContentBlock {
  type: 'tool_call';
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  thought_signature?: string | null;
  arguments_error?: string | null;
}

export type UserContentBlock =
  | TextContentBlock
  | ImageContentBlock
  | MediaRefContentBlock;

export type AssistantContentBlock =
  | TextContentBlock
  | ThinkingContentBlock
  | MediaRefContentBlock
  | ToolCallContentBlock;

export interface UsageDetail {
  input?: number;
  output?: number;
  text_output?: number;
  cache_read?: number;
  cache_write?: number;
  cache_write_1h?: number;
  reasoning?: number;
  total_tokens?: number;
  cost?: number;
  duration_ms?: number;
  tps?: number;
  context_tokens?: number;
  context_window?: number;
}

export interface TurnUsage extends UsageDetail {
  main?: UsageDetail;
  back?: UsageDetail;
  state?: UsageDetail;
}

export interface AgentToolTraceEntry {
  agent: 'main' | 'back';
  tool_call_id: string;
  tool_name: string;
  arguments: Record<string, unknown>;
  is_error: boolean;
  result_preview?: string;
  wrote_file?: boolean;
  is_image_tool?: boolean;
  media_status?: string;
  media_id?: string | null;
  variants?: MediaVariantItem[];
}

export interface WorldRecallSnapshotTraceEntry {
  type: 'world_recall_snapshot';
  content: string;
}

export interface MediaBackfillTraceEntry {
  type: 'media_backfill';
  media_id: string;
  rel_path: string;
  mime_type: string;
  completed_at: number;
}

export interface ProactiveMediaTraceEntry {
  type: 'proactive_media';
  media_id: string;
  status: MediaStatus;
  variants?: MediaVariantItem[];
}

export interface MediaErrorTraceEntry {
  type: 'media_error';
  media_id: string;
  error?: string;
  failed_at?: number;
}

export interface ErrorTraceEntry {
  type: 'error';
  message: string;
}

export interface StateErrorTraceEntry {
  type: 'state_error';
  message: string;
}

export type ToolTraceEntry =
  | AgentToolTraceEntry
  | WorldRecallSnapshotTraceEntry
  | MediaBackfillTraceEntry
  | ProactiveMediaTraceEntry
  | MediaErrorTraceEntry
  | StateErrorTraceEntry
  | ErrorTraceEntry
  | Record<string, unknown>;

export interface TurnVariantRecord {
  assistant_content: AssistantContentBlock[] | null;
  tool_trace?: ToolTraceEntry[];
  director_tier?: DirectorTier | null;
  director_note?: string | null;
  pre_turn_commit?: string;
  post_back_commit?: string;
  post_turn_commit: string;
  status?: TurnStatus;
  model_used_main?: string | null;
  api_type_used_main?: ApiType | null;
  model_used_back?: string | null;
  usage?: TurnUsage;
  state_patches?: StatePatchRecord[];
  role_snapshot?: {
    contract: RoleContract;
    present_before: string[];
    present_after: string[];
    pending_offers: Record<string, string>;
    structured: boolean;
  } | null;
  created_at?: number;
}

export interface TurnRecord {
  role_snapshot?: {
    contract: RoleContract;
    present_before: string[];
    present_after: string[];
    pending_offers: Record<string, string>;
    structured: boolean;
  } | null;
  id: string;
  card_id: string;
  turn_index: number;
  origin: TurnOrigin;
  user_content: UserContentBlock[];
  director_tier: DirectorTier | null;
  director_note: string | null;
  assistant_content: AssistantContentBlock[] | null;
  tool_trace: ToolTraceEntry[];
  pre_turn_commit: string;
  post_back_commit: string;
  post_turn_commit: string;
  status: TurnStatus;
  is_compacted: boolean;
  model_used_main: string | null;
  api_type_used_main?: ApiType | null;
  model_used_back: string | null;
  usage: TurnUsage;
  /** 本轮经 StateAgent 硬校验落盘的状态变动记录 */
  state_patches?: StatePatchRecord[];
  /** 重生成保留的多候选版本快照列表 */
  variants?: TurnVariantRecord[];
  /** 当前激活的候选版本下标 */
  active_variant_index?: number;
  created_at: number;
}

export interface SubmitTurnRequest {
  content: string | UserContentBlock[];
  force_director?: boolean;
  hint?: string | null;
  continue_scene?: boolean;
}

export interface AbortTurnResponse {
  card_id: string;
  aborted: boolean;
}

export type RegenerateMode = 'main_only' | 'full_turn' | 'state_only';

export interface RegenerateRequest {
  mode: RegenerateMode;
  hint?: string | null;
}

export interface RewindRequest {
  target_turn_index: number;
}

export interface RewindResponse {
  card_id: string;
  target_turn_index: number;
  deleted_turns: number;
  cancelled_jobs: number;
  reindexed_docs: number;
  commit_sha: string;
  generation: number;
  seq_id: number;
  failed_media?: number;
  frozen_prompt_version?: number;
  restored_initial_greeting?: boolean;
}

// =============================================================================
// 供应商、模型、槽位与全局运行时策略
// =============================================================================

export interface ProviderSafeRecord {
  id: string;
  display_name: string;
  api_type: ApiType;
  base_url: string;
  api_key_mode: 'env' | 'plain' | 'encrypted';
  api_key_hint: string;
  has_api_key: boolean;
  extra_headers: Record<string, unknown>;
  compat_json: Record<string, unknown>;
  enabled: boolean;
  updated_at: number;
}

export interface ProviderCreateRequest {
  id: string;
  display_name: string;
  api_type: ApiType;
  base_url: string;
  api_key: string;
  extra_headers?: Record<string, unknown>;
  compat_json?: Record<string, unknown>;
  enabled?: boolean;
}

export interface ProviderPatchRequest {
  display_name?: string;
  api_type?: ApiType;
  base_url?: string;
  api_key?: string;
  extra_headers?: Record<string, unknown>;
  compat_json?: Record<string, unknown>;
  enabled?: boolean;
}

export interface DeleteResponse {
  deleted: boolean;
  id: string;
  cleared_slots?: number;
}

export interface DeleteCardResponse {
  deleted: boolean;
  card_id: string;
  db_deleted: boolean;
  disk_removed: boolean;
  media_removed: boolean;
  cancelled_jobs: number;
}

export interface ModelRecord {
  id: string;
  provider_id: string;
  model_name: string;
  context_window: number;
  max_output_tokens: number;
  supports_vision: boolean;
  supports_reasoning: boolean;
  default_thinking_level: ThinkingLevel;
  cache_retention: CacheRetention;
  json_output_mode?: JsonOutputMode;
  input_price_per_m: number;
  output_price_per_m: number;
}

export interface ModelCreateRequest {
  id?: string | null;
  provider_id: string;
  model_name: string;
  context_window: number;
  max_output_tokens?: number;
  supports_vision?: boolean;
  supports_reasoning?: boolean;
  default_thinking_level?: ThinkingLevel;
  cache_retention?: CacheRetention;
  json_output_mode?: JsonOutputMode;
  input_price_per_m?: number;
  output_price_per_m?: number;
}

export interface ModelPatchRequest {
  context_window?: number;
  max_output_tokens?: number;
  supports_vision?: boolean;
  supports_reasoning?: boolean;
  default_thinking_level?: ThinkingLevel;
  cache_retention?: CacheRetention;
  json_output_mode?: JsonOutputMode;
  input_price_per_m?: number;
  output_price_per_m?: number;
}

export interface ProbeJsonAttempt {
  mode: JsonOutputMode;
  passed: boolean;
  elapsed_ms: number;
  error: string | null;
  raw_preview: string;
}

export interface ProbeJsonResponse {
  ok: boolean;
  provider_id: string;
  model_id: string;
  model_name: string;
  api_type: ApiType;
  recommended_mode: JsonOutputMode | null;
  supports_strict_json: boolean;
  supports_native_json: boolean;
  summary: string;
  attempts: ProbeJsonAttempt[];
  applied?: boolean;
  model?: ModelRecord;
}

export interface RemoteModelCandidate {
  model_name: string;
  display_name: string | null;
  owned_by: string | null;
  suggested_context_window: number;
  suggested_max_output_tokens: number;
  supports_vision: boolean;
  supports_reasoning: boolean;
  default_thinking_level: ThinkingLevel;
  already_added: boolean;
}

export interface FetchProviderModelsResponse {
  provider_id: string;
  endpoint: string;
  count: number;
  models: RemoteModelCandidate[];
}

export interface BatchCreateModelsResponse {
  count: number;
  models: ModelRecord[];
}

export interface ModelSlotRecord {
  scope_id: string;
  slot_name: SlotName;
  model_id: string;
  temperature: number;
  thinking_level: ThinkingLevel | null;
  updated_at: number;
}

export interface ModelSlotItemRequest {
  slot_name: SlotName;
  model_id: string | null;
  temperature?: number;
  thinking_level?: ThinkingLevel | null;
}

export interface ModelSlotsPutRequest {
  slots: ModelSlotItemRequest[];
}

export interface RuntimeSettings {
  default_dream_cron: string;
  default_compact_ratio: number;
  fts_recall_max_tokens?: number;
  llm_timeout_seconds?: number;
  state_agent_timeout_seconds?: number;
  default_style_preset_id?: string | null;
}

export interface RuntimeSettingsPatchRequest {
  default_dream_cron?: string;
  default_compact_ratio?: number;
  fts_recall_max_tokens?: number;
  llm_timeout_seconds?: number;
  state_agent_timeout_seconds?: number;
  default_style_preset_id?: string | null;
}

// =============================================================================
// 酒馆文风预设（Style Presets）契约
// =============================================================================

export type StylePresetMode = 'inherit' | 'custom' | 'off';
export type StylePresetSection =
  | 'pre_char'
  | 'post_char'
  | 'post_history'
  | 'in_chat_depth'
  | 'marker';
export type StylePresetSlotOverride =
  | 'auto'
  | 'pre_char'
  | 'post_char'
  | 'post_history';

export interface StylePresetPromptItem {
  identifier: string;
  name: string;
  enabled: boolean;
  default_enabled: boolean;
  marker: boolean;
  is_separator: boolean;
  role: 'system' | 'user' | 'assistant';
  content: string;
  section_hint: StylePresetSection;
  slot_override: StylePresetSlotOverride;
  injection_position?: number | null;
  injection_depth?: number | null;
  injection_order?: number | null;
  auto_disabled_reason?: string | null;
}

export interface StylePresetGroupOption {
  identifier: string;
  label: string;
}

export interface StylePresetUIGroup {
  id: string;
  title: string;
  kind: 'radio' | 'checkbox' | 'adult';
  collapsed_by_default: boolean;
  items: StylePresetGroupOption[];
}

export interface StylePresetSampling {
  apply_sampling: boolean;
  temperature: number | null;
  top_p: number | null;
  frequency_penalty: number | null;
  presence_penalty: number | null;
}

export interface StylePresetRegexRule {
  id: string;
  name: string;
  pattern: string;
  flags: string;
  replace: string;
  enabled: boolean;
  prompt_only: boolean;
  markdown_only: boolean;
  compatible: boolean;
  skip_reason?: string | null;
}

export interface StylePresetPolicy {
  post_history_placement: 'tail_ephemeral' | 'system_end';
  depth_injection_policy: 'clamp_to_tail' | 'strict_depth';
  enforce_chinese_reasoning: boolean;
  auto_unwrap_output_blocks: boolean;
}

export interface CardStylePresetOverrides {
  enabled_identifiers: string[];
  disabled_identifiers: string[];
  content_overrides: Record<string, string>;
  policy_overrides: Record<string, unknown>;
}

export interface StylePresetSummary {
  id: string;
  name: string;
  description: string;
  source_format: 'sillytavern_oai' | 'native';
  is_default: boolean;
  total_entries: number;
  enabled_entries: number;
  radio_groups_count: number;
  has_lite_profile: boolean;
  pre_chat_tokens_est: number;
  post_history_tokens_est: number;
  apply_sampling: boolean;
  post_history_placement: 'tail_ephemeral' | 'system_end';
  enforce_chinese_reasoning: boolean;
  updated_at: number;
  created_at: number;
}

export interface StylePresetDetail extends StylePresetSummary {
  prompts: StylePresetPromptItem[];
  ui_groups: StylePresetUIGroup[];
  lite_identifiers: string[];
  sampling: StylePresetSampling;
  regex_rules: StylePresetRegexRule[];
  policy: StylePresetPolicy;
  import_report: Record<string, unknown>;
}

export interface StylePresetListResponse {
  presets: StylePresetSummary[];
  default_style_preset_id: string | null;
}

export interface StylePresetPatchRequest {
  name?: string;
  description?: string;
  prompts?: StylePresetPromptItem[];
  toggle_map?: Record<string, boolean>;
  content_map?: Record<string, string>;
  slot_override_map?: Record<string, StylePresetSlotOverride>;
  apply_profile?: 'default' | 'lite';
  sampling?: Partial<StylePresetSampling>;
  policy?: Partial<StylePresetPolicy>;
  regex_rules?: StylePresetRegexRule[];
}

export interface AgentPinnedPromptsResponse {
  prompts: Record<SlotName, string>;
}

export interface AgentPinnedPromptsPatchRequest {
  prompts?: Partial<Record<SlotName, string>>;
  apply_to_all?: string;
}

// =============================================================================
// 远程中转（Relay）与移动端扫码配对契约
// =============================================================================

export type RelayConnectionStatus =
  | 'disabled'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error';

export type RelayPairingMode = 'relay' | 'direct';

export type RelaySecurityMode = 'protected' | 'legacy';

export interface RelayStatusResponse {
  enabled: boolean;
  status: RelayConnectionStatus;
  endpoint: string;
  use_tls: boolean;
  server_id: string;
  public_key_b64: string;
  require_protected_mode: boolean;
  has_auth_secret?: boolean;
  active_relay_clients: number;
  last_error: string | null;
}

export interface RelayConfigPatchRequest {
  enabled?: boolean;
  endpoint?: string;
  use_tls?: boolean;
  server_id?: string;
  require_protected_mode?: boolean;
  auth_secret?: string | null;
}

export interface RelayRotateIdentityRequest {
  rotate_server_id?: boolean;
  rotate_keypair?: boolean;
}

export interface RelayPairingOfferParams {
  mode: RelayPairingMode;
  include_token?: boolean;
  include_relay_secret?: boolean;
  direct_url?: string;
  name?: string;
}

export interface RelayPairingOfferResponse {
  mode: RelayPairingMode;
  uri: string;
  name: string;
  include_token: boolean;
  has_auth_token: boolean;
  include_relay_secret?: boolean;
  has_relay_secret?: boolean;
  relay_url: string | null;
  direct_url: string | null;
  server_id: string;
  public_key_b64: string;
  security_mode: RelaySecurityMode;
}

// =============================================================================
// 运维任务、多媒体、Skills、MCP 与增量同步
// =============================================================================

export interface DreamRunResponse {
  rejected?: boolean;
  status: 'completed' | 'skipped' | 'deferred' | 'aborted';
  card_id: string;
  manual?: boolean;
  reason?: string;
  defer_until?: number;
  written_files?: string[];
  commit_sha?: string | null;
  fts_indexed_docs?: number;
  frozen_prompt_version?: number;
  back_skipped?: boolean;
  main_skipped?: boolean;
  back_summary?: string;
  main_summary?: string;
  warnings?: string[];
  archived_files?: string[];
  last_dream_at?: number;
  back_conflicts_resolved?: string[];
  back_expired_items?: string[];
  main_conflicts_resolved?: string[];
  main_expired_items?: string[];
}

export interface CompactionRecord {
  id: string;
  card_id: string;
  from_turn_index: number;
  to_turn_index: number;
  summary_text: string;
  token_estimate: number;
  importance?: number;
  variants?: Record<string, string>;
  created_at: number;
}

export interface CompactTriggerResponse {
  compacted: boolean;
  compaction: CompactionRecord | null;
}

export interface HeartbeatTriggerResponse {
  card_id: string;
  action: 'SKIP' | 'SEND' | string;
  note: string;
  request_image: boolean;
  image_prompt: string;
  media_id: string | null;
  turn_id: string | null;
  turn_index: number | null;
  model_used_back: string | null;
}

export interface JobErrorHistoryEntry {
  attempt: number;
  at: number;
  error_type: string;
  message: string;
}

export interface ScheduledJobRecord {
  id: string;
  card_id: string | null;
  job_type: JobType;
  run_at: number;
  cron_expr: string | null;
  status: JobStatus;
  payload: Record<string, unknown>;
  last_error: string | null;
  updated_at: number;
}

export interface RetryFailedJobsResponse {
  count: number;
  jobs: ScheduledJobRecord[];
}

export interface MediaAssetRecord {
  id: string;
  card_id: string;
  turn_id: string | null;
  mime_type: string;
  rel_path: string;
  prompt_used: string | null;
  status: MediaStatus;
  created_at: number;
}

export type MediaSourceFilter = 'generated' | 'uploaded';

export interface MediaAssetWithUrl extends MediaAssetRecord {
  url: string;
}

export interface MediaListQueryParams {
  card_id?: string;
  status?: MediaStatus;
  source?: MediaSourceFilter;
  limit?: number;
  offset?: number;
}

export interface MediaListPageResponse {
  items: MediaAssetWithUrl[];
  total?: number;
  has_more?: boolean;
  limit?: number;
  offset?: number;
}

export interface JobsListQueryParams {
  card_id?: string;
  job_type?: JobType;
  status?: JobStatus;
  limit?: number;
  offset?: number;
}

export interface SkillIssue {
  level: 'error' | 'warning' | 'info' | string;
  message: string;
}

export interface SkillRecord {
  name: string;
  description: string;
  license: string | null;
  compatibility: string | null;
  allowed_tools: string | null;
  allowed_env: string[];
  metadata: Record<string, string>;
  is_shared: boolean;
  issues: SkillIssue[];
}

export interface SkillsRefreshResponse {
  synced_cards: number;
  count: number;
  skills: SkillRecord[];
}

export interface ImportedSkillSummary {
  name: string;
  dir_name: string;
  file_count: number;
  subdirs: string[];
  issues: SkillIssue[];
}

export interface ImportSkillsResponse {
  target_scope: 'global' | 'card';
  card_id: string | null;
  agent: 'main' | 'back' | 'both' | null;
  imported_count: number;
  total_files: number;
  synced_cards: number;
  imported_skills: ImportedSkillSummary[];
  skills: SkillRecord[];
}

/** 移动端技能上传条目（兼容本地文件 URI 或内存字节数组） */
export interface SkillUploadItem {
  relativePath: string;
  fileName: string;
  mimeType?: string;
  fileUri?: string;
  bytes?: Uint8Array;
}

export interface MCPServerToolSummary {
  exposed_name: string;
  raw_name: string;
  description: string;
  is_image_tool: boolean;
  /** 单工具是否启用（默认 true；false 时对 Agent 隐藏并拦截调用） */
  enabled?: boolean;
}

export interface MCPServerConfigPayload {
  transport: 'stdio' | 'streamable_http';
  enabled: boolean;
  mode?: 'auto' | 'legacy';
  command?: string | null;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string | null;
  url?: string | null;
  headers?: Record<string, string>;
  timeout?: number;
  sse_read_timeout?: number;
  expose_to: string[];
  image_tools?: string[];
  disabled_tools?: string[];
  read_timeout_seconds?: number;
  reconnect_policy?: MCPReconnectPolicy;
  probe_interval_seconds?: number;
}

export interface MCPServerRecord {
  id: string;
  transport: 'stdio' | 'streamable_http';
  enabled?: boolean;
  /** 是否因连续连接失败（重试 3 次均失败）被系统自动禁用 */
  auto_disabled?: boolean;
  /** 当前累计连续连接失败次数 */
  failed_attempts?: number;
  reconnect_policy?: MCPReconnectPolicy;
  probe_interval_seconds?: number;
  status: MCPServerStatus;
  last_error: string | null;
  expose_to: string[];
  disabled_tools?: string[];
  has_secret?: boolean;
  config?: MCPServerConfigPayload;
  tools: MCPServerToolSummary[];
}

export interface ImageMcpOnlineTool {
  exposed_name: string;
  server_id: string;
  raw_name: string;
  description: string;
  /** 该生图工具是否检测到参考图入参（支持图生图一致性） */
  supports_reference_image?: boolean;
  /** 工具 Schema 中识别出的候选参考图参数名列表 */
  image_input_params?: string[];
  /** 工具 Schema 中识别出的参考图权重 / 重绘幅度参数名 */
  strength_param?: string | null;
}

export interface ImageMcpRuntimeStatus {
  state: 'online' | 'standby' | 'disabled' | 'unconfigured';
  online_tools: ImageMcpOnlineTool[];
  standby_servers: string[];
  disabled_servers: string[];
}

export interface MCPServerMutationResponse {
  server: MCPServerRecord;
  servers: MCPServerRecord[];
}

export interface MCPServerDeleteResponse {
  deleted: boolean;
  id: string;
  servers: MCPServerRecord[];
}

export interface SyncEventRecord {
  seq_id: number;
  card_id: string | null;
  event_type: SyncEventType | string;
  payload: Record<string, unknown>;
  created_at: number;
}

export interface SyncEventsResponse {
  events: SyncEventRecord[];
  head_seq: number;
  next_seq: number;
  has_more: boolean;
  /** 服务端数据库同步纪元标识，变更时客户端需重置本地游标并全量刷新 */
  epoch?: string;
}

// =============================================================================
// WebSocket 实时事件协议帧定义
// =============================================================================

export type WsClientMessage =
  | { type: 'ping' }
  | { type: 'presence'; card_id: string }
  | { type: 'auth'; token: string };

export interface WsControlPongFrame {
  kind: 'control';
  event_type: 'pong';
  ts: number;
}

export interface WsControlAuthOkFrame {
  kind: 'control';
  event_type: 'auth_ok';
  server_version?: string;
  ts: number;
}

export interface WsControlAuthErrorFrame {
  kind: 'control';
  event_type: 'auth_error';
  detail?: string;
}

export type WsControlFrame =
  | WsControlPongFrame
  | WsControlAuthOkFrame
  | WsControlAuthErrorFrame;

export interface WsPhasePayload {
  phase: StreamPhase;
  turn_id?: string;
  tools?: string[];
  /** 可选运行模式（如 'heartbeat'），用于区分后台心跳与前台对话流 */
  mode?: string;
  /** 后端是否支持在主模型正文结束后主动发送 state_settling / main_completed 阶段事件 */
  supports_state_phase?: boolean;
}

export interface WsDeltaPayload {
  turn_id?: string;
  content_index: number;
  delta: string;
}

export interface WsToolStartPayload {
  turn_id?: string;
  tool_call_id?: string;
  tool_name: string;
  arguments?: Record<string, unknown>;
  agent?: 'main' | 'back';
}

export interface WsToolEndPayload {
  turn_id?: string;
  tool_call_id?: string;
  tool_name: string;
  arguments?: Record<string, unknown>;
  is_error?: boolean;
  result_preview?: string;
  is_image_tool?: boolean;
  media_id?: string | null;
  media_status?: string | null;
  agent?: 'main' | 'back';
}

export interface WsPlayerPredictDeltaPayload {
  card_id: string;
  request_id: string;
  delta: string;
}

// =============================================================================
// 角色卡构建师工作台（Architect）领域模型与接口契约
// =============================================================================

export type ArchitectMode = 'import_st' | 'from_scratch' | 'refactor';

export type ArchitectStage = 1 | 2 | 3 | 4;

export type ArchitectSourceType =
  | 'converted'
  | 'ai_supplemented'
  | 'manual'
  | 'existing';

export type ArchitectReviewStatus = 'pending' | 'approved';

export interface ArchitectGreetingItem {
  index: number;
  label: string;
  raw_text: string;
  cleaned_text: string;
  was_cleaned: boolean;
  strip_notes?: string[];
}

export interface ArchitectDraftFileMeta {
  rel_path: string;
  source_type: ArchitectSourceType;
  review_status: ArchitectReviewStatus;
  is_locked: boolean;
  is_deleted: boolean;
  summary: string;
  char_count: number;
  has_base_content: boolean;
  is_modified_from_base: boolean;
  updated_at: number;
}

export interface ArchitectDraftFileDetail {
  session_id: string;
  revision: number;
  rel_path: string;
  base_content: string | null;
  draft_content: string;
  source_type: ArchitectSourceType;
  review_status: ArchitectReviewStatus;
  is_locked: boolean;
  is_deleted: boolean;
  summary: string;
  char_count?: number;
  has_base_content?: boolean;
  is_modified_from_base?: boolean;
  updated_at?: number;
  session?: ArchitectSession;
}

export interface ArchitectWorldbookEntryView {
  slug: string;
  title: string;
  keywords: string[];
  constant: boolean;
  in_back: boolean;
  in_main: boolean;
  back_path: string;
  main_path: string | null;
  source_type: ArchitectSourceType;
  review_status: ArchitectReviewStatus;
  char_count: number;
  preview: string;
}

export interface ArchitectToolEvent {
  tool_call_id?: string;
  tool_name: string;
  label: string;
  target_path?: string | null;
  is_error?: boolean;
  summary?: string | null;
  phase?: 'start' | 'end';
}

export interface ArchitectChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string | null;
  tool_events?: ArchitectToolEvent[];
  stage?: number;
  created_at: number;
}

export interface DraftRef {
  id: string;
  revision: number;
}

export interface ArchitectSession extends DraftRef {
  audit?: { errors: string[]; warnings: string[] } | null;
  mode: ArchitectMode;
  target_card_id: string | null;
  base_commit_sha: string | null;
  stage: ArchitectStage;
  status: 'drafting' | 'committed';
  model_id: string | null;
  player_name?: string | null;
  gallery_item_id?: string | null;
  raw_source: Record<string, unknown>;
  has_avatar: boolean;
  avatar_preview_url: string | null;
  greetings: ArchitectGreetingItem[];
  selected_greeting: string | null;
  selected_greeting_index: number | null;
  messages: ArchitectChatMessage[];
  blueprint: Record<string, unknown>;
  has_dirty_changes: boolean;
  is_generating: boolean;
  updated_at: number;
  files: ArchitectDraftFileMeta[];
  worldbook_entries: ArchitectWorldbookEntryView[];
  state_enabled?: boolean;
}

export interface ArchitectSessionResponse {
  session: ArchitectSession | null;
}

/** 移动端构建师开启会话参数（文件字段适配 MultipartFilePart 并支持上传进度回调） */
export interface ArchitectStartSessionParams {
  mode: ArchitectMode;
  card_id?: string | null;
  force?: boolean;
  model_id?: string | null;
  player_name?: string | null;
  initial_idea?: string | null;
  file?: Omit<MultipartFilePart, 'fieldName'> & { fieldName?: string } | null;
  onProgress?: (sentBytes: number, totalBytes: number) => void;
  signal?: AbortSignal;
}

export interface ArchitectPatchSessionRequest {
  model_id?: string | null;
  player_name?: string | null;
  stage?: ArchitectStage;
  selected_greeting?: string | null;
  selected_greeting_index?: number | null;
  greetings?: ArchitectGreetingItem[];
  state_enabled?: boolean;
}

export interface ArchitectChatRequest {
  message: string;
  model_id?: string | null;
  stage?: ArchitectStage;
  auto_trigger?: boolean;
}

export interface ArchitectChatResponse {
  session: ArchitectSession;
  message?: ArchitectChatMessage;
  status?: 'completed' | 'aborted' | 'error';
  error?: string | null;
  usage?: UsageDetail;
}

export interface ArchitectAbortResponse {
  aborted: boolean;
}

export interface ArchitectUpdateFileRequest {
  content?: string;
  review_status?: ArchitectReviewStatus;
  is_locked?: boolean;
  unlock_confirm?: boolean;
  is_deleted?: boolean;
  worldbook_unlock_to_main?: boolean;
  summary?: string;
}

export interface ArchitectUpdateFileResponse extends Partial<ArchitectDraftFileDetail> {
  file?: ArchitectDraftFileDetail;
  session?: ArchitectSession;
}

export interface ArchitectCommitRequest {
  force?: boolean;
  reset_state_values?: boolean;
  card_id?: string;
  state_enabled?: boolean;
}

export interface ArchitectCommitResponse {
  audit_warnings?: string[];
  card_id: string;
  mode: ArchitectMode;
  commit_sha: string;
  created_initial_greeting: boolean;
  card: CardRecord;
  session: ArchitectSession;
}

export interface ArchitectDeleteSessionResponse {
  deleted: boolean;
}

export interface WsArchitectDeltaPayload {
  session_id: string;
  message_id: string;
  kind: 'thinking' | 'text';
  delta: string;
}

export interface WsArchitectToolPayload {
  session_id: string;
  message_id: string;
  phase: 'start' | 'end';
  tool_call_id: string;
  tool_name: string;
  label: string;
  target_path?: string | null;
  is_error?: boolean;
  summary?: string | null;
}

export interface WsArchitectDraftUpdatedPayload {
  session_id: string;
  changed_paths: string[];
  deleted_paths: string[];
  greetings_updated?: boolean;
  blueprint_updated?: boolean;
}

export interface WsArchitectDonePayload {
  session_id: string;
  message_id: string;
  status: 'completed' | 'aborted' | 'error';
  error?: string | null;
  usage?: UsageDetail;
}

export type WsTransientFrame =
  | {
      kind: 'transient';
      card_id: string | null;
      event_type: 'phase';
      payload: WsPhasePayload;
      ts: number;
    }
  | {
      kind: 'transient';
      card_id: string | null;
      event_type: 'thinking_delta';
      payload: WsDeltaPayload;
      ts: number;
    }
  | {
      kind: 'transient';
      card_id: string | null;
      event_type: 'text_delta';
      payload: WsDeltaPayload;
      ts: number;
    }
  | {
      kind: 'transient';
      card_id: string | null;
      event_type: 'tool_start';
      payload: WsToolStartPayload;
      ts: number;
    }
  | {
      kind: 'transient';
      card_id: string | null;
      event_type: 'tool_end';
      payload: WsToolEndPayload;
      ts: number;
    }
  | {
      kind: 'transient';
      card_id: string | null;
      event_type: 'player_predict_delta';
      payload: WsPlayerPredictDeltaPayload;
      ts: number;
    }
  | {
      kind: 'transient';
      card_id: string | null;
      event_type: 'architect_delta';
      payload: WsArchitectDeltaPayload;
      ts: number;
    }
  | {
      kind: 'transient';
      card_id: string | null;
      event_type: 'architect_tool';
      payload: WsArchitectToolPayload;
      ts: number;
    }
  | {
      kind: 'transient';
      card_id: string | null;
      event_type: 'architect_draft_updated';
      payload: WsArchitectDraftUpdatedPayload;
      ts: number;
    }
  | {
      kind: 'transient';
      card_id: string | null;
      event_type: 'architect_done';
      payload: WsArchitectDonePayload;
      ts: number;
    };

export interface WsSyncFrame {
  kind: 'sync';
  seq_id: number;
  card_id: string | null;
  event_type: SyncEventType | string;
  payload: Record<string, unknown>;
  created_at: number;
  /** 服务端数据库同步纪元标识 */
  epoch?: string;
}

export type WsServerFrame = WsControlFrame | WsTransientFrame | WsSyncFrame;

// =============================================================================
// 扩展能力类型（对话编辑/搜索/导出、媒体/技能/文件删除、Git历史、状态修正、任务管理、用量统计、备份迁移）
// =============================================================================

export interface TurnSearchHit {
  turn_id: string;
  turn_index: number;
  origin: 'user' | 'proactive';
  role: 'user' | 'assistant';
  snippet: string;
  user_preview: string;
  assistant_preview: string;
  created_at: number;
}

export interface TurnSearchResponse {
  card_id: string;
  query: string;
  total: number;
  items: TurnSearchHit[];
}

export interface DeleteMediaResponse {
  deleted: boolean;
  id: string;
  file_removed: boolean;
  affected_card_ids: string[];
}

export interface DeleteCardFileResponse {
  deleted: boolean;
  card_id: string;
  path: string;
  commit: string;
}

export interface CardGitCommitItem {
  sha: string;
  short_sha: string;
  timestamp: number;
  message: string;
  files: string[];
  hidden_files_count: number;
}

export interface CardGitLogResponse {
  card_id: string;
  commits: CardGitCommitItem[];
}

export interface CardGitFileDiff {
  path: string;
  status: string;
  patch: string;
}

export interface CardGitDiffResponse {
  card_id: string;
  sha: string;
  short_sha: string;
  timestamp: number;
  message: string;
  files: CardGitFileDiff[];
  hidden_files_count: number;
}

export interface StateManualPatchRequest {
  values?: Record<string, unknown>;
  reset?: boolean;
  reason?: string;
}

export interface SkillDetailResponse {
  name: string;
  dir_name: string;
  description: string;
  license: string | null;
  compatibility: string | null;
  allowed_tools: string | null;
  allowed_env: string[];
  is_shared: boolean;
  skill_md: string;
  files: Array<{ path: string; size: number }>;
  selected_file_path: string | null;
  selected_file_content: string | null;
  issues: SkillIssue[];
}

export interface DeleteSkillResponse {
  deleted: boolean;
  name: string;
  scope: 'global' | 'card';
  card_id?: string | null;
  agent?: 'main' | 'back' | null;
  synced_cards: number;
  skills: SkillRecord[];
}

export interface ClearJobsHistoryResponse {
  deleted_count: number;
}

export interface UsageStatsSummary {
  total_turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  total_cost_usd: number;
  cache_hit_rate: number;
}

export interface UsageStatsByCard {
  card_id: string;
  card_name: string;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
  total_cost_usd: number;
}

export interface UsageStatsByDay {
  date: string;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
  total_cost_usd: number;
}

export interface UsageStatsByModel {
  model_id: string;
  turns: number;
  total_tokens: number;
  total_cost_usd: number;
}

export interface UsageStatsResponse {
  days: number;
  card_id: string | null;
  summary: UsageStatsSummary;
  by_card: UsageStatsByCard[];
  by_day: UsageStatsByDay[];
  by_model: UsageStatsByModel[];
}

export interface ImportCardBackupResponse {
  imported_card_id: string;
  card_name: string;
  renamed: boolean;
  turns_count: number;
  compactions_count: number;
  media_count: number;
  warnings: string[];
  card?: CardRecord | null;
}

export interface ImportFullBackupResponse {
  imported: boolean;
  mode: 'merge' | 'replace';
  epoch: string;
  include_secrets: boolean;
  counts: {
    providers: number;
    models: number;
    model_slots: number;
    cards_imported: number;
    cards_skipped: number;
    turns: number;
    media_assets: number;
    gallery_items: number;
    skills_files: number;
    cards_files: number;
    media_files: number;
    gallery_files: number;
  };
  warnings: string[];
}
