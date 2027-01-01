/**
 * Traveler Android 移动端全量 REST API 客户端封装与 TanStack Query Keys。
 * 100% 覆盖 Traveler-web/src/api/endpoints.ts 的全部接口，且 100% 仅通过 transportManager 通信，
 * 业务层对 Direct 直连模式与 Relay Noise_NK 加密中转模式完全无感知。
 */

import { unzipSync } from 'fflate';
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
  MultipartFilePart,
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
  SkillUploadItem,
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
import { transportManager } from '@/transport/TransportManager';
import { readFileAllBytes } from '@/transport/fileAdapter';
import { buildQueryString } from '@/transport/types';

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

/**
 * 为指定 QueryKey 附加当前后端 serverIdentityKey 前缀的辅助工具（可选按主机隔离缓存）。
 */
export function withServerKey<T extends readonly unknown[]>(
  key: T,
  serverIdentityKey: string = transportManager.getServerIdentityKey(),
): readonly [string, ...T] {
  return [serverIdentityKey, ...key] as const;
}

// =============================================================================
// 0. 健康检查
// =============================================================================

export function getHealth(): Promise<{ status: string }> {
  return transportManager.requestJson<{ status: string }>('/health', {
    method: 'GET',
  });
}

// =============================================================================
// 1. 角色卡与工作区文件
// =============================================================================

export function listCards(): Promise<CardRecord[]> {
  return transportManager.requestJson<CardRecord[]>('/api/v1/cards', {
    method: 'GET',
  });
}

export function rescanCards(): Promise<RescanCardsResponse> {
  return transportManager.requestJson<RescanCardsResponse>(
    '/api/v1/cards/rescan',
    { method: 'POST' },
  );
}

export function getCard(cardId: string): Promise<CardRecord> {
  return transportManager.requestJson<CardRecord>(
    `/api/v1/cards/${encodeURIComponent(cardId)}`,
    { method: 'GET' },
  );
}

/**
 * 彻底删除指定角色卡（中断活跃对话、级联清理数据库记录/FTS5/模型槽位/调度任务，并安全移除磁盘工作区与媒体目录）。
 */
export function deleteCard(cardId: string): Promise<DeleteCardResponse> {
  return transportManager.requestJson<DeleteCardResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}`,
    { method: 'DELETE' },
  );
}

export function patchCardConfig(
  cardId: string,
  body: CardConfigPatchRequest,
): Promise<CardRecord> {
  return transportManager.requestJson<CardRecord>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/config`,
    { method: 'PATCH', body },
  );
}

/**
 * 标记角色卡已读：清零前端 UI 未读红点计数并广播 card_updated(reason="read")，不影响后台心跳熔断计数。
 */
export function markCardRead(cardId: string): Promise<MarkCardReadResponse> {
  return transportManager.requestJson<MarkCardReadResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/read`,
    { method: 'POST' },
  );
}

/**
 * 获取角色卡当前结构化状态与 Schema 定义（普通模式自动过滤 hidden 字段，debug=true 返回全量字段）。
 */
export function getCardState(
  cardId: string,
  debug = false,
): Promise<CardStateResponse> {
  return transportManager.requestJson<CardStateResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/state`,
    { method: 'GET', query: { debug: debug ? 1 : undefined } },
  );
}

export function listCardFiles(
  cardId: string,
  path = '.',
  debug = false,
): Promise<CardFileEntry[]> {
  return transportManager.requestJson<CardFileEntry[]>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/files`,
    { method: 'GET', query: { path, debug: debug ? 1 : undefined } },
  );
}

export function readCardFile(
  cardId: string,
  filePath: string,
  debug = false,
): Promise<CardFileReadResponse> {
  return transportManager.requestJson<CardFileReadResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/files/${encodePathSegments(filePath)}`,
    { method: 'GET', query: { debug: debug ? 1 : undefined } },
  );
}

export function writeCardFile(
  cardId: string,
  filePath: string,
  content: string,
): Promise<CardFileWriteResponse> {
  return transportManager.requestJson<CardFileWriteResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/files/${encodePathSegments(filePath)}`,
    { method: 'PUT', body: { content } },
  );
}

// =============================================================================
// 2. 对话、重生成、中断与时空回溯
// =============================================================================

export function predictPlayerInput(
  cardId: string,
  body: PredictPlayerInputRequest = {},
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<PredictPlayerInputResponse> {
  return transportManager.requestJson<PredictPlayerInputResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/predict-input`,
    {
      method: 'POST',
      body,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs ?? 60_000,
    },
  );
}

export function predictPlayerDirections(
  cardId: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<PredictPlayerDirectionsResponse> {
  return transportManager.requestJson<PredictPlayerDirectionsResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/predict-directions`,
    {
      method: 'POST',
      signal: options?.signal,
      timeoutMs: options?.timeoutMs ?? 45_000,
    },
  );
}

export function listTurns(
  cardId: string,
  params?: { before?: number; limit?: number; debug?: boolean },
): Promise<TurnRecord[]> {
  return transportManager.requestJson<TurnRecord[]>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns`,
    {
      method: 'GET',
      query: {
        before: params?.before,
        limit: params?.limit ?? 50,
        debug: params?.debug ? 1 : undefined,
      },
    },
  );
}

