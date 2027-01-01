import { apiFetchBlob, apiRequest, buildQueryString } from '@/api/client';
import type {
  AbortTurnResponse,
  AgentPinnedPromptsPatchRequest,
  AgentPinnedPromptsResponse,
  ArchitectAbortResponse,
  ArchitectChatRequest,
  ArchitectChatResponse,
  ArchitectCommitRequest,
  ArchitectCommitResponse,
  ArchitectDeleteSessionResponse,
  ArchitectDraftFileDetail,
  ArchitectPatchSessionRequest,
  ArchitectSessionResponse,
  ArchitectStartSessionParams,
  ArchitectUpdateFileRequest,
  ArchitectUpdateFileResponse,
  DraftRef,
  BatchCreateModelsResponse,
  CardConfigPatchRequest,
  CardFileEntry,
  CardFileReadResponse,
  CardFileWriteResponse,
  CardGitDiffResponse,
  CardGitLogResponse,
  CardRecord,
  CardStateResponse,
  ClearJobsHistoryResponse,
  CompactTriggerResponse,
  DeleteCardFileResponse,
  DeleteCardResponse,
  DeleteMediaResponse,
  DeleteResponse,
  DeleteSkillResponse,
  DreamRunResponse,
  FetchProviderModelsResponse,
  HeartbeatTriggerResponse,
  ImageMcpRuntimeStatus,
  ImportCardBackupResponse,
  ImportFullBackupResponse,
  ImportSkillsResponse,
  JobsListQueryParams,
  JobType,
  MCPServerConfigPayload,
  MCPServerDeleteResponse,
  MCPServerMutationResponse,
  MCPServerRecord,
  MarkCardReadResponse,
  MediaAssetWithUrl,
  MediaListPageResponse,
  MediaListQueryParams,
  ModelCreateRequest,
  ModelPatchRequest,
  ModelRecord,
  ModelSlotItemRequest,
  ModelSlotRecord,
  PredictPlayerDirectionsResponse,
  PredictPlayerInputRequest,
  PredictPlayerInputResponse,
  ProbeJsonResponse,
  ProviderCreateRequest,
  ProviderPatchRequest,
  ProviderSafeRecord,
  RegenerateMediaResponse,
  RegenerateRequest,
  RelayConfigPatchRequest,
  RelayPairingOfferParams,
  RelayPairingOfferResponse,
  RelayRotateIdentityRequest,
  RelayStatusResponse,
  RescanCardsResponse,
  RetryFailedJobsResponse,
  RewindResponse,
  RuntimeSettings,
  RuntimeSettingsPatchRequest,
  STCardGalleryItem,
  STCardGalleryListResponse,
  ScheduledJobRecord,
  SelectCardGreetingResponse,
  SkillDetailResponse,
  SkillRecord,
  SkillsRefreshResponse,
  StateManualPatchRequest,
  StylePresetDetail,
  StylePresetListResponse,
  StylePresetPatchRequest,
  SubmitTurnRequest,
  SyncEventsResponse,
  TurnRecord,
  TurnSearchResponse,
  UsageStatsResponse,
} from '@/api/types';
import { encodePathSegments } from '@/lib/utils';

// =============================================================================
// TanStack Query 统一缓存键（Query Keys）
// =============================================================================

export const queryKeys = {
  cards: ['cards'] as const,
  card: (cardId: string) => ['cards', cardId] as const,
  cardStatePrefix: (cardId: string) => ['cards', cardId, 'state'] as const,
  cardState: (cardId: string, debug = false) =>
    ['cards', cardId, 'state', debug ? 'debug' : 'normal'] as const,
  cardFiles: (cardId: string, path = '.', debug?: boolean) =>
    debug === undefined
      ? (['cards', cardId, 'files', path] as const)
      : (['cards', cardId, 'files', path, debug ? 'debug' : 'normal'] as const),
  cardFileContent: (cardId: string, filePath: string, debug?: boolean) =>
    debug === undefined
      ? (['cards', cardId, 'fileContent', filePath] as const)
      : (['cards', cardId, 'fileContent', filePath, debug ? 'debug' : 'normal'] as const),
  turns: (cardId: string, debug?: boolean) =>
    debug === undefined
      ? (['cards', cardId, 'turns'] as const)
      : (['cards', cardId, 'turns', debug ? 'debug' : 'normal'] as const),
  providers: ['providers'] as const,
  models: (providerId?: string) =>
    providerId ? (['models', providerId] as const) : (['models'] as const),
  modelSlots: (scopeId: string) => ['model-slots', scopeId] as const,
  runtimeSettings: ['settings', 'runtime'] as const,
  agentPrompts: ['settings', 'agent-prompts'] as const,
  stylePresets: ['style-presets'] as const,
  stylePresetDetail: (presetId: string) => ['style-presets', presetId] as const,
  relayStatus: ['relay', 'status'] as const,
  relayPairingOfferPrefix: ['relay', 'pairing-offer'] as const,
  relayPairingOffer: (params: RelayPairingOfferParams) =>
    ['relay', 'pairing-offer', params] as const,
  media: (params?: MediaListQueryParams) => ['media', params ?? {}] as const,
  galleryCards: ['gallery', 'cards'] as const,
  jobs: (params?: JobsListQueryParams) => ['jobs', params ?? {}] as const,
  skills: (params?: { card_id?: string; agent?: 'main' | 'back' }) =>
    ['skills', params ?? {}] as const,
  mcpServers: ['mcp', 'servers'] as const,
  mcpImageStatus: ['mcp', 'image-status'] as const,
  architectSession: ['architect', 'session'] as const,
  architectFilesPrefix: ['architect', 'files'] as const,
  architectFile: (relPath: string, ref?: DraftRef) =>
    ['architect', 'files', relPath, ...(ref ? [ref.id, ref.revision] : [])] as const,
  cardGitLog: (cardId: string, debug = false) =>
    ['cards', cardId, 'git', 'log', debug ? 'debug' : 'normal'] as const,
  usageStats: (params?: { days?: number; card_id?: string }) =>
    ['stats', 'usage', params ?? {}] as const,
};

