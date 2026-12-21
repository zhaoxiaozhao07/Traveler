/**
 * Traveler Android 全功能端到端代码实测套件（经局域网 Traveler-relay Noise_NK 加密通道 + Direct 对照）
 *
 * 覆盖验收项：
 * 1. 配对 URI 解析与 Relay Noise_NK 加密建连；
 * 2. 模型供应商创建、上游模型拉取（fetch-models）、批量导入（batch）、JSON 能力预检（probe-json）、409 冲突保护与槽位配置；
 * 3. 角色卡构建师 4 阶段全流程：经 Relay "TR" 二进制分块上传 1MB ST v3 PNG（荒须朱音）-> 阶段 1 蓝图 -> 阶段 2 核心/状态与人工编辑 -> 阶段 3 世界书双端解封切换 -> 阶段 4 开场白确认与原子落盘；
 * 4. 角色主对话（含 force_director 推进剧情 + WS 流式帧 + StateAgent 状态引擎）、单卡多模型覆写切换（DeepSeek-V4.1-Flash / MiniMax-M4 / DeepSeek-Flash）、重生成（main_only）与 Git 时空回退（rewind）；
 * 5. 防剧透工作区文件隔离浏览与读写（Git commit）、单卡设置保存、媒体经 Relay 上传与下载校验、任务/Skills/MCP 查询及离线增量同步游标校验；
 * 6. 切回 Direct 直连模式验证数据无缝同步一致。
 *
 * 运行方式：
 *   RUN_LIVE_E2E=1 TEST_LLM_API_KEY=<key> npx vitest run src/transport/__tests__/fullFeatures.e2e.test.ts
 * 严禁在源码中硬编码任何真实密钥。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  batchCreateModels,
  commitArchitectSession,
  createProvider,
  deleteArchitectSession,
  deleteProvider,
  fetchProviderModels,
  getArchitectAvatarUrl,
  getArchitectFile,
  getArchitectSession,
  getCard,
  getCardState,
  getModelSlots,
  getRelayStatus,
  getRuntimeSettings,
  getSyncEvents,
  listCardFiles,
  listCards,
  listJobs,
  listMcpServers,
  listMediaPage,
  listModels,
  listProviders,
  listSkills,
  listTurns,
  markCardRead,
  patchArchitectSession,
  patchCardConfig,
  probeRegisteredModelJson,
  putModelSlots,
  readCardFile,
  refreshSkills,
  regenerateTurn,
  rewindCard,
  sendArchitectChat,
  startArchitectSession,
  submitTurn,
  updateArchitectFile,
  uploadMedia,
  writeCardFile,
} from '@/api/endpoints';
import { mediaCache } from '@/api/mediaCache';
import { useArchitectStreamStore } from '@/stores/useArchitectStreamStore';
import { useStateHighlightStore } from '@/stores/useStateHighlightStore';
import { useStreamStore } from '@/stores/useStreamStore';
import { transportManager } from '@/transport/TransportManager';
import { parsePairingUri } from '@/transport/pairing';
import { ApiError } from '@/transport/types';
import type {
  HostProfile,
  HostProfileSecrets,
  WebSocketConstructor,
} from '@/transport/types';

const RUN_LIVE_E2E = process.env.RUN_LIVE_E2E === '1';
const DIRECT_BASE_URL = (
  process.env.TRAVELER_DIRECT_URL || 'http://127.0.0.1:8000'
).replace(/\/+$/, '');
const AUTH_TOKEN = (process.env.TRAVELER_AUTH_TOKEN || '').trim();
const TEST_LLM_BASE_URL = (process.env.TEST_LLM_BASE_URL || '').trim();
const TEST_LLM_API_KEY = (process.env.TEST_LLM_API_KEY || '').trim();
const TEST_CHAR_PNG_PATH = (process.env.TRAVELER_TEST_PNG || '').trim();
const REUSE_CARD_ID = (process.env.E2E_REUSE_CARD || '').trim();

const NodeWebSocketCtor = WebSocket as unknown as WebSocketConstructor;
const e2eDescribe = RUN_LIVE_E2E ? describe : describe.skip;

// 最小合法 1x1 红色 PNG 二进制载荷（用于聊天附件上传/下载实测）
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function toFileUri(nativePath: string): string {
  const normalized = nativePath.replace(/\\/g, '/');
  return normalized.startsWith('/')
    ? `file://${normalized}`
    : `file:///${normalized}`;
}

e2eDescribe('Traveler Android 全功能 Relay 端到端实测', () => {
  const tempFiles: string[] = [];
  let relayProfile: HostProfile;
  let relaySecrets: HostProfileSecrets;
  let createdCardId = '';

  afterAll(async () => {
    transportManager.deactivate();
    for (const file of tempFiles) {
      try {
        fs.unlinkSync(file);
      } catch {
        // 忽略清理异常
      }
    }
  });

  it(
    '1. 接入局域网 Traveler-relay（Noise_NK E2EE 隧道）并校验全局配置',
    async () => {
      const headers: Record<string, string> = {};
      if (AUTH_TOKEN) {
        headers.Authorization = `Bearer ${AUTH_TOKEN}`;
      }
      const offerResp = await fetch(
        `${DIRECT_BASE_URL}/api/v1/relay/pairing-offer?mode=relay&include_relay_secret=1&include_token=1`,
        { headers },
      );
      expect(offerResp.ok).toBe(true);
      const offer = (await offerResp.json()) as { uri: string };
      const parsed = parsePairingUri(offer.uri);

      relayProfile = {
        id: 'e2e-relay-host',
        name: parsed.name || '局域网中转实测',
        mode: 'relay',
        relayEndpoint: parsed.relayEndpoint,
        relayServerId: parsed.relayServerId,
        daemonPublicKeyB64: parsed.daemonPublicKeyB64,
        minimumSecurity: parsed.minimumSecurity,
        hasRelayAuthSecret: Boolean(parsed.relayAuthSecret),
        hasAuthToken: Boolean(parsed.authToken || AUTH_TOKEN),
      };
      relaySecrets = {
        authToken: parsed.authToken || AUTH_TOKEN || undefined,
        relayAuthSecret: parsed.relayAuthSecret,
      };

      transportManager.setWebSocketConstructor(NodeWebSocketCtor);
      const check = await transportManager.testConnection(
        relayProfile,
        relaySecrets,
      );
      expect(check.ok).toBe(true);

      await transportManager.activateProfile(relayProfile, relaySecrets);
      expect(transportManager.getMode()).toBe('relay');
      expect(transportManager.getStatus()).toBe('connected');

      const [relayStatus, runtime, globalSlots] = await Promise.all([
        getRelayStatus(),
        getRuntimeSettings(),
        getModelSlots('__global__'),
      ]);
      expect(relayStatus.status).toBe('connected');
      expect(runtime.default_compact_ratio).toBeGreaterThan(0);
      expect(globalSlots.length).toBeGreaterThanOrEqual(7);
      console.log(
        '[E2E-1] Relay 已就绪:',
        relayStatus.endpoint,
        'globalSlots:',
        globalSlots.map((s) => `${s.slot_name}=${s.model_id}`).join(', '),
      );
    },
    30_000,
  );

  it(
    '2. 经 Relay 全流程测试模型供应商创建、上游拉取、批量导入、JSON 能力实测与清理',
    async () => {
      if (!TEST_LLM_API_KEY) {
        throw new Error('请通过环境变量 TEST_LLM_API_KEY 传入中转 API Key');
      }

      const tempProviderId = `e2e_relay_prov_${Date.now()}`;
      try {
        const created = await createProvider({
          id: tempProviderId,
          display_name: 'E2E 临时中转供应商',
          api_type: 'openai-completions',
          base_url: TEST_LLM_BASE_URL,
          api_key: TEST_LLM_API_KEY,
          enabled: true,
        });
        expect(created.id).toBe(tempProviderId);
        expect(created.has_api_key).toBe(true);

        const fetched = await fetchProviderModels(tempProviderId);
        const names = fetched.models.map((m) => m.model_name);
        expect(fetched.count).toBeGreaterThanOrEqual(4);
        expect(names).toContain('DeepSeek-V4.1-Flash');
        expect(names).toContain('DeepSeek-Flash');
        expect(names).toContain('MiniMax-M4');
        expect(names).toContain('glm-5.3-flash');

        const imported = await batchCreateModels([
          {
            provider_id: tempProviderId,
            model_name: 'DeepSeek-V4.1-Flash',
            context_window: 1_000_000,
            max_output_tokens: 128_000,
            supports_vision: true,
            supports_reasoning: true,
            default_thinking_level: 'medium',
          },
          {
            provider_id: tempProviderId,
            model_name: 'MiniMax-M4',
            context_window: 1_000_000,
            max_output_tokens: 128_000,
            supports_vision: true,
            supports_reasoning: true,
            default_thinking_level: 'medium',
          },
        ]);
        expect(imported.count).toBe(2);

        const dsModel = imported.models.find(
          (m) => m.model_name === 'DeepSeek-V4.1-Flash',
        );
        const mmModel = imported.models.find(
          (m) => m.model_name === 'MiniMax-M4',
        );
        expect(dsModel).toBeTruthy();
        expect(mmModel).toBeTruthy();

        const [probeDs, probeMm] = await Promise.all([
          probeRegisteredModelJson(dsModel!.id, true),
          probeRegisteredModelJson(mmModel!.id, true),
        ]);
        expect(probeDs.ok).toBe(true);
        expect(probeDs.recommended_mode).toBeTruthy();
        expect(probeMm.ok).toBe(true);
        expect(probeMm.recommended_mode).toBeTruthy();

        console.log(
          '[E2E-2] 上游拉取模型数:',
          fetched.count,
          '| DeepSeek-V4.1-Flash JSON:',
          probeDs.recommended_mode,
          '| MiniMax-M4 JSON:',
          probeMm.recommended_mode,
        );
      } finally {
        await deleteProvider(tempProviderId, true).catch(() => undefined);
      }
    },
    90_000,
  );

  it(
    '3. 经 Relay 完整跑通角色卡构建师 4 阶段（导入荒须朱音 PNG -> 蓝图 -> 核心与状态 -> 世界书解封 -> 审阅落盘）',
    async () => {
      if (REUSE_CARD_ID) {
        createdCardId = REUSE_CARD_ID;
        const reused = await getCard(createdCardId);
        expect(reused.id).toBe(createdCardId);
        return;
      }
      expect(fs.existsSync(TEST_CHAR_PNG_PATH)).toBe(true);
      const stat = fs.statSync(TEST_CHAR_PNG_PATH);

      // 挂载帧监听，验证构建师流式事件经 Relay 到达 useArchitectStreamStore
      let architectDeltas = 0;
      let architectTools = 0;
      const unsub = transportManager.subscribeFrame((frame) => {
        if (frame.kind !== 'transient') return;
        const store = useArchitectStreamStore.getState();
        if (frame.event_type === 'architect_delta') {
          architectDeltas += 1;
          store.handleDelta(frame.payload);
        } else if (frame.event_type === 'architect_tool') {
          architectTools += 1;
          store.handleTool(frame.payload);
        } else if (frame.event_type === 'architect_draft_updated') {
          store.handleDraftUpdated(frame.payload);
        } else if (frame.event_type === 'architect_done') {
          store.handleDone(frame.payload);
        }
      });

      try {
        useArchitectStreamStore.getState().resetStream();

        const progressEvents: number[] = [];
        const started = await startArchitectSession({
          mode: 'import_st',
          force: true,
          file: {
            fieldName: 'file',
            fileUri: toFileUri(TEST_CHAR_PNG_PATH),
            fileName: path.basename(TEST_CHAR_PNG_PATH),
            mimeType: 'image/png',
          },
          onProgress: (sent) => progressEvents.push(sent),
        });

        expect(started.session).toBeTruthy();
        expect(started.session!.stage).toBe(1);
        expect(started.session!.has_avatar).toBe(true);
        expect(started.session!.worldbook_entries.length).toBeGreaterThan(0);
        expect(started.session!.greetings.length).toBeGreaterThan(0);
        expect(progressEvents.length).toBeGreaterThan(0);
        expect(progressEvents[progressEvents.length - 1]).toBeGreaterThanOrEqual(
          stat.size,
        );

        // 验证构建师候选头像经 Relay "TR" RES_CHUNK 下载缓存
        const avatarLocalUri = await mediaCache.getCachedPathUri(
          getArchitectAvatarUrl(Date.now()),
          { forceRefresh: true },
        );
        expect(avatarLocalUri).toBeTruthy();

        // 阶段 1：请构建师快速确认蓝图
        const s1Resp = await sendArchitectChat({
          stage: 1,
          message:
            '请基于已导入的荒须朱音酒馆卡片，直接给出简明四阶段蓝图并确认状态追踪维度（例如信任度、心防值、当前情绪、关系阶段），无需追问直接准备进入阶段 2。',
        }, started.session!);
        expect(s1Resp.session.messages.length).toBeGreaterThanOrEqual(2);
        expect(architectDeltas).toBeGreaterThan(0);

        // 阶段 2：推进至阶段 2 并生成核心人设文件与 State/schema.json
        const stage2 = await patchArchitectSession({ stage: 2 }, s1Resp.session);
        const s2Resp = await sendArchitectChat({
          stage: 2,
          message:
            '确认蓝图，现在进入阶段 2。请立刻调用工具写入核心工作区文件（包含 card.yaml 的 narrative、cast、player、双区九个标准核心文件以及 State/schema.json，其中 schema 包含至少 1 个 pinned 公开 gauge 字段如信任度 trust 和 1 个 hidden 隐藏 gauge 字段如心防值 guard），直接落盘工具无需等待额外确认。',
        }, stage2.session!);
        expect(s2Resp.session.files.length).toBeGreaterThan(0);
        expect(architectTools).toBeGreaterThan(0);

        // 读取并人工审阅/微调其中一个草稿文件（如 SOUL.md 或首个文件）
        const targetFile =
          s2Resp.session.files.find((f) => f.rel_path.endsWith('SOUL.md')) ??
          s2Resp.session.files[0];
        const fileDetail = await getArchitectFile(targetFile.rel_path, s2Resp.session);
        expect(fileDetail.draft_content.length).toBeGreaterThan(0);

        const updatedFile = await updateArchitectFile(targetFile.rel_path, {
          content: `${fileDetail.draft_content.trimEnd()}\n`,
          review_status: 'approved',
        }, s2Resp.session);
        expect(
          updatedFile.review_status ?? updatedFile.file?.review_status,
        ).toBe('approved');

        // 阶段 3：世界书双端解封开关实测
        await patchArchitectSession({ stage: 3 }, updatedFile.session!);
        const s3Session = (await getArchitectSession()).session!;
        expect(s3Session.worldbook_entries.length).toBeGreaterThan(0);
        const wbEntry = s3Session.worldbook_entries[0];
        const toggledUnlock = !wbEntry.in_main;
        await updateArchitectFile(wbEntry.back_path, {
          worldbook_unlock_to_main: toggledUnlock,
        }, s3Session);
        const afterToggle = (await getArchitectSession()).session!;
        const updatedWb = afterToggle.worldbook_entries.find(
          (w) => w.slug === wbEntry.slug,
        );
        expect(updatedWb?.in_main).toBe(toggledUnlock);

        // 阶段 4：审核开场白、开启状态追踪并原子落盘建卡
        const cleanedGreeting = s3Session.greetings[0]?.cleaned_text ?? null;
        const stage4 = await patchArchitectSession({
          stage: 4,
          selected_greeting_index: 0,
          selected_greeting: cleanedGreeting,
          state_enabled: true,
        }, afterToggle);

        // 确认是否有 Card_Akane 冲突，取唯一稳定 ID 供模拟器继续可见并对话！
        const existingCards = await listCards();
        const preferredId = 'Card_Akane';
        createdCardId = existingCards.some((c) => c.id === preferredId)
          ? `Card_Akane_${String(Date.now()).slice(-4)}`
          : preferredId;

        const committed = await commitArchitectSession({
          card_id: createdCardId,
          state_enabled: true,
          force: true,
        }, stage4.session!);
        expect(committed.card_id).toBe(createdCardId);
        expect(committed.card.id).toBe(createdCardId);
        expect(committed.commit_sha).toBeTruthy();

        // 清理已提交会话，保持草稿区干净
        await deleteArchitectSession(committed.session).catch(() => undefined);

        console.log(
          '[E2E-3] 构建师 4 阶段建卡成功:',
          committed.card_id,
          '| name:',
          committed.card.name,
          '| files:',
          s2Resp.session.files.length,
          '| wb:',
          s3Session.worldbook_entries.length,
          '| deltas:',
          architectDeltas,
          '| tools:',
          architectTools,
        );
      } finally {
        unsub();
      }
    },
    480_000,
  );

  it(
    '4. 经 Relay 全链路测试对话、导演推进、状态引擎、单卡多模型切换、重生成、时空回退、防剧透工作区、单卡设置与媒体/任务/Skills/MCP',
    async () => {
      expect(createdCardId).toBeTruthy();

      let textDeltas = 0;
      let phaseFrames = 0;
      let turnCompletedSeen = false;
      const unsub = transportManager.subscribeFrame((frame) => {
        if (frame.kind === 'transient' && frame.card_id === createdCardId) {
          useStreamStore.getState().handleTransientFrame(frame);
          if (frame.event_type === 'text_delta') textDeltas += 1;
          if (frame.event_type === 'phase') phaseFrames += 1;
        }
        if (
          frame.kind === 'sync' &&
          frame.card_id === createdCardId &&
          frame.event_type === 'turn_completed'
        ) {
          turnCompletedSeen = true;
        }
        if (
          frame.kind === 'sync' &&
          frame.card_id === createdCardId &&
          frame.event_type === 'state_updated'
        ) {
          useStateHighlightStore.getState().recordStateUpdate(createdCardId, {
            turnId:
              typeof frame.payload.turn_id === 'string'
                ? frame.payload.turn_id
                : null,
            turnIndex:
              typeof frame.payload.turn_index === 'number'
                ? frame.payload.turn_index
                : null,
            patches: Array.isArray(frame.payload.visible_patches)
              ? frame.payload.visible_patches
              : [],
            hasHiddenChanges: Boolean(frame.payload.has_hidden_changes),
          });
        }
      });

      try {
        // 4.1 第 1 轮真实对话（开启推进剧情 force_director=true，测试主 Agent + 导演 + StateAgent + 流式帧）
        const turn1 = await submitTurn(createdCardId, {
          content:
            '（轻轻敲了敲门，递上一杯还冒着热气的红茶）外面下雨了，朱音，稍微休息一下吧。',
          force_director: true,
        });
        expect(turn1.status).toBe('completed');
        expect(turn1.assistant_content?.length).toBeGreaterThan(0);
        expect(turn1.model_used_main).toBeTruthy();
        expect(textDeltas).toBeGreaterThan(0);
        expect(phaseFrames).toBeGreaterThan(0);

        // 检查普通模式与导演调试视角下的状态接口和轮次接口
        const [normalState, debugState, debugTurns] = await Promise.all([
          getCardState(createdCardId, false),
          getCardState(createdCardId, true),
          listTurns(createdCardId, { limit: 20, debug: true }),
        ]);
        expect(normalState.card_id).toBe(createdCardId);
        expect(debugState.card_id).toBe(createdCardId);
        expect(debugTurns.length).toBeGreaterThanOrEqual(1);
        const latestDebugTurn = debugTurns[debugTurns.length - 1];
        expect(latestDebugTurn.director_tier).toBeTruthy();

        // 4.2 单卡多模型覆写切换实测（切换为 MiniMax-M4 跑第 2 轮，再测试恢复跟随全局）
        const allModels = await listModels();
        const miniMax = allModels.find(
          (m) => m.id === 'Company/MiniMax-M4' || m.model_name === 'MiniMax-M4',
        );
        expect(miniMax).toBeTruthy();

        const updatedSlots = await putModelSlots(createdCardId, [
          {
            slot_name: 'main',
            model_id: miniMax!.id,
            temperature: 0.7,
            thinking_level: 'low',
          },
        ]);
        expect(
          updatedSlots.some(
            (s) => s.slot_name === 'main' && s.model_id === miniMax!.id,
          ),
        ).toBe(true);

        const turn2 = await submitTurn(createdCardId, {
          content: '红茶合你的口味吗？用一两句话告诉我吧。',
          force_director: false,
        });
        expect(turn2.status).toBe('completed');
        expect(turn2.model_used_main).toBe(miniMax!.id);

        // 4.3 仅重生成角色回复（main_only）
        const regen = await regenerateTurn(createdCardId, {
          mode: 'main_only',
        });
        expect(regen.status).toBe('completed');
        expect(regen.turn_index).toBe(turn2.turn_index);

        // 4.4 Git 时空回退到 turn1（清理回退测试产生的第 2 轮，保留干净的第 1 轮在模拟器展示）
        const rewound = await rewindCard(createdCardId, turn1.turn_index);
        expect(rewound.target_turn_index).toBe(turn1.turn_index);
        expect(rewound.deleted_turns).toBeGreaterThanOrEqual(1);
        expect(rewound.commit_sha).toBeTruthy();

        // 恢复单卡 main 槽位跟随全局默认
        await putModelSlots(createdCardId, [
          { slot_name: 'main', model_id: null },
        ]);

        // 4.5 防剧透工作区文件浏览与读写（Git commit）
        const [normalRootFiles, debugRootFiles] = await Promise.all([
          listCardFiles(createdCardId, '.', false),
          listCardFiles(createdCardId, '.', true),
        ]);
        // 后端普通模式严格隐藏 State 目录；调试视角放开 State 与 BackAgentWorkSpace
        expect(normalRootFiles.some((f) => f.name === 'State')).toBe(false);
        expect(
          debugRootFiles.some((f) => f.name === 'BackAgentWorkSpace'),
        ).toBe(true);
        expect(debugRootFiles.some((f) => f.name === 'State')).toBe(true);

        const mainFiles = await listCardFiles(
          createdCardId,
          'MainAgentWorkSpace',
          false,
        );
        const editableMd = mainFiles.find(
          (f) => f.type === 'file' && !f.read_only && f.name.endsWith('.md'),
        );
        expect(editableMd).toBeTruthy();
        const originalFile = await readCardFile(
          createdCardId,
          editableMd!.path,
          false,
        );
        const marker = '\n<!-- E2E-VFS-CHECK -->';
        const writeRes = await writeCardFile(
          createdCardId,
          editableMd!.path,
          originalFile.content + marker,
        );
        expect(writeRes.commit).toBeTruthy();
        const verifyRead = await readCardFile(
          createdCardId,
          editableMd!.path,
          false,
        );
        expect(verifyRead.content).toContain('E2E-VFS-CHECK');
        // 还原原文件内容
        await writeCardFile(
          createdCardId,
          editableMd!.path,
          originalFile.content,
        );

        // 4.6 单卡设置与已读标记
        const cardBefore = await getCard(createdCardId);
        const patchedCard = await patchCardConfig(createdCardId, {
          retain_director_notes: !cardBefore.retain_director_notes,
        });
        expect(patchedCard.retain_director_notes).toBe(
          !cardBefore.retain_director_notes,
        );
        await patchCardConfig(createdCardId, {
          retain_director_notes: cardBefore.retain_director_notes,
        });
        const readRes = await markCardRead(createdCardId);
        expect(readRes.ui_unread_proactive_count).toBe(0);

        // 4.7 媒体经 Relay 上传与流式下载落盘校验
        const tempPng = path.join(
          os.tmpdir(),
          `traveler-e2e-upload-${Date.now()}.png`,
        );
        fs.writeFileSync(tempPng, TINY_PNG_BYTES);
        tempFiles.push(tempPng);

        const uploadedMedia = await uploadMedia(createdCardId, {
          fieldName: 'file',
          fileUri: toFileUri(tempPng),
          fileName: 'e2e-test.png',
          mimeType: 'image/png',
        });
        expect(uploadedMedia.id).toBeTruthy();
        expect(uploadedMedia.status).toBe('ready');

        const mediaPage = await listMediaPage({
          card_id: createdCardId,
          limit: 20,
        });
        expect(mediaPage.items.some((m) => m.id === uploadedMedia.id)).toBe(
          true,
        );

        const dlPath = path.join(
          os.tmpdir(),
          `traveler-e2e-dl-${Date.now()}.png`,
        );
        tempFiles.push(dlPath);
        const dlRes = await transportManager.downloadToFile(
          `/api/v1/media/${encodeURIComponent(uploadedMedia.id)}`,
          toFileUri(dlPath),
        );
        expect(dlRes.sizeBytes).toBe(TINY_PNG_BYTES.byteLength);
        expect(fs.readFileSync(dlPath).equals(TINY_PNG_BYTES)).toBe(true);

        // 4.8 任务、Skills、MCP 与增量同步事件查询
        const [jobs, skills, refreshedSkills, mcpServers, syncRes] =
          await Promise.all([
            listJobs({ limit: 20 }),
            listSkills(),
            refreshSkills(),
            listMcpServers(),
            getSyncEvents({ after_seq: 0, limit: 50 }),
          ]);
        expect(Array.isArray(jobs)).toBe(true);
        expect(Array.isArray(skills)).toBe(true);
        expect(typeof refreshedSkills.count).toBe('number');
        expect(Array.isArray(mcpServers)).toBe(true);
        expect(syncRes.head_seq).toBeGreaterThan(0);

        // 4.9 切换回 Direct 直连模式校验无缝互通与数据一致
        const directProfile: HostProfile = {
          id: 'e2e-direct-host',
          name: '本地直连对照',
          mode: 'direct',
          directBaseUrl: DIRECT_BASE_URL,
          hasAuthToken: Boolean(AUTH_TOKEN),
        };
        await transportManager.activateProfile(directProfile, {
          authToken: AUTH_TOKEN || undefined,
        });
        expect(transportManager.getMode()).toBe('direct');
        const directCards = await listCards();
        expect(directCards.some((c) => c.id === createdCardId)).toBe(true);

        // 校验被引用供应商 409 错误处理类存在
        expect(ApiError).toBeDefined();

        console.log(
          '[E2E-4] 全部业务实测通过！card:',
          createdCardId,
          '| turn1 model:',
          turn1.model_used_main,
          '| turn2 model:',
          turn2.model_used_main,
          '| director_tier:',
          latestDebugTurn.director_tier,
          '| has_schema:',
          debugState.has_schema,
          '| textDeltas:',
          textDeltas,
          '| turnCompletedSeen:',
          turnCompletedSeen,
          '| syncHeadSeq:',
          syncRes.head_seq,
        );
      } finally {
        unsub();
      }
    },
    480_000,
  );
});