export function submitTurn(
  cardId: string,
  body: SubmitTurnRequest,
  signal?: AbortSignal,
  options?: { debug?: boolean },
): Promise<TurnRecord> {
  return transportManager.requestJson<TurnRecord>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns`,
    {
      method: 'POST',
      body,
      signal,
      query: { debug: options?.debug ? 1 : undefined },
    },
  );
}

export function abortTurn(cardId: string): Promise<AbortTurnResponse> {
  return transportManager.requestJson<AbortTurnResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/abort`,
    { method: 'POST' },
  );
}

export function regenerateTurn(
  cardId: string,
  body: RegenerateRequest,
  signal?: AbortSignal,
  options?: { debug?: boolean },
): Promise<TurnRecord> {
  return transportManager.requestJson<TurnRecord>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/regenerate`,
    {
      method: 'POST',
      body,
      signal,
      query: { debug: options?.debug ? 1 : undefined },
    },
  );
}

export function selectTurnVariant(
  cardId: string,
  turnId: string,
  index: number,
  debug = false,
): Promise<TurnRecord> {
  return transportManager.requestJson<TurnRecord>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/${encodeURIComponent(turnId)}/variant`,
    {
      method: 'POST',
      query: { debug: debug ? 1 : undefined },
      body: { index },
    },
  );
}