// =============================================================================
// 1. 角色卡与工作区文件
// =============================================================================

export function listCards(): Promise<CardRecord[]> {
  return apiRequest<CardRecord[]>('/api/v1/cards', { method: 'GET' });
}

export function rescanCards(): Promise<RescanCardsResponse> {
  return apiRequest<RescanCardsResponse>('/api/v1/cards/rescan', { method: 'POST' });
}

export function getCard(cardId: string): Promise<CardRecord> {
  return apiRequest<CardRecord>(`/api/v1/cards/${encodeURIComponent(cardId)}`, {
    method: 'GET',
  });
}

/**
 * 彻底删除指定角色卡（中断活跃对话、级联清理数据库记录/FTS5/模型槽位/调度任务，并安全移除磁盘工作区与媒体目录）。
 */
export function deleteCard(cardId: string): Promise<DeleteCardResponse> {
  return apiRequest<DeleteCardResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}`,
    { method: 'DELETE' },
  );
}

export function selectCardGreeting(
  cardId: string,
  index: number,
): Promise<SelectCardGreetingResponse> {
  return apiRequest<SelectCardGreetingResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/greeting/select`,
    {
      method: 'POST',
      body: { index },
    },
  );
}

export function patchCardConfig(
  cardId: string,
  body: CardConfigPatchRequest,
): Promise<CardRecord> {
  return apiRequest<CardRecord>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/config`,
    {
      method: 'PATCH',
      body,
    },
  );
}

/**
 * 标记角色卡已读：清零前端 UI 未读红点计数并广播 card_updated(reason="read")，不影响后台心跳熔断计数。
 */
export function markCardRead(cardId: string): Promise<MarkCardReadResponse> {
  return apiRequest<MarkCardReadResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/read`,
    { method: 'POST' },
  );
}

/**
 * 获取角色卡当前结构化状态与 Schema 定义（普通模式自动过滤 hidden 字段，debug=true 时返回全量字段）。
 */
export function getCardState(
  cardId: string,
  debug = false,
): Promise<CardStateResponse> {
  const qs = buildQueryString({ debug: debug ? 1 : undefined });
  return apiRequest<CardStateResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/state${qs}`,
    { method: 'GET' },
  );
}

export function listCardFiles(
  cardId: string,
  path = '.',
  debug = false,
): Promise<CardFileEntry[]> {
  const qs = buildQueryString({ path, debug: debug ? 1 : undefined });
  return apiRequest<CardFileEntry[]>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/files${qs}`,
    { method: 'GET' },
  );
}

export function readCardFile(
  cardId: string,
  filePath: string,
  debug = false,
): Promise<CardFileReadResponse> {
  const qs = buildQueryString({ debug: debug ? 1 : undefined });
  return apiRequest<CardFileReadResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/files/${encodePathSegments(filePath)}${qs}`,
    { method: 'GET' },
  );
}

export function writeCardFile(
  cardId: string,
  filePath: string,
  content: string,
): Promise<CardFileWriteResponse> {
  return apiRequest<CardFileWriteResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/files/${encodePathSegments(filePath)}`,
    {
      method: 'PUT',
      body: { content },
    },
  );
}

// =============================================================================
// 2. 对话、重生成、中断与时空回溯
// =============================================================================

export function predictPlayerInput(
  cardId: string,
  body: PredictPlayerInputRequest = {},
  options?: { signal?: AbortSignal },
): Promise<PredictPlayerInputResponse> {
  return apiRequest<PredictPlayerInputResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/predict-input`,
    {
      method: 'POST',
      body,
      signal: options?.signal,
    },
  );
}

export function predictPlayerDirections(
  cardId: string,
  options?: { signal?: AbortSignal },
): Promise<PredictPlayerDirectionsResponse> {
  return apiRequest<PredictPlayerDirectionsResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/predict-directions`,
    {
      method: 'POST',
      signal: options?.signal,
    },
  );
}

export function listTurns(
  cardId: string,
  params?: { before?: number; limit?: number; debug?: boolean },
): Promise<TurnRecord[]> {
  const qs = buildQueryString({
    before: params?.before,
    limit: params?.limit ?? 50,
    debug: params?.debug ? 1 : undefined,
  });
  return apiRequest<TurnRecord[]>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns${qs}`,
    { method: 'GET' },
  );
}

export function submitTurn(
  cardId: string,
  body: SubmitTurnRequest,
): Promise<TurnRecord> {
  return apiRequest<TurnRecord>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns`,
    {
      method: 'POST',
      body,
    },
  );
}

