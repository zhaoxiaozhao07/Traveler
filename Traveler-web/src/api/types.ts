/**
 * Traveler Web 前端强类型契约定义
 * 100% 对齐 Traveler-backend/app/db/models.py、rest_api.py、ws_manager.py、
 * main_agent.py、vfs.py、mcp_hub.py 以及增量补丁接口。
 */

// =============================================================================
// 基础枚举与联合类型
// =============================================================================

export type ApiType =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-genai';

export type SlotName = 'main' | 'back' | 'memory' | 'compact' | 'heartbeat';

export const ALL_SLOT_NAMES: readonly SlotName[] = [
  'main',
  'back',
  'memory',
  'compact',
  'heartbeat',
] as const;

export const GLOBAL_SCOPE_ID = '__global__';

export type ThinkingLevel =
  | 'off'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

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
  | 'card_updated';

export type StreamPhase =
  | 'director_thinking'
  | 'main_streaming'
  | 'tool_running'
  | 'heartbeat_checking'
  | 'idle';

export type MCPServerStatus =
  | 'stopped'
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'failed';

export type WsConnectionStatus =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'disconnected';

// =============================================================================
// 角色卡配置与领域模型
// =============================================================================

export interface TriggerConfig {
  mode: 'fixed' | 'random';
  min_turns: number;
  max_turns: number;
  keywords: string[];
  regexes: string[];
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

export interface CardRecord {
  id: string;
  name: string;
  avatar_media_id: string | null;
  trigger_config: TriggerConfig;
  heartbeat_config: HeartbeatConfig;
  dream_config: DreamConfig;
  /** 单卡自定义压缩比例，null 表示继承全局默认压缩比例 */
  compact_ratio: number | null;
  /** 后端计算返回的实际生效压缩比例 */
  effective_compact_ratio?: number;
  compact_max_tokens: number | null;
  retain_director_notes: boolean;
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
  avatar_media_id?: string | null;
  trigger_config?: TriggerConfig;
  heartbeat_config?: HeartbeatConfig;
  dream_config?: DreamConfig;
  compact_ratio?: number | null;
  compact_max_tokens?: number | null;
  retain_director_notes?: boolean;
}

export interface MarkCardReadResponse {
  card_id: string;
  ui_unread_proactive_count: number;
  unread_proactive_count?: number;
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

export interface MediaRefContentBlock {
  type: 'media_ref';
  media_id: string;
  mime_type?: string;
  status?: MediaStatus;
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
  cache_read?: number;
  cache_write?: number;
  cache_write_1h?: number;
  reasoning?: number;
  total_tokens?: number;
  cost?: number;
}

export interface TurnUsage extends UsageDetail {
  main?: UsageDetail;
  back?: UsageDetail;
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

export type ToolTraceEntry =
  | AgentToolTraceEntry
  | WorldRecallSnapshotTraceEntry
  | MediaBackfillTraceEntry
  | ProactiveMediaTraceEntry
  | MediaErrorTraceEntry
  | ErrorTraceEntry
  | Record<string, unknown>;

export interface TurnRecord {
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
  created_at: number;
}

export interface SubmitTurnRequest {
  content: string | UserContentBlock[];
  force_director?: boolean;
  hint?: string | null;
}

export interface AbortTurnResponse {
  card_id: string;
  aborted: boolean;
}

export interface RegenerateRequest {
  mode: 'main_only' | 'full_turn';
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
}

export interface RuntimeSettingsPatchRequest {
  default_dream_cron?: string;
  default_compact_ratio?: number;
}

// =============================================================================
// 运维任务、多媒体、Skills、MCP 与增量同步
// =============================================================================

export interface DreamRunResponse {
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

export interface MCPServerToolSummary {
  exposed_name: string;
  raw_name: string;
  description: string;
  is_image_tool: boolean;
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
  read_timeout_seconds?: number;
}

export interface MCPServerRecord {
  id: string;
  transport: 'stdio' | 'streamable_http';
  enabled?: boolean;
  status: MCPServerStatus;
  last_error: string | null;
  expose_to: string[];
  config?: MCPServerConfigPayload;
  tools: MCPServerToolSummary[];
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
  | { type: 'presence'; card_id: string };

export interface WsControlPongFrame {
  kind: 'control';
  event_type: 'pong';
  ts: number;
}

export interface WsPhasePayload {
  phase: StreamPhase;
  turn_id?: string;
  tools?: string[];
  /** 可选运行模式（如 'heartbeat'），用于区分后台心跳与前台对话流 */
  mode?: string;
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

export type WsServerFrame = WsControlPongFrame | WsTransientFrame | WsSyncFrame;