export function rewindCard(
  cardId: string,
  targetTurnIndex: number,
): Promise<RewindResponse> {
  return transportManager.requestJson<RewindResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/rewind`,
    { method: 'POST', body: { target_turn_index: targetTurnIndex } },
  );
}

// =============================================================================
// 3. 供应商、模型与热更新槽位
// =============================================================================

export function listProviders(): Promise<ProviderSafeRecord[]> {
  return transportManager.requestJson<ProviderSafeRecord[]>('/api/v1/providers', {
    method: 'GET',
  });
}

export function createProvider(
  body: ProviderCreateRequest,
): Promise<ProviderSafeRecord> {
  return transportManager.requestJson<ProviderSafeRecord>('/api/v1/providers', {
    method: 'POST',
    body,
  });
}

export function patchProvider(
  providerId: string,
  body: ProviderPatchRequest,
): Promise<ProviderSafeRecord> {
  return transportManager.requestJson<ProviderSafeRecord>(
    `/api/v1/providers/${encodeURIComponent(providerId)}`,
    { method: 'PATCH', body },
  );
}

export function deleteProvider(
  providerId: string,
  force = false,
): Promise<DeleteResponse> {
  return transportManager.requestJson<DeleteResponse>(
    `/api/v1/providers/${encodeURIComponent(providerId)}`,
    { method: 'DELETE', query: { force: force ? true : undefined } },
  );
}

export function fetchProviderModels(
  providerId: string,
): Promise<FetchProviderModelsResponse> {
  return transportManager.requestJson<FetchProviderModelsResponse>(
    `/api/v1/providers/${encodeURIComponent(providerId)}/fetch-models`,
    { method: 'POST' },
  );
}

export function probeProviderModelJson(
  providerId: string,
  modelName: string,
): Promise<ProbeJsonResponse> {
  return transportManager.requestJson<ProbeJsonResponse>(
    `/api/v1/providers/${encodeURIComponent(providerId)}/probe-json`,
    { method: 'POST', body: { model_name: modelName } },
  );
}

export function probeRegisteredModelJson(
  modelId: string,
  apply = true,
): Promise<ProbeJsonResponse> {
  return transportManager.requestJson<ProbeJsonResponse>(
    `/api/v1/models/${encodePathSegments(modelId)}/probe-json`,
    { method: 'POST', query: { apply } },
  );
}

export function listModels(providerId?: string): Promise<ModelRecord[]> {
  return transportManager.requestJson<ModelRecord[]>('/api/v1/models', {
    method: 'GET',
    query: { provider_id: providerId },
  });
}

export function createModel(body: ModelCreateRequest): Promise<ModelRecord> {
  return transportManager.requestJson<ModelRecord>('/api/v1/models', {
    method: 'POST',
    body,
  });
}

export function batchCreateModels(
  models: ModelCreateRequest[],
): Promise<BatchCreateModelsResponse> {
  return transportManager.requestJson<BatchCreateModelsResponse>(
    '/api/v1/models/batch',
    { method: 'POST', body: { models } },
  );
}

export function patchModel(
  modelId: string,
  body: ModelPatchRequest,
): Promise<ModelRecord> {
  return transportManager.requestJson<ModelRecord>(
    `/api/v1/models/${encodePathSegments(modelId)}`,
    { method: 'PATCH', body },
  );
}

export function deleteModel(
  modelId: string,
  force = false,
): Promise<DeleteResponse> {
  return transportManager.requestJson<DeleteResponse>(
    `/api/v1/models/${encodePathSegments(modelId)}`,
    { method: 'DELETE', query: { force: force ? true : undefined } },
  );
}

export function getModelSlots(scopeId: string): Promise<ModelSlotRecord[]> {
  return transportManager.requestJson<ModelSlotRecord[]>(
    `/api/v1/model-slots/${encodeURIComponent(scopeId)}`,
    { method: 'GET' },
  );
}

export function putModelSlots(
  scopeId: string,
  slots: ModelSlotItemRequest[],
): Promise<ModelSlotRecord[]> {
  return transportManager.requestJson<ModelSlotRecord[]>(
    `/api/v1/model-slots/${encodeURIComponent(scopeId)}`,
    { method: 'PUT', body: { slots } },
  );
}

// =============================================================================
// 4. 全局运行策略设置
// =============================================================================

export function getRuntimeSettings(): Promise<RuntimeSettings> {
  return transportManager.requestJson<RuntimeSettings>(
    '/api/v1/settings/runtime',
    { method: 'GET' },
  );
}

export function patchRuntimeSettings(
  body: RuntimeSettingsPatchRequest,
): Promise<RuntimeSettings> {
  return transportManager.requestJson<RuntimeSettings>(
    '/api/v1/settings/runtime',
    { method: 'PATCH', body },
  );
}

export function getAgentPinnedPrompts(): Promise<AgentPinnedPromptsResponse> {
  return transportManager.requestJson<AgentPinnedPromptsResponse>(
    '/api/v1/settings/agent-prompts',
    { method: 'GET' },
  );
}

export function patchAgentPinnedPrompts(
  body: AgentPinnedPromptsPatchRequest,
): Promise<AgentPinnedPromptsResponse> {
  return transportManager.requestJson<AgentPinnedPromptsResponse>(
    '/api/v1/settings/agent-prompts',
    { method: 'PATCH', body },
  );
}

// =============================================================================
// 4.2 酒馆文风预设（Style Presets）
// =============================================================================

export function listStylePresets(): Promise<StylePresetListResponse> {
  return transportManager.requestJson<StylePresetListResponse>(
    '/api/v1/style-presets',
    { method: 'GET' },
  );
}

export function getStylePresetDetail(
  presetId: string,
): Promise<StylePresetDetail> {
  return transportManager.requestJson<StylePresetDetail>(
    `/api/v1/style-presets/${encodeURIComponent(presetId)}`,
    { method: 'GET' },
  );
}

export function importStylePresetFile(
  file: Omit<MultipartFilePart, 'fieldName'> & { fieldName?: string },
  options?: { name?: string; setAsDefault?: boolean },
): Promise<StylePresetDetail> {
  const fields: Record<string, string> = {};
  if (options?.name) {
    fields.name = options.name;
  }
  if (options?.setAsDefault !== undefined) {
    fields.set_as_default = options.setAsDefault ? 'true' : 'false';
  }
  return transportManager.uploadMultipart<StylePresetDetail>(
    '/api/v1/style-presets/import',
    {
      method: 'POST',
      fields,
      files: [
        {
          fieldName: file.fieldName ?? 'file',
          fileUri: file.fileUri,
          bytes: file.bytes,
          fileName: file.fileName || 'preset.json',
          mimeType: file.mimeType || 'application/json',
          sizeBytes: file.sizeBytes,
        },
      ],
    },
  );
}

export function patchStylePreset(
  presetId: string,
  body: StylePresetPatchRequest,
): Promise<StylePresetDetail> {
  return transportManager.requestJson<StylePresetDetail>(
    `/api/v1/style-presets/${encodeURIComponent(presetId)}`,
    { method: 'PATCH', body },
  );
}

export function deleteStylePreset(
  presetId: string,
): Promise<{ deleted: boolean; id: string }> {
  return transportManager.requestJson<{ deleted: boolean; id: string }>(
    `/api/v1/style-presets/${encodeURIComponent(presetId)}`,
    { method: 'DELETE' },
  );
}

export async function downloadStylePresetToFile(
  presetId: string,
  destUri: string,
) {
  return transportManager.downloadToFile(
    `/api/v1/style-presets/${encodeURIComponent(presetId)}/export`,
    destUri,
  );
}

// =============================================================================
// 4.5 远程中转（Relay）配置与移动设备配对
// =============================================================================

export function getRelayStatus(): Promise<RelayStatusResponse> {
  return transportManager.requestJson<RelayStatusResponse>(
    '/api/v1/relay/status',
    { method: 'GET' },
  );
}

export function patchRelayConfig(
  body: RelayConfigPatchRequest,
): Promise<RelayStatusResponse> {
  return transportManager.requestJson<RelayStatusResponse>(
    '/api/v1/relay/config',
    { method: 'PATCH', body },
  );
}

export function rotateRelayIdentity(
  body: RelayRotateIdentityRequest = {
    rotate_server_id: true,
    rotate_keypair: true,
  },
): Promise<RelayStatusResponse> {
  return transportManager.requestJson<RelayStatusResponse>(
    '/api/v1/relay/rotate-identity',
    { method: 'POST', body },
  );
}

export function getRelayPairingOffer(
  params: RelayPairingOfferParams,
): Promise<RelayPairingOfferResponse> {
  return transportManager.requestJson<RelayPairingOfferResponse>(
    '/api/v1/relay/pairing-offer',
    {
      method: 'GET',
      query: {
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
      },
    },
  );
}

// =============================================================================
// 5. 运维任务、心跳、做梦、压缩、技能、MCP、多媒体与离线增量同步
// =============================================================================

export function triggerDream(cardId: string): Promise<DreamRunResponse> {
  return transportManager.requestJson<DreamRunResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/dream`,
    { method: 'POST' },
  );
}

export function triggerCompact(
  cardId: string,
  force = true,
): Promise<CompactTriggerResponse> {
  return transportManager.requestJson<CompactTriggerResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/compact`,
    { method: 'POST', query: { force } },
  );
}

export function triggerHeartbeat(
  cardId: string,
): Promise<HeartbeatTriggerResponse> {
  return transportManager.requestJson<HeartbeatTriggerResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/heartbeat/trigger`,
    { method: 'POST' },
  );
}