export function abortTurn(cardId: string): Promise<AbortTurnResponse> {
  return apiRequest<AbortTurnResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/abort`,
    { method: 'POST' },
  );
}

export function regenerateTurn(
  cardId: string,
  body: RegenerateRequest,
): Promise<TurnRecord> {
  return apiRequest<TurnRecord>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/regenerate`,
    {
      method: 'POST',
      body,
    },
  );
}

export function selectTurnVariant(
  cardId: string,
  turnId: string,
  index: number,
  debug = false,
): Promise<TurnRecord> {
  const qs = buildQueryString({ debug: debug ? 1 : undefined });
  return apiRequest<TurnRecord>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/${encodeURIComponent(turnId)}/variant${qs}`,
    {
      method: 'POST',
      body: { index },
    },
  );
}

export function rewindCard(
  cardId: string,
  targetTurnIndex: number,
): Promise<RewindResponse> {
  return apiRequest<RewindResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/rewind`,
    {
      method: 'POST',
      body: { target_turn_index: targetTurnIndex },
    },
  );
}

// =============================================================================
// 3. 供应商、模型与热更新槽位
// =============================================================================

export function listProviders(): Promise<ProviderSafeRecord[]> {
  return apiRequest<ProviderSafeRecord[]>('/api/v1/providers', { method: 'GET' });
}

export function createProvider(
  body: ProviderCreateRequest,
): Promise<ProviderSafeRecord> {
  return apiRequest<ProviderSafeRecord>('/api/v1/providers', {
    method: 'POST',
    body,
  });
}

export function patchProvider(
  providerId: string,
  body: ProviderPatchRequest,
): Promise<ProviderSafeRecord> {
  return apiRequest<ProviderSafeRecord>(
    `/api/v1/providers/${encodeURIComponent(providerId)}`,
    {
      method: 'PATCH',
      body,
    },
  );
}

export function deleteProvider(
  providerId: string,
  force = false,
): Promise<DeleteResponse> {
  const qs = buildQueryString({ force: force ? true : undefined });
  return apiRequest<DeleteResponse>(
    `/api/v1/providers/${encodeURIComponent(providerId)}${qs}`,
    { method: 'DELETE' },
  );
}

export function fetchProviderModels(
  providerId: string,
): Promise<FetchProviderModelsResponse> {
  return apiRequest<FetchProviderModelsResponse>(
    `/api/v1/providers/${encodeURIComponent(providerId)}/fetch-models`,
    { method: 'POST' },
  );
}

export function probeProviderModelJson(
  providerId: string,
  modelName: string,
): Promise<ProbeJsonResponse> {
  return apiRequest<ProbeJsonResponse>(
    `/api/v1/providers/${encodeURIComponent(providerId)}/probe-json`,
    {
      method: 'POST',
      body: { model_name: modelName },
    },
  );
}

export function probeRegisteredModelJson(
  modelId: string,
  apply = true,
): Promise<ProbeJsonResponse> {
  const qs = buildQueryString({ apply });
  return apiRequest<ProbeJsonResponse>(
    `/api/v1/models/${encodePathSegments(modelId)}/probe-json${qs}`,
    { method: 'POST' },
  );
}

export function listModels(providerId?: string): Promise<ModelRecord[]> {
  const qs = buildQueryString({ provider_id: providerId });
  return apiRequest<ModelRecord[]>(`/api/v1/models${qs}`, { method: 'GET' });
}

export function createModel(body: ModelCreateRequest): Promise<ModelRecord> {
  return apiRequest<ModelRecord>('/api/v1/models', {
    method: 'POST',
    body,
  });
}

export function batchCreateModels(
  models: ModelCreateRequest[],
): Promise<BatchCreateModelsResponse> {
  return apiRequest<BatchCreateModelsResponse>('/api/v1/models/batch', {
    method: 'POST',
    body: { models },
  });
}

export function patchModel(
  modelId: string,
  body: ModelPatchRequest,
): Promise<ModelRecord> {
  return apiRequest<ModelRecord>(`/api/v1/models/${encodePathSegments(modelId)}`, {
    method: 'PATCH',
    body,
  });
}

export function deleteModel(
  modelId: string,
  force = false,
): Promise<DeleteResponse> {
  const qs = buildQueryString({ force: force ? true : undefined });
  return apiRequest<DeleteResponse>(
    `/api/v1/models/${encodePathSegments(modelId)}${qs}`,
    { method: 'DELETE' },
  );
}

export function getModelSlots(scopeId: string): Promise<ModelSlotRecord[]> {
  return apiRequest<ModelSlotRecord[]>(
    `/api/v1/model-slots/${encodeURIComponent(scopeId)}`,
    { method: 'GET' },
  );
}

export function putModelSlots(
  scopeId: string,
  slots: ModelSlotItemRequest[],
): Promise<ModelSlotRecord[]> {
  return apiRequest<ModelSlotRecord[]>(
    `/api/v1/model-slots/${encodeURIComponent(scopeId)}`,
    {
      method: 'PUT',
      body: { slots },
    },
  );
}

// =============================================================================
// 4. 全局运行策略设置
// =============================================================================

export function getRuntimeSettings(): Promise<RuntimeSettings> {
  return apiRequest<RuntimeSettings>('/api/v1/settings/runtime', {
    method: 'GET',
  });
}

