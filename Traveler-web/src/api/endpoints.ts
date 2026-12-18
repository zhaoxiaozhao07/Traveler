import { apiFetchBlob, apiRequest, buildQueryString } from '@/api/client';
import type {
  AbortTurnResponse,
  BatchCreateModelsResponse,
  CardConfigPatchRequest,
  CardFileEntry,
  CardFileReadResponse,
  CardFileWriteResponse,
  CardRecord,
  CompactTriggerResponse,
  DeleteResponse,
  DreamRunResponse,
  FetchProviderModelsResponse,
  HeartbeatTriggerResponse,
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
  ProbeJsonResponse,
  ProviderCreateRequest,
  ProviderPatchRequest,
  ProviderSafeRecord,
  RegenerateRequest,
  RescanCardsResponse,
  RetryFailedJobsResponse,
  RewindResponse,
  RuntimeSettings,
  RuntimeSettingsPatchRequest,
  ScheduledJobRecord,
  SkillRecord,
  SkillsRefreshResponse,
  SubmitTurnRequest,
  SyncEventsResponse,
  TurnRecord,
} from '@/api/types';
import { encodePathSegments } from '@/lib/utils';

// =============================================================================
// TanStack Query 统一缓存键（Query Keys）
// =============================================================================

export const queryKeys = {
  cards: ['cards'] as const,
  card: (cardId: string) => ['cards', cardId] as const,
  cardFiles: (cardId: string, path = '.') => ['cards', cardId, 'files', path] as const,
  cardFileContent: (cardId: string, filePath: string) =>
    ['cards', cardId, 'fileContent', filePath] as const,
  turns: (cardId: string) => ['cards', cardId, 'turns'] as const,
  providers: ['providers'] as const,
  models: (providerId?: string) =>
    providerId ? (['models', providerId] as const) : (['models'] as const),
  modelSlots: (scopeId: string) => ['model-slots', scopeId] as const,
  runtimeSettings: ['settings', 'runtime'] as const,
  media: (params?: MediaListQueryParams) => ['media', params ?? {}] as const,
  jobs: (params?: JobsListQueryParams) => ['jobs', params ?? {}] as const,
  skills: (params?: { card_id?: string; agent?: 'main' | 'back' }) =>
    ['skills', params ?? {}] as const,
  mcpServers: ['mcp', 'servers'] as const,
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

export function listCardFiles(
  cardId: string,
  path = '.',
): Promise<CardFileEntry[]> {
  const qs = buildQueryString({ path });
  return apiRequest<CardFileEntry[]>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/files${qs}`,
    { method: 'GET' },
  );
}

export function readCardFile(
  cardId: string,
  filePath: string,
): Promise<CardFileReadResponse> {
  return apiRequest<CardFileReadResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/files/${encodePathSegments(filePath)}`,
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

export function listTurns(
  cardId: string,
  params?: { before?: number; limit?: number },
): Promise<TurnRecord[]> {
  const qs = buildQueryString({
    before: params?.before,
    limit: params?.limit ?? 50,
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

export function reloadMcpServers(): Promise<MCPServerRecord[]> {
  return apiRequest<MCPServerRecord[]>('/api/v1/mcp/reload', { method: 'POST' });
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