export function listJobs(
  params?: JobsListQueryParams,
): Promise<ScheduledJobRecord[]> {
  return transportManager.requestJson<ScheduledJobRecord[]>('/api/v1/jobs', {
    method: 'GET',
    query: {
      card_id: params?.card_id,
      job_type: params?.job_type,
      status: params?.status,
      limit: params?.limit,
      offset: params?.offset,
    },
  });
}

export function retryJob(
  jobId: string,
  runNow = false,
): Promise<ScheduledJobRecord> {
  return transportManager.requestJson<ScheduledJobRecord>(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/retry`,
    { method: 'POST', query: { run_now: runNow } },
  );
}

export function retryFailedJobs(params?: {
  card_id?: string;
  job_type?: JobType;
}): Promise<RetryFailedJobsResponse> {
  return transportManager.requestJson<RetryFailedJobsResponse>(
    '/api/v1/jobs/retry-failed',
    {
      method: 'POST',
      query: {
        card_id: params?.card_id,
        job_type: params?.job_type,
      },
    },
  );
}

export function listSkills(params?: {
  card_id?: string;
  agent?: 'main' | 'back';
}): Promise<SkillRecord[]> {
  return transportManager.requestJson<SkillRecord[]>('/api/v1/skills', {
    method: 'GET',
    query: {
      card_id: params?.card_id,
      agent: params?.agent,
    },
  });
}

export function refreshSkills(params?: {
  card_id?: string;
  agent?: 'main' | 'back';
}): Promise<SkillsRefreshResponse> {
  return transportManager.requestJson<SkillsRefreshResponse>(
    '/api/v1/skills/refresh',
    {
      method: 'POST',
      query: {
        card_id: params?.card_id,
        agent: params?.agent,
      },
    },
  );
}

function guessSkillFileMimeType(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return 'text/markdown';
  }
  if (lower.endsWith('.json')) {
    return 'application/json';
  }
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
    return 'text/yaml';
  }
  if (lower.endsWith('.py')) {
    return 'text/x-python';
  }
  if (lower.endsWith('.sh')) {
    return 'text/x-shellscript';
  }
  if (lower.endsWith('.txt')) {
    return 'text/plain';
  }
  return 'application/octet-stream';
}

const MAX_SKILL_ZIP_FILES = 500;
const MAX_SKILL_ZIP_TOTAL_BYTES = 35 * 1024 * 1024; // 35 MiB 解压总字节硬上限（防止 Zip Bomb 导致 OOM）
const IGNORED_SKILL_ZIP_DIRS = new Set([
  '__MACOSX',
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
]);

/**
 * 将 .zip 技能压缩包字节在内存中通过 fflate 解压为 SkillUploadItem 列表。
 * 内置客户端安全护栏：
 * 1. 拦截含 `..`、空字节或 Windows 盘符前缀的路径穿越条目；
 * 2. 自动忽略目录项、__MACOSX、.DS_Store、.git、node_modules、__pycache__ 等杂项；
 * 3. 限制总文件数（<= 500）与解压总字节数（<= 35 MiB），防恶意 Zip Bomb 撑爆手机内存。
 */
export function extractSkillItemsFromZipBytes(zipBytes: Uint8Array): SkillUploadItem[] {
  if (zipBytes.byteLength > MAX_SKILL_ZIP_TOTAL_BYTES) {
    throw new Error('技能压缩包体积超过 35 MB 上限');
  }

  let extractedCount = 0;
  let extractedTotalBytes = 0;
  let zipError: string | null = null;

  const entries = unzipSync(zipBytes, {
    filter: (file) => {
      const normalized = file.name.replace(/\\/g, '/');
      if (!normalized || normalized.endsWith('/')) {
        return false;
      }
      if (normalized.includes('\0') || /^[A-Za-z]:/.test(normalized) || normalized.startsWith('/')) {
        zipError = `技能压缩包包含不安全的绝对或盘符路径：${file.name}`;
        return false;
      }
      const segments = normalized.split('/').filter(Boolean);
      if (segments.some((seg) => seg === '..' || seg === '.')) {
        zipError = `技能压缩包包含非法路径穿越条目：${file.name}`;
        return false;
      }
      if (
        segments.some((seg) => IGNORED_SKILL_ZIP_DIRS.has(seg)) ||
        segments[segments.length - 1] === '.DS_Store'
      ) {
        return false;
      }
      extractedCount += 1;
      if (extractedCount > MAX_SKILL_ZIP_FILES) {
        zipError = `技能压缩包有效文件数量超过上限（最多 ${MAX_SKILL_ZIP_FILES} 个）`;
        return false;
      }
      extractedTotalBytes += file.originalSize || 0;
      if (extractedTotalBytes > MAX_SKILL_ZIP_TOTAL_BYTES) {
        zipError = '技能压缩包解压后总体积超过 35 MB 上限，已拦截以防内存溢出';
        return false;
      }
      return true;
    },
  });

  if (zipError) {
    throw new Error(zipError);
  }

  const items: SkillUploadItem[] = [];
  let actualTotalBytes = 0;

  for (const [rawPath, content] of Object.entries(entries)) {
    const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || normalized.endsWith('/')) {
      continue;
    }
    actualTotalBytes += content.byteLength;
    if (actualTotalBytes > MAX_SKILL_ZIP_TOTAL_BYTES) {
      throw new Error('技能压缩包解压后总体积超过 35 MB 上限，已拦截以防内存溢出');
    }
    const segs = normalized.split('/').filter(Boolean);
    const fileName = segs[segs.length - 1] ?? 'file';
    items.push({
      relativePath: normalized,
      fileName,
      mimeType: guessSkillFileMimeType(fileName),
      bytes: content,
    });
  }

  return items;
}

export interface ImportSkillsFolderParams {
  target_scope: 'global' | 'card';
  card_id?: string;
  agent?: 'main' | 'back' | 'both';
  overwrite?: boolean;
  /** 直接传入多文件列表 */
  items?: SkillUploadItem[];
  /** 或传入 .zip 技能压缩包（自动通过 fflate 在内存解压提取全部相对路径与文件） */
  zipFile?: { fileUri?: string; bytes?: Uint8Array };
  onProgress?: (sentBytes: number, totalBytes: number) => void;
  signal?: AbortSignal;
}

/**
 * 导入 Skills 文件夹或 .zip 压缩包（全链路走 transportManager.uploadMultipart，同时兼容直连与 Relay 分块流）。
 */
export async function importSkillsFolder(
  params: ImportSkillsFolderParams,
): Promise<ImportSkillsResponse> {
  let uploadItems: SkillUploadItem[] = params.items ? [...params.items] : [];

  if (params.zipFile) {
    const zipBytes = params.zipFile.bytes
      ? params.zipFile.bytes
      : params.zipFile.fileUri
        ? await readFileAllBytes(params.zipFile.fileUri)
        : null;
    if (!zipBytes || zipBytes.byteLength === 0) {
      throw new Error('技能压缩包为空或无法读取');
    }
    uploadItems = extractSkillItemsFromZipBytes(zipBytes);
  }

  if (uploadItems.length === 0) {
    throw new Error('请至少选择一个有效的 Skill 文件或包含文件的压缩包');
  }

  const fields: Record<string, string> = {
    target_scope: params.target_scope,
    overwrite: String(Boolean(params.overwrite)),
    relative_paths: JSON.stringify(uploadItems.map((item) => item.relativePath)),
  };
  if (params.target_scope === 'card' && params.card_id) {
    fields.card_id = params.card_id;
    fields.agent = params.agent ?? 'main';
  }

  const files: MultipartFilePart[] = uploadItems.map((item) => ({
    fieldName: 'files',
    fileUri: item.fileUri,
    bytes: item.bytes,
    fileName: item.fileName,
    mimeType: item.mimeType || guessSkillFileMimeType(item.fileName),
  }));

  return transportManager.uploadMultipart<ImportSkillsResponse>(
    '/api/v1/skills/import',
    {
      method: 'POST',
      fields,
      files,
      onProgress: params.onProgress,
      signal: params.signal,
    },
  );
}

export function listMcpServers(): Promise<MCPServerRecord[]> {
  return transportManager.requestJson<MCPServerRecord[]>('/api/v1/mcp/servers', {
    method: 'GET',
  });
}

export function upsertMcpServer(
  serverId: string,
  config: MCPServerConfigPayload,
): Promise<MCPServerMutationResponse> {
  return transportManager.requestJson<MCPServerMutationResponse>(
    `/api/v1/mcp/servers/${encodeURIComponent(serverId)}`,
    { method: 'PUT', body: config },
  );
}

export function deleteMcpServer(
  serverId: string,
): Promise<MCPServerDeleteResponse> {
  return transportManager.requestJson<MCPServerDeleteResponse>(
    `/api/v1/mcp/servers/${encodeURIComponent(serverId)}`,
    { method: 'DELETE' },
  );
}

export function reconnectMcpServer(
  serverId: string,
): Promise<MCPServerMutationResponse> {
  return transportManager.requestJson<MCPServerMutationResponse>(
    `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/reconnect`,
    { method: 'POST' },
  );
}

export function setMcpServerEnabled(
  serverId: string,
  enabled: boolean,
): Promise<MCPServerMutationResponse> {
  return transportManager.requestJson<MCPServerMutationResponse>(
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
  return transportManager.requestJson<MCPServerMutationResponse>(
    `/api/v1/mcp/servers/${encodeURIComponent(serverId)}/tools/${encodeURIComponent(toolName)}`,
    {
      method: 'PATCH',
      body: { enabled },
    },
  );
}

export function reloadMcpServers(): Promise<MCPServerRecord[]> {
  return transportManager.requestJson<MCPServerRecord[]>('/api/v1/mcp/reload', {
    method: 'POST',
  });
}

export function getImageMcpStatus(): Promise<ImageMcpRuntimeStatus> {
  return transportManager.requestJson<ImageMcpRuntimeStatus>(
    '/api/v1/mcp/image-status',
    { method: 'GET' },
  );
}

export function probeImageMcpStatus(): Promise<ImageMcpRuntimeStatus> {
  return transportManager.requestJson<ImageMcpRuntimeStatus>(
    '/api/v1/mcp/image-status/probe',
    { method: 'POST' },
  );
}

export function getSyncEvents(params?: {
  after_seq?: number;
  limit?: number;
}): Promise<SyncEventsResponse> {
  return transportManager.requestJson<SyncEventsResponse>('/api/v1/sync', {
    method: 'GET',
    query: {
      after_seq: params?.after_seq ?? 0,
      limit: params?.limit ?? 200,
    },
  });
}

/**
 * 分页查询媒体资产列表（兼容后端返回分页对象或纯数组，提供 total 与 has_more 元信息）。
 */
export async function listMediaPage(
  params?: MediaListQueryParams,
): Promise<MediaListPageResponse> {
  const raw = await transportManager.requestJson<
    MediaAssetWithUrl[] | MediaListPageResponse
  >('/api/v1/media', {
    method: 'GET',
    query: {
      card_id: params?.card_id,
      status: params?.status,
      source: params?.source,
      limit: params?.limit,
      offset: params?.offset,
    },
  });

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

export async function listMedia(
  params?: MediaListQueryParams,
): Promise<MediaAssetWithUrl[]> {
  const page = await listMediaPage(params);
  return page.items;
}

export function getMediaUrl(mediaId: string): string {
  return `/api/v1/media/${encodeURIComponent(mediaId)}`;
}

/**
 * 上传聊天图片或其他媒体文件（全链路走 transportManager.uploadMultipart）。
 */
export function uploadMedia(
  cardId: string,
  file: Omit<MultipartFilePart, 'fieldName'> & { fieldName?: string },
  options?: {
    turnId?: string;
    onProgress?: (sentBytes: number, totalBytes: number) => void;
    signal?: AbortSignal;
  },
): Promise<MediaAssetWithUrl> {
  const fields: Record<string, string> = { card_id: cardId };
  if (options?.turnId) {
    fields.turn_id = options.turnId;
  }

  return transportManager.uploadMultipart<MediaAssetWithUrl>(
    '/api/v1/media/upload',
    {
      method: 'POST',
      fields,
      files: [
        {
          fieldName: file.fieldName ?? 'file',
          fileUri: file.fileUri,
          bytes: file.bytes,
          fileName: file.fileName || 'upload.png',
          mimeType: file.mimeType || 'image/png',
          sizeBytes: file.sizeBytes,
        },
      ],
      onProgress: options?.onProgress,
      signal: options?.signal,
    },
  );
}

// =============================================================================
// 6. 角色卡构建师工作台（Architect）
// =============================================================================

function draftQuery(ref: DraftRef): string {
  if (!ref?.id || !Number.isInteger(ref.revision)) throw new Error('缺少草稿版本，请刷新构建师');
  return buildQueryString({ session_id: ref.id, revision: ref.revision });
}

export function getArchitectSession(): Promise<ArchitectSessionResponse> {
  return transportManager.requestJson<ArchitectSessionResponse>(
    '/api/v1/architect/session',
    { method: 'GET' },
  );
}

export function getArchitectAvatarUrl(version?: number | string): string {
  const qs = buildQueryString({ v: version });
  return `/api/v1/architect/avatar${qs}`;
}

/**
 * 开启新的构建师草稿会话：
 * - 含上传文件时走 transportManager.uploadMultipart（Relay 自动 256KiB 流式分块上传）；
 * - 无文件时走标准 JSON 请求。
 */
export function startArchitectSession(
  params: ArchitectStartSessionParams,
  previous: DraftRef | null = null,
): Promise<ArchitectSessionResponse> {
  const url = `/api/v1/architect/session/start${previous ? draftQuery(previous) : ''}`;
  if (params.file) {
    const fields: Record<string, string> = {
      mode: params.mode,
    };
    if (params.card_id) {
      fields.card_id = params.card_id;
    }
    if (params.force !== undefined) {
      fields.force = String(Boolean(params.force));
    }
    if (params.model_id) {
      fields.model_id = params.model_id;
    }
    if (params.player_name) {
      fields.player_name = params.player_name;
    }
    if (params.initial_idea) {
      fields.initial_idea = params.initial_idea;
    }

    return transportManager.uploadMultipart<ArchitectSessionResponse>(
      url,
      {
        method: 'POST',
        fields,
        files: [
          {
            fieldName: params.file.fieldName ?? 'file',
            fileUri: params.file.fileUri,
            bytes: params.file.bytes,
            fileName: params.file.fileName,
            mimeType: params.file.mimeType || 'application/octet-stream',
            sizeBytes: params.file.sizeBytes,
          },
        ],
        onProgress: params.onProgress,
        signal: params.signal,
      },
    );
  }

  return transportManager.requestJson<ArchitectSessionResponse>(
    url,
    {
      method: 'POST',
      body: {
        mode: params.mode,
        card_id: params.card_id ?? undefined,
        force: params.force ?? false,
        model_id: params.model_id ?? undefined,
        player_name: params.player_name ?? undefined,
        initial_idea: params.initial_idea ?? undefined,
      },
      signal: params.signal,
    },
  );
}

export function selectCardGreeting(
  cardId: string,
  index: number,
): Promise<SelectCardGreetingResponse> {
  return transportManager.requestJson<SelectCardGreetingResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/greeting/select`,
    {
      method: 'POST',
      body: { index },
    },
  );
}