export function patchRuntimeSettings(
  body: RuntimeSettingsPatchRequest,
): Promise<RuntimeSettings> {
  return apiRequest<RuntimeSettings>('/api/v1/settings/runtime', {
    method: 'PATCH',
    body,
  });
}

export function getAgentPinnedPrompts(): Promise<AgentPinnedPromptsResponse> {
  return apiRequest<AgentPinnedPromptsResponse>('/api/v1/settings/agent-prompts', {
    method: 'GET',
  });
}

export function patchAgentPinnedPrompts(
  body: AgentPinnedPromptsPatchRequest,
): Promise<AgentPinnedPromptsResponse> {
  return apiRequest<AgentPinnedPromptsResponse>('/api/v1/settings/agent-prompts', {
    method: 'PATCH',
    body,
  });
}

// =============================================================================
// 4.2 酒馆文风预设（Style Presets）
// =============================================================================

export function listStylePresets(): Promise<StylePresetListResponse> {
  return apiRequest<StylePresetListResponse>('/api/v1/style-presets', {
    method: 'GET',
  });
}

export function getStylePresetDetail(presetId: string): Promise<StylePresetDetail> {
  return apiRequest<StylePresetDetail>(
    `/api/v1/style-presets/${encodeURIComponent(presetId)}`,
    { method: 'GET' },
  );
}

export function importStylePresetFile(
  file: File,
  options?: { name?: string; setAsDefault?: boolean },
): Promise<StylePresetDetail> {
  const form = new FormData();
  form.append('file', file, file.name);
  if (options?.name) {
    form.append('name', options.name);
  }
  if (options?.setAsDefault !== undefined) {
    form.append('set_as_default', options.setAsDefault ? 'true' : 'false');
  }
  return apiRequest<StylePresetDetail>('/api/v1/style-presets/import', {
    method: 'POST',
    body: form,
  });
}

export function patchStylePreset(
  presetId: string,
  body: StylePresetPatchRequest,
): Promise<StylePresetDetail> {
  return apiRequest<StylePresetDetail>(
    `/api/v1/style-presets/${encodeURIComponent(presetId)}`,
    {
      method: 'PATCH',
      body,
    },
  );
}

export function deleteStylePreset(
  presetId: string,
): Promise<{ deleted: boolean; id: string }> {
  return apiRequest<{ deleted: boolean; id: string }>(
    `/api/v1/style-presets/${encodeURIComponent(presetId)}`,
    { method: 'DELETE' },
  );
}

export function exportStylePresetBlob(presetId: string): Promise<Blob> {
  return apiFetchBlob(
    `/api/v1/style-presets/${encodeURIComponent(presetId)}/export`,
  );
}

// =============================================================================
// 4.5 远程中转（Relay）配置与移动设备配对
// =============================================================================

/**
 * 查询当前 Relay 中转控制通道实时状态、静态身份标识与在线设备数。
 */
export function getRelayStatus(): Promise<RelayStatusResponse> {
  return apiRequest<RelayStatusResponse>('/api/v1/relay/status', {
    method: 'GET',
  });
}

/**
 * 热更新 Relay 中转运行配置并持久化至服务端配置表。
 */
export function patchRelayConfig(
  body: RelayConfigPatchRequest,
): Promise<RelayStatusResponse> {
  return apiRequest<RelayStatusResponse>('/api/v1/relay/config', {
    method: 'PATCH',
    body,
  });
}

/**
 * 轮换静态 X25519 密钥对与 Server ID，主动吊销旧配对码并断开旧 Relay 会话。
 */
export function rotateRelayIdentity(
  body: RelayRotateIdentityRequest = {
    rotate_server_id: true,
    rotate_keypair: true,
  },
): Promise<RelayStatusResponse> {
  return apiRequest<RelayStatusResponse>('/api/v1/relay/rotate-identity', {
    method: 'POST',
    body,
  });
}

/**
 * 获取供移动端扫码或复制粘贴的一键配对 URI 与结构化配对参数。
 */
export function getRelayPairingOffer(
  params: RelayPairingOfferParams,
): Promise<RelayPairingOfferResponse> {
  const qs = buildQueryString({
    mode: params.mode,
    include_token: params.include_token ? 1 : 0,
    include_relay_secret:
      params.include_relay_secret === undefined
        ? undefined
        : params.include_relay_secret
          ? 1
          : 0,
    direct_url: params.direct_url?.trim() || undefined,
    name: params.name?.trim() || undefined,
  });
  return apiRequest<RelayPairingOfferResponse>(
    `/api/v1/relay/pairing-offer${qs}`,
    { method: 'GET' },
  );
}

// =============================================================================
// 5. 运维任务、心跳、做梦、压缩、技能、MCP、多媒体与离线增量同步
// =============================================================================

export function triggerDream(cardId: string): Promise<DreamRunResponse> {
  return apiRequest<DreamRunResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/dream`,
    { method: 'POST' },
  );
}

export function triggerCompact(
  cardId: string,
  force = true,
): Promise<CompactTriggerResponse> {
  const qs = buildQueryString({ force });
  return apiRequest<CompactTriggerResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/compact${qs}`,
    { method: 'POST' },
  );
}

export function triggerHeartbeat(
  cardId: string,
): Promise<HeartbeatTriggerResponse> {
  return apiRequest<HeartbeatTriggerResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/heartbeat/trigger`,
    { method: 'POST' },
  );
}

export function listJobs(
  params?: JobsListQueryParams,
): Promise<ScheduledJobRecord[]> {
  const qs = buildQueryString({
    card_id: params?.card_id,
    job_type: params?.job_type,
    status: params?.status,
    limit: params?.limit,
    offset: params?.offset,
  });
  return apiRequest<ScheduledJobRecord[]>(`/api/v1/jobs${qs}`, { method: 'GET' });
}

export function retryJob(
  jobId: string,
  runNow = false,
): Promise<ScheduledJobRecord> {
  const qs = buildQueryString({ run_now: runNow });
  return apiRequest<ScheduledJobRecord>(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/retry${qs}`,
    { method: 'POST' },
  );
}

export function retryFailedJobs(params?: {
  card_id?: string;
  job_type?: JobType;
}): Promise<RetryFailedJobsResponse> {
  const qs = buildQueryString({
    card_id: params?.card_id,
    job_type: params?.job_type,
  });
  return apiRequest<RetryFailedJobsResponse>(`/api/v1/jobs/retry-failed${qs}`, {
    method: 'POST',
  });
}

export function listSkills(params?: {
  card_id?: string;
  agent?: 'main' | 'back';
}): Promise<SkillRecord[]> {
  const qs = buildQueryString({
    card_id: params?.card_id,
    agent: params?.agent,
  });
  return apiRequest<SkillRecord[]>(`/api/v1/skills${qs}`, { method: 'GET' });
}

export function refreshSkills(params?: {
  card_id?: string;
  agent?: 'main' | 'back';
}): Promise<SkillsRefreshResponse> {
  const qs = buildQueryString({
    card_id: params?.card_id,
    agent: params?.agent,
  });
  return apiRequest<SkillsRefreshResponse>(`/api/v1/skills/refresh${qs}`, {
    method: 'POST',
  });
}

export interface SkillUploadItem {
  file: File;
  relativePath: string;
}

export function importSkillsFolder(params: {
  target_scope: 'global' | 'card';
  card_id?: string;
  agent?: 'main' | 'back' | 'both';
  overwrite?: boolean;
  items: SkillUploadItem[];
}): Promise<ImportSkillsResponse> {
  const form = new FormData();
  form.append('target_scope', params.target_scope);
  if (params.target_scope === 'card' && params.card_id) {
    form.append('card_id', params.card_id);
    form.append('agent', params.agent ?? 'main');
  }
  form.append('overwrite', String(Boolean(params.overwrite)));
  form.append(
    'relative_paths',
    JSON.stringify(params.items.map((item) => item.relativePath)),
  );
  for (const item of params.items) {
    form.append('files', item.file, item.file.name);
  }
  return apiRequest<ImportSkillsResponse>('/api/v1/skills/import', {
    method: 'POST',
    body: form,
  });
}

export function listMcpServers(): Promise<MCPServerRecord[]> {
  return apiRequest<MCPServerRecord[]>('/api/v1/mcp/servers', { method: 'GET' });
}

export function upsertMcpServer(
  serverId: string,
  config: MCPServerConfigPayload,
): Promise<MCPServerMutationResponse> {
  return apiRequest<MCPServerMutationResponse>(
    `/api/v1/mcp/servers/${encodeURIComponent(serverId)}`,
    {
      method: 'PUT',
      body: config,
    },
  );
}

export function deleteMcpServer(
  serverId: string,
): Promise<MCPServerDeleteResponse> {
  return apiRequest<MCPServerDeleteResponse>(
    `/api/v1/mcp/servers/${encodeURIComponent(serverId)}`,
    { method: 'DELETE' },
  );
}

export function reconnectMcpServer(
  serverId: string,
): Promise<MCPServerMutationResponse> {
  return apiRequest<MCPServerMutationResponse>(
    `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/reconnect`,
    { method: 'POST' },
  );
}

export function setMcpServerEnabled(
  serverId: string,
  enabled: boolean,
): Promise<MCPServerMutationResponse> {
  return apiRequest<MCPServerMutationResponse>(
    `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/enabled`,
    {
      method: 'PATCH',
      body: { enabled },
    },
  );
}

export function setMcpToolEnabled(
  serverId: string,
  toolName: string,
  enabled: boolean,
): Promise<MCPServerMutationResponse> {
  return apiRequest<MCPServerMutationResponse>(
    `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/tools/${encodeURIComponent(toolName)}`,
    {
      method: 'PATCH',
      body: { enabled },
    },
  );
}

export function reloadMcpServers(): Promise<MCPServerRecord[]> {
  return apiRequest<MCPServerRecord[]>('/api/v1/mcp/reload', { method: 'POST' });
}

export function getImageMcpStatus(): Promise<ImageMcpRuntimeStatus> {
  return apiRequest<ImageMcpRuntimeStatus>('/api/v1/mcp/image-status', {
    method: 'GET',
  });
}

export function probeImageMcpStatus(): Promise<ImageMcpRuntimeStatus> {
  return apiRequest<ImageMcpRuntimeStatus>('/api/v1/mcp/image-status/probe', {
    method: 'POST',
  });
}

export function getSyncEvents(params?: {
  after_seq?: number;
  limit?: number;
}): Promise<SyncEventsResponse> {
  const qs = buildQueryString({
    after_seq: params?.after_seq ?? 0,
    limit: params?.limit ?? 200,
  });
  return apiRequest<SyncEventsResponse>(`/api/v1/sync${qs}`, { method: 'GET' });
}