export function listGalleryCards(params?: {
  limit?: number;
  offset?: number;
}): Promise<STCardGalleryListResponse> {
  return transportManager.requestJson<STCardGalleryListResponse>(
    '/api/v1/gallery/cards',
    {
      method: 'GET',
      query: {
        limit: params?.limit ?? 100,
        offset: params?.offset ?? 0,
      },
    },
  );
}

export function uploadGalleryCard(
  file: Omit<MultipartFilePart, 'fieldName'> & { fieldName?: string },
  options?: {
    cardId?: string | null;
    onProgress?: (sentBytes: number, totalBytes: number) => void;
    signal?: AbortSignal;
  },
): Promise<STCardGalleryItem> {
  const fields: Record<string, string> = {};
  if (options?.cardId) {
    fields.card_id = options.cardId;
  }
  return transportManager.uploadMultipart<STCardGalleryItem>(
    '/api/v1/gallery/cards/upload',
    {
      method: 'POST',
      fields,
      files: [
        {
          fieldName: file.fieldName ?? 'file',
          fileUri: file.fileUri,
          bytes: file.bytes,
          fileName: file.fileName,
          mimeType: file.mimeType || 'application/octet-stream',
          sizeBytes: file.sizeBytes,
        },
      ],
      onProgress: options?.onProgress,
      signal: options?.signal,
    },
  );
}