/**
 * 分页查询媒体资产列表（兼容后端返回分页对象或纯数组，提供 total 与 has_more 元信息）。
 */
export async function listMediaPage(
  params?: MediaListQueryParams,
): Promise<MediaListPageResponse> {
  const qs = buildQueryString({
    card_id: params?.card_id,
    status: params?.status,
    source: params?.source,
    limit: params?.limit,
    offset: params?.offset,
  });
  const raw = await apiRequest<MediaAssetWithUrl[] | MediaListPageResponse>(
    `/api/v1/media${qs}`,
    { method: 'GET' },
  );
  if (Array.isArray(raw)) {
    const inferredHasMore =
      typeof params?.limit === 'number' && params.limit > 0
        ? raw.length >= params.limit
        : false;
    return {
      items: raw,
      has_more: inferredHasMore,
    };
  }
  return {
    items: Array.isArray(raw?.items) ? raw.items : [],
    total: raw?.total,
    has_more: raw?.has_more,
  };
}

/**
 * 查询媒体资产数组列表（自动兼容分页响应结构与旧版数组响应）。
 */
export async function listMedia(
  params?: MediaListQueryParams,
): Promise<MediaAssetWithUrl[]> {
  const page = await listMediaPage(params);
  return page.items;
}

export function getMediaUrl(mediaId: string): string {
  return `/api/v1/media/${encodeURIComponent(mediaId)}`;
}

export function fetchMediaBlob(
  mediaId: string,
  signal?: AbortSignal,
): Promise<Blob> {
  return apiFetchBlob(getMediaUrl(mediaId), { signal });
}

export function uploadMedia(
  cardId: string,
  file: File | Blob,
  options?: { turnId?: string; filename?: string },
): Promise<MediaAssetWithUrl> {
  const form = new FormData();
  form.append('card_id', cardId);
  if (options?.turnId) {
    form.append('turn_id', options.turnId);
  }
  const filename =
    options?.filename ?? (file instanceof File ? file.name : 'upload.png');
  form.append('file', file, filename);

  return apiRequest<MediaAssetWithUrl>('/api/v1/media/upload', {
    method: 'POST',
    body: form,
  });
}

// =============================================================================
// 6. 角色卡构建师工作台（Architect）
// =============================================================================

/**
 * 获取当前活跃的构建师草稿会话（若无活跃草稿返回 { session: null }）。
 */
function draftQuery(ref: DraftRef): string {
  if (!ref?.id || !Number.isInteger(ref.revision)) throw new Error('缺少草稿版本，请刷新构建师');
  return buildQueryString({ session_id: ref.id, revision: ref.revision });
}

export function getArchitectSession(): Promise<ArchitectSessionResponse> {
  return apiRequest<ArchitectSessionResponse>('/api/v1/architect/session', {
    method: 'GET',
  });
}

/**
 * 构造构建师临时候选头像的相对请求地址。
 */
export function getArchitectAvatarUrl(version?: number | string): string {
  const qs = buildQueryString({ v: version });
  return `/api/v1/architect/avatar${qs}`;
}

/**
 * 带 Bearer Token 鉴权拉取构建师候选头像二进制 Blob。
 */
export function fetchArchitectAvatarBlob(
  version?: number | string,
  signal?: AbortSignal,
): Promise<Blob> {
  return apiFetchBlob(getArchitectAvatarUrl(version), { signal });
}

/**
 * 开启新的构建师草稿会话：
 * - 含上传文件时自动使用 multipart/form-data；
 * - 否则发送 JSON 载荷；
 * - 若存在未落盘脏草稿且未传 force=true，后端将返回 409（detail.code === 'dirty_draft_exists'）。
 */
export function startArchitectSession(
  params: ArchitectStartSessionParams,
  previous: DraftRef | null = null,
): Promise<ArchitectSessionResponse> {
  const url = `/api/v1/architect/session/start${previous ? draftQuery(previous) : ''}`;
  if (params.file) {
    const form = new FormData();
    form.append('mode', params.mode);
    if (params.card_id) {
      form.append('card_id', params.card_id);
    }
    if (params.force !== undefined) {
      form.append('force', String(Boolean(params.force)));
    }
    if (params.model_id) {
      form.append('model_id', params.model_id);
    }
    if (params.player_name) {
      form.append('player_name', params.player_name);
    }
    if (params.initial_idea) {
      form.append('initial_idea', params.initial_idea);
    }
    form.append('file', params.file, params.file.name);
    return apiRequest<ArchitectSessionResponse>(url, {
      method: 'POST',
      body: form,
    });
  }

  return apiRequest<ArchitectSessionResponse>(url, {
    method: 'POST',
    body: {
      mode: params.mode,
      card_id: params.card_id ?? undefined,
      force: params.force ?? false,
      model_id: params.model_id ?? undefined,
      player_name: params.player_name ?? undefined,
      initial_idea: params.initial_idea ?? undefined,
    },
  });
}

// =============================================================================
// 酒馆角色卡画廊（/api/v1/gallery/cards）
// =============================================================================

export function listGalleryCards(params?: {
  limit?: number;
  offset?: number;
}): Promise<STCardGalleryListResponse> {
  const qs = buildQueryString({
    limit: params?.limit ?? 100,
    offset: params?.offset ?? 0,
  });
  return apiRequest<STCardGalleryListResponse>(`/api/v1/gallery/cards${qs}`, {
    method: 'GET',
  });
}

export function uploadGalleryCard(
  file: File,
  cardId?: string | null,
): Promise<STCardGalleryItem> {
  const form = new FormData();
  form.append('file', file, file.name);
  if (cardId) {
    form.append('card_id', cardId);
  }
  return apiRequest<STCardGalleryItem>('/api/v1/gallery/cards/upload', {
    method: 'POST',
    body: form,
  });
}

export function deleteGalleryCard(
  itemId: string,
): Promise<{ deleted: boolean; file_removed: boolean; id: string }> {
  return apiRequest<{ deleted: boolean; file_removed: boolean; id: string }>(
    `/api/v1/gallery/cards/${encodeURIComponent(itemId)}`,
    { method: 'DELETE' },
  );
}

export async function downloadGalleryCardBlob(itemId: string): Promise<Blob> {
  return apiFetchBlob(`/api/v1/gallery/cards/${encodeURIComponent(itemId)}/download`);
}

/**
 * 更新构建师会话元信息（切换模型、切换阶段、选择或修改开场白、开关状态追踪）。
 */
export function patchArchitectSession(
  body: ArchitectPatchSessionRequest,
  ref: DraftRef,
): Promise<ArchitectSessionResponse> {
  return apiRequest<ArchitectSessionResponse>(`/api/v1/architect/session${draftQuery(ref)}`, {
    method: 'PATCH',
    body,
  });
}

/**
 * 手工上传替换当前构建师会话的候选头像图片。
 */
export function uploadArchitectAvatar(
  file: File,
  ref: DraftRef,
): Promise<ArchitectSessionResponse> {
  const form = new FormData();
  form.append('avatar_file', file, file.name);
  return apiRequest<ArchitectSessionResponse>(`/api/v1/architect/session${draftQuery(ref)}`, {
    method: 'PATCH',
    body: form,
  });
}

/**
 * 向构建师发送对话讨论或阶段推进请求（流式正文与工具事件通过 WebSocket 实时推送）。
 */
export function sendArchitectChat(
  body: ArchitectChatRequest,
  ref: DraftRef,
): Promise<ArchitectChatResponse> {
  return apiRequest<ArchitectChatResponse>(`/api/v1/architect/session/chat${draftQuery(ref)}`, {
    method: 'POST',
    body,
  });
}

/**
 * 中断构建师当前正在执行的流式生成。
 */
export function abortArchitectChat(ref: DraftRef): Promise<ArchitectAbortResponse> {
  return apiRequest<ArchitectAbortResponse>(`/api/v1/architect/session/abort${draftQuery(ref)}`, {
    method: 'POST',
  });
}

/**
 * 读取指定路径的构建师虚拟草稿文件详情（含 base_content 与 draft_content）。
 */
export function getArchitectFile(
  relPath: string,
  ref: DraftRef,
): Promise<ArchitectDraftFileDetail> {
  return apiRequest<ArchitectDraftFileDetail>(
    `/api/v1/architect/files/${encodePathSegments(relPath)}${draftQuery(ref)}`,
    { method: 'GET' },
  );
}

/**
 * 更新指定路径的构建师草稿文件（编辑正文、标记已审核、二次确认解锁或一键切换世界书解封）。
 */
export function updateArchitectFile(
  relPath: string,
  body: ArchitectUpdateFileRequest,
  ref: DraftRef,
): Promise<ArchitectUpdateFileResponse> {
  return apiRequest<ArchitectUpdateFileResponse>(
    `/api/v1/architect/files/${encodePathSegments(relPath)}${draftQuery(ref)}`,
    {
      method: 'PUT',
      body,
    },
  );
}

/**
 * 执行构建师草稿原子落盘（新建角色卡或增量更新已有角色卡）。
 */
export function commitArchitectSession(
  body: ArchitectCommitRequest,
  ref: DraftRef,
): Promise<ArchitectCommitResponse> {
  return apiRequest<ArchitectCommitResponse>(`/api/v1/architect/commit${draftQuery(ref)}`, {
    method: 'POST',
    body,
  });
}

/**
 * 放弃并彻底清空当前活跃构建师草稿会话（同步清理临时头像文件）。
 */
export function deleteArchitectSession(ref: DraftRef): Promise<ArchitectDeleteSessionResponse> {
  return apiRequest<ArchitectDeleteSessionResponse>(`/api/v1/architect/session${draftQuery(ref)}`, {
    method: 'DELETE',
  });
}

// =============================================================================
// 7. 扩展能力（对话编辑/搜索/导出、文件删除、Git历史、状态修正、媒体/技能删除、任务管理、统计与全量迁移）
// =============================================================================

export function editTurnAssistantText(
  cardId: string,
  turnId: string,
  text: string,
  debug = false,
): Promise<TurnRecord> {
  const qs = buildQueryString({ debug: debug ? 1 : undefined });
  return apiRequest<TurnRecord>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/${encodeURIComponent(turnId)}${qs}`,
    { method: 'PATCH', body: { text } },
  );
}

export function searchCardTurns(
  cardId: string,
  query: string,
  limit = 50,
): Promise<TurnSearchResponse> {
  const qs = buildQueryString({ q: query, limit });
  return apiRequest<TurnSearchResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/search${qs}`,
    { method: 'GET' },
  );
}