export function deleteGalleryCard(
  itemId: string,
): Promise<{ deleted: boolean; file_removed: boolean; id: string }> {
  return transportManager.requestJson<{
    deleted: boolean;
    file_removed: boolean;
    id: string;
  }>(`/api/v1/gallery/cards/${encodeURIComponent(itemId)}`, {
    method: 'DELETE',
  });
}

export async function downloadGalleryCardToFile(
  itemId: string,
  destUri: string,
) {
  return transportManager.downloadToFile(
    `/api/v1/gallery/cards/${encodeURIComponent(itemId)}/download`,
    destUri,
  );
}

export function patchArchitectSession(
  body: ArchitectPatchSessionRequest,
  ref: DraftRef,
): Promise<ArchitectSessionResponse> {
  return transportManager.requestJson<ArchitectSessionResponse>(
    `/api/v1/architect/session${draftQuery(ref)}`,
    { method: 'PATCH', body },
  );
}

/**
 * 手工上传替换当前构建师会话的候选头像图片（全链路走 transportManager.uploadMultipart）。
 */
export function uploadArchitectAvatar(
  file: Omit<MultipartFilePart, 'fieldName'> & { fieldName?: string },
  ref: DraftRef,
  options?: {
    onProgress?: (sentBytes: number, totalBytes: number) => void;
    signal?: AbortSignal;
  },
): Promise<ArchitectSessionResponse> {
  return transportManager.uploadMultipart<ArchitectSessionResponse>(
    `/api/v1/architect/session${draftQuery(ref)}`,
    {
      method: 'PATCH',
      files: [
        {
          fieldName: file.fieldName ?? 'avatar_file',
          fileUri: file.fileUri,
          bytes: file.bytes,
          fileName: file.fileName || 'avatar.png',
          mimeType: file.mimeType || 'image/png',
          sizeBytes: file.sizeBytes,
        },
      ],
      onProgress: options?.onProgress,
      signal: options?.signal,
    },
  );
}

export function sendArchitectChat(
  body: ArchitectChatRequest,
  ref: DraftRef,
  signal?: AbortSignal,
): Promise<ArchitectChatResponse> {
  return transportManager.requestJson<ArchitectChatResponse>(
    `/api/v1/architect/session/chat${draftQuery(ref)}`,
    { method: 'POST', body, signal },
  );
}

export function abortArchitectChat(ref: DraftRef): Promise<ArchitectAbortResponse> {
  return transportManager.requestJson<ArchitectAbortResponse>(
    `/api/v1/architect/session/abort${draftQuery(ref)}`,
    { method: 'POST' },
  );
}

export function getArchitectFile(
  relPath: string,
  ref: DraftRef,
): Promise<ArchitectDraftFileDetail> {
  return transportManager.requestJson<ArchitectDraftFileDetail>(
    `/api/v1/architect/files/${encodePathSegments(relPath)}${draftQuery(ref)}`,
    { method: 'GET' },
  );
}

export function updateArchitectFile(
  relPath: string,
  body: ArchitectUpdateFileRequest,
  ref: DraftRef,
): Promise<ArchitectUpdateFileResponse> {
  return transportManager.requestJson<ArchitectUpdateFileResponse>(
    `/api/v1/architect/files/${encodePathSegments(relPath)}${draftQuery(ref)}`,
    { method: 'PUT', body },
  );
}

export function commitArchitectSession(
  body: ArchitectCommitRequest,
  ref: DraftRef,
): Promise<ArchitectCommitResponse> {
  return transportManager.requestJson<ArchitectCommitResponse>(
    `/api/v1/architect/commit${draftQuery(ref)}`,
    { method: 'POST', body },
  );
}

export function deleteArchitectSession(ref: DraftRef): Promise<ArchitectDeleteSessionResponse> {
  return transportManager.requestJson<ArchitectDeleteSessionResponse>(
    `/api/v1/architect/session${draftQuery(ref)}`,
    { method: 'DELETE' },
  );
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
  return transportManager.requestJson<TurnRecord>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/${encodeURIComponent(turnId)}`,
    { method: 'PATCH', query: { debug: debug ? 1 : undefined }, body: { text } },
  );
}

export function searchCardTurns(
  cardId: string,
  query: string,
  limit = 50,
): Promise<TurnSearchResponse> {
  return transportManager.requestJson<TurnSearchResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/search`,
    { method: 'GET', query: { q: query, limit } },
  );
}

export async function downloadCardTurnsToFile(
  cardId: string,
  destUri: string,
  options?: { format?: 'markdown' | 'json'; includeThinking?: boolean },
) {
  const qs = buildQueryString({
    format: options?.format ?? 'markdown',
    include_thinking: options?.includeThinking ? true : undefined,
  });
  return transportManager.downloadToFile(
    `/api/v1/cards/${encodeURIComponent(cardId)}/turns/export${qs}`,
    destUri,
  );
}