export function exportCardTurnsBlob(
  cardId: string,
  options?: { format?: 'markdown' | 'json'; includeThinking?: boolean },
): Promise<Blob> {
  const qs = buildQueryString({
    format: options?.format ?? 'markdown',
    include_thinking: options?.includeThinking ? true : undefined,
  });
  return apiFetchBlob(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/export${qs}`,
  );
}

export function deleteCardFile(
  cardId: string,
  filePath: string,
): Promise<DeleteCardFileResponse> {
  return apiRequest<DeleteCardFileResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/files/${encodePathSegments(filePath)}`,
    { method: 'DELETE' },
  );
}

export function listCardGitLog(
  cardId: string,
  params?: { limit?: number; debug?: boolean },
): Promise<CardGitLogResponse> {
  const qs = buildQueryString({
    limit: params?.limit ?? 50,
    debug: params?.debug ? 1 : undefined,
  });
  return apiRequest<CardGitLogResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/git/log${qs}`,
    { method: 'GET' },
  );
}

export function getCardGitDiff(
  cardId: string,
  commitSha: string,
  debug = false,
): Promise<CardGitDiffResponse> {
  const qs = buildQueryString({ debug: debug ? 1 : undefined });
  return apiRequest<CardGitDiffResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/git/diff/${encodeURIComponent(commitSha)}${qs}`,
    { method: 'GET' },
  );
}

export function patchCardStateManual(
  cardId: string,
  body: StateManualPatchRequest,
): Promise<CardStateResponse> {
  return apiRequest<CardStateResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/state`,
    { method: 'PATCH', body },
  );
}

export function deleteMediaAsset(mediaId: string): Promise<DeleteMediaResponse> {
  return apiRequest<DeleteMediaResponse>(
    `/api/v1/media/${encodeURIComponent(mediaId)}`,
    { method: 'DELETE' },
  );
}

export function regenerateTurnMedia(
  cardId: string,
  turnId: string,
  mediaId: string,
): Promise<RegenerateMediaResponse> {
  return apiRequest<RegenerateMediaResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/${encodeURIComponent(turnId)}/media/${encodeURIComponent(mediaId)}/regenerate`,
    { method: 'POST' },
  );
}

export function getSkillDetail(params: {
  name: string;
  card_id?: string;
  agent?: 'main' | 'back';
  file_path?: string;
}): Promise<SkillDetailResponse> {
  const qs = buildQueryString({
    name: params.name,
    card_id: params.card_id,
    agent: params.agent,
    file_path: params.file_path,
  });
  return apiRequest<SkillDetailResponse>(`/api/v1/skills/detail${qs}`, {
    method: 'GET',
  });
}

export function deleteSkill(params: {
  name: string;
  scope: 'global' | 'card';
  card_id?: string;
  agent?: 'main' | 'back';
}): Promise<DeleteSkillResponse> {
  const qs = buildQueryString({
    scope: params.scope,
    card_id: params.card_id,
    agent: params.agent,
  });
  return apiRequest<DeleteSkillResponse>(
    `/api/v1/skills/${encodeURIComponent(params.name)}${qs}`,
    { method: 'DELETE' },
  );
}

export function cancelJob(jobId: string): Promise<ScheduledJobRecord> {
  return apiRequest<ScheduledJobRecord>(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST' },
  );
}

export function clearJobsHistory(params?: {
  card_id?: string;
  status?: 'done' | 'cancelled' | 'failed';
}): Promise<ClearJobsHistoryResponse> {
  const qs = buildQueryString({
    card_id: params?.card_id,
    status: params?.status,
  });
  return apiRequest<ClearJobsHistoryResponse>(`/api/v1/jobs/history${qs}`, {
    method: 'DELETE',
  });
}

export function getUsageStats(params?: {
  days?: number;
  card_id?: string;
}): Promise<UsageStatsResponse> {
  const qs = buildQueryString({
    days: params?.days,
    card_id: params?.card_id,
  });
  return apiRequest<UsageStatsResponse>(`/api/v1/stats/usage${qs}`, {
    method: 'GET',
  });
}

export function exportCardBackupBlob(cardId: string): Promise<Blob> {
  return apiFetchBlob(`/api/v1/cards/${encodeURIComponent(cardId)}/export`);
}

export function importCardBackup(
  file: File,
  conflictStrategy: 'rename' | 'overwrite' = 'rename',
): Promise<ImportCardBackupResponse> {
  const form = new FormData();
  form.append('file', file, file.name);
  form.append('conflict_strategy', conflictStrategy);
  return apiRequest<ImportCardBackupResponse>('/api/v1/cards/import', {
    method: 'POST',
    body: form,
  });
}

export function exportFullBackupBlob(includeSecrets = true): Promise<Blob> {
  const qs = buildQueryString({ include_secrets: includeSecrets ? 1 : 0 });
  return apiFetchBlob(`/api/v1/backup/export${qs}`);
}

export function importFullBackup(
  file: File,
  mode: 'merge' | 'replace' = 'merge',
): Promise<ImportFullBackupResponse> {
  const form = new FormData();
  form.append('file', file, file.name);
  form.append('mode', mode);
  return apiRequest<ImportFullBackupResponse>('/api/v1/backup/import', {
    method: 'POST',
    body: form,
  });
}