export function deleteCardFile(
  cardId: string,
  filePath: string,
): Promise<DeleteCardFileResponse> {
  return transportManager.requestJson<DeleteCardFileResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/files/${encodePathSegments(filePath)}`,
    { method: 'DELETE' },
  );
}

export function listCardGitLog(
  cardId: string,
  params?: { limit?: number; debug?: boolean },
): Promise<CardGitLogResponse> {
  return transportManager.requestJson<CardGitLogResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/git/log`,
    {
      method: 'GET',
      query: {
        limit: params?.limit ?? 50,
        debug: params?.debug ? 1 : undefined,
      },
    },
  );
}

export function getCardGitDiff(
  cardId: string,
  commitSha: string,
  debug = false,
): Promise<CardGitDiffResponse> {
  return transportManager.requestJson<CardGitDiffResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/git/diff/${encodeURIComponent(commitSha)}`,
    { method: 'GET', query: { debug: debug ? 1 : undefined } },
  );
}

export function patchCardStateManual(
  cardId: string,
  body: StateManualPatchRequest,
): Promise<CardStateResponse> {
  return transportManager.requestJson<CardStateResponse>(
    `/api/v1/cards/${encodeURIComponent(cardId)}/state`,
    { method: 'PATCH', body },
  );
}

export function deleteMediaAsset(mediaId: string): Promise<DeleteMediaResponse> {
  return transportManager.requestJson<DeleteMediaResponse>(
    `/api/v1/media/${encodeURIComponent(mediaId)}`,
    { method: 'DELETE' },
  );
}

export function regenerateTurnMedia(
  cardId: string,
  turnId: string,
  mediaId: string,
): Promise<RegenerateMediaResponse> {
  return transportManager.requestJson<RegenerateMediaResponse>(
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
  return transportManager.requestJson<SkillDetailResponse>(
    '/api/v1/skills/detail',
    {
      method: 'GET',
      query: {
        name: params.name,
        card_id: params.card_id,
        agent: params.agent,
        file_path: params.file_path,
      },
    },
  );
}

export function deleteSkill(params: {
  name: string;
  scope: 'global' | 'card';
  card_id?: string;
  agent?: 'main' | 'back';
}): Promise<DeleteSkillResponse> {
  return transportManager.requestJson<DeleteSkillResponse>(
    `/api/v1/skills/${encodeURIComponent(params.name)}`,
    {
      method: 'DELETE',
      query: {
        scope: params.scope,
        card_id: params.card_id,
        agent: params.agent,
      },
    },
  );
}

export function cancelJob(jobId: string): Promise<ScheduledJobRecord> {
  return transportManager.requestJson<ScheduledJobRecord>(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST' },
  );
}

export function clearJobsHistory(params?: {
  card_id?: string;
  status?: 'done' | 'cancelled' | 'failed';
}): Promise<ClearJobsHistoryResponse> {
  return transportManager.requestJson<ClearJobsHistoryResponse>(
    '/api/v1/jobs/history',
    {
      method: 'DELETE',
      query: {
        card_id: params?.card_id,
        status: params?.status,
      },
    },
  );
}

export function getUsageStats(params?: {
  days?: number;
  card_id?: string;
}): Promise<UsageStatsResponse> {
  return transportManager.requestJson<UsageStatsResponse>('/api/v1/stats/usage', {
    method: 'GET',
    query: {
      days: params?.days,
      card_id: params?.card_id,
    },
  });
}

export async function downloadCardBackupToFile(cardId: string, destUri: string) {
  return transportManager.downloadToFile(
    `/api/v1/cards/${encodeURIComponent(cardId)}/export`,
    destUri,
  );
}

export function importCardBackup(
  file: Omit<MultipartFilePart, 'fieldName'> & { fieldName?: string },
  conflictStrategy: 'rename' | 'overwrite' = 'rename',
): Promise<ImportCardBackupResponse> {
  return transportManager.uploadMultipart<ImportCardBackupResponse>(
    '/api/v1/cards/import',
    {
      method: 'POST',
      fields: { conflict_strategy: conflictStrategy },
      files: [
        {
          fieldName: file.fieldName ?? 'file',
          fileUri: file.fileUri,
          bytes: file.bytes,
          fileName: file.fileName || 'card-backup.zip',
          mimeType: file.mimeType || 'application/zip',
          sizeBytes: file.sizeBytes,
        },
      ],
    },
  );
}

export async function downloadFullBackupToFile(
  destUri: string,
  includeSecrets = true,
) {
  const qs = buildQueryString({ include_secrets: includeSecrets ? 1 : 0 });
  return transportManager.downloadToFile(`/api/v1/backup/export${qs}`, destUri);
}

export function importFullBackup(
  file: Omit<MultipartFilePart, 'fieldName'> & { fieldName?: string },
  mode: 'merge' | 'replace' = 'merge',
): Promise<ImportFullBackupResponse> {
  return transportManager.uploadMultipart<ImportFullBackupResponse>(
    '/api/v1/backup/import',
    {
      method: 'POST',
      fields: { mode },
      files: [
        {
          fieldName: file.fieldName ?? 'file',
          fileUri: file.fileUri,
          bytes: file.bytes,
          fileName: file.fileName || 'traveler-backup.zip',
          mimeType: file.mimeType || 'application/zip',
          sizeBytes: file.sizeBytes,
        },
      ],
    },
  );
}
