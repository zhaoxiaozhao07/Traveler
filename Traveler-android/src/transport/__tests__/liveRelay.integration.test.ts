/**
 * 真实本地后端（http://127.0.0.1:8000）+ 局域网 Traveler-relay（Noise_NK 端到端加密隧道）端到端互通实测。
 * 受环境变量 RUN_LIVE_TRANSPORT=1 控制，默认 npm test 不触发外网/本地服务依赖；
 * 严禁在代码中硬编码任何密钥，运行时通过 /api/v1/relay/pairing-offer 动态获取 Relay 配对链接。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  deleteArchitectSession,
  getRelayStatus,
  getSyncEvents,
  listCards,
  listMedia,
  listModels,
  listProviders,
  startArchitectSession,
} from '@/api/endpoints';
import { mediaCache } from '@/api/mediaCache';
import { DirectTransportClient } from '@/transport/DirectTransportClient';
import { RelayTransportClient } from '@/transport/RelayTransportClient';
import { transportManager } from '@/transport/TransportManager';
import { encodeBase64, generateX25519KeyPair } from '@/transport/crypto/noiseNk';
import { parsePairingUri } from '@/transport/pairing';
import type {
  HostProfile,
  HostProfileSecrets,
  WebSocketConstructor,
} from '@/transport/types';

const RUN_LIVE = process.env.RUN_LIVE_TRANSPORT === '1';
const DIRECT_BASE_URL =
  (process.env.TRAVELER_DIRECT_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');
const AUTH_TOKEN = (process.env.TRAVELER_AUTH_TOKEN || '').trim();
const TEST_CHAR_PNG_PATH = (process.env.TRAVELER_TEST_PNG || '').trim();

const NodeWebSocketCtor = WebSocket as unknown as WebSocketConstructor;

const liveDescribe = RUN_LIVE ? describe : describe.skip;

function toFileUri(nativePath: string): string {
  const normalized = nativePath.replace(/\\/g, '/');
  return normalized.startsWith('/')
    ? `file://${normalized}`
    : `file:///${normalized}`;
}

function isRecognizedImageMagic(buf: Buffer): boolean {
  if (buf.length < 4) {
    return false;
  }
  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return true;
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true;
  }
  // GIF: GIF8
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') {
    return true;
  }
  return false;
}

liveDescribe('真实本地后端 + 局域网 Traveler-relay 双模式互通实测', () => {
  const tempFilesToClean: string[] = [];

  afterAll(async () => {
    transportManager.deactivate();
    for (const file of tempFilesToClean) {
      try {
        fs.unlinkSync(file);
      } catch {
        // 忽略清理异常
      }
    }
  });

  it(
    'Direct 模式：REST + WS ping/pong + 媒体下载落盘全链路互通',
    async () => {
      const directProfile: HostProfile = {
        id: 'live-direct-profile',
        name: '本地直连后端',
        mode: 'direct',
        directBaseUrl: DIRECT_BASE_URL,
        hasAuthToken: Boolean(AUTH_TOKEN),
      };
      const directSecrets: HostProfileSecrets = {
        authToken: AUTH_TOKEN || undefined,
      };

      const directClient = new DirectTransportClient({
        profile: directProfile,
        secrets: directSecrets,
        WebSocketImpl: NodeWebSocketCtor,
      });

      try {
        await directClient.connect();
        expect(directClient.getStatus()).toBe('connected');

        // 验证 WS ping -> pong
        const pongReceived = new Promise<boolean>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('Direct WS 等待 pong 超时')),
            5000,
          );
          const unsub = directClient.subscribeFrame((frame) => {
            if (frame.kind === 'control' && frame.event_type === 'pong') {
              clearTimeout(timer);
              unsub();
              resolve(true);
            }
          });
          directClient.pingNow();
        });
        expect(await pongReceived).toBe(true);

        // 验证核心 REST 接口
        transportManager.setWebSocketConstructor(NodeWebSocketCtor);
        await transportManager.activateProfile(directProfile, directSecrets);

        const [cards, providers, models, syncRes] = await Promise.all([
          listCards(),
          listProviders(),
          listModels(),
          getSyncEvents({ after_seq: 0, limit: 10 }),
        ]);

        expect(Array.isArray(cards)).toBe(true);
        expect(Array.isArray(providers)).toBe(true);
        expect(Array.isArray(models)).toBe(true);
        expect(typeof syncRes.head_seq).toBe('number');

        // 若存在已就绪媒体，验证 Direct downloadToFile 落盘与文件头字节
        const readyMedia = await listMedia({ status: 'ready', limit: 5 });
        const sampleMedia =
          readyMedia[0] ??
          cards.find((c) => c.avatar_media_id)?.avatar_media_id;
        const sampleMediaId =
          typeof sampleMedia === 'string' ? sampleMedia : sampleMedia?.id;

        if (sampleMediaId) {
          const outFile = path.join(
            os.tmpdir(),
            `traveler-live-direct-${Date.now()}.bin`,
          );
          tempFilesToClean.push(outFile);
          const dlRes = await directClient.downloadToFile(
            `/api/v1/media/${encodeURIComponent(sampleMediaId)}`,
            toFileUri(outFile),
          );
          expect(dlRes.sizeBytes).toBeGreaterThan(0);
          const bytes = fs.readFileSync(outFile);
          expect(bytes.byteLength).toBe(dlRes.sizeBytes);
          if (dlRes.mimeType.startsWith('image/')) {
            expect(isRecognizedImageMagic(bytes)).toBe(true);
          }
        }
      } finally {
        directClient.disconnect();
      }
    },
    30_000,
  );

  it(
    'Relay 模式（Noise_NK 端到端加密隧道）：REST + 媒体流式下载 + 1MB 角色卡 PNG 流式分块上传 + Direct/Relay 无感切换',
    async () => {
      // 1. 运行时动态向本地后端请求 Relay 配对链接（绝不硬编码密钥）
      const headers: Record<string, string> = {};
      if (AUTH_TOKEN) {
        headers.Authorization = `Bearer ${AUTH_TOKEN}`;
      }
      const offerResp = await fetch(
        `${DIRECT_BASE_URL}/api/v1/relay/pairing-offer?mode=relay&include_relay_secret=1&include_token=1`,
        { headers },
      );
      expect(offerResp.ok).toBe(true);
      const offerJson = (await offerResp.json()) as {
        uri: string;
        relay_url: string;
        server_id: string;
        public_key_b64: string;
      };
      expect(offerJson.uri.startsWith('traveler://pair?')).toBe(true);

      const parsed = parsePairingUri(offerJson.uri);
      expect(parsed.mode).toBe('relay');
      expect(parsed.relayEndpoint).toBeTruthy();
      expect(parsed.relayServerId).toBe(offerJson.server_id);
      expect(parsed.daemonPublicKeyB64).toBe(offerJson.public_key_b64);

      const relayProfile: HostProfile = {
        id: 'live-relay-profile',
        name: parsed.name || '局域网中转',
        mode: 'relay',
        relayEndpoint: parsed.relayEndpoint,
        relayServerId: parsed.relayServerId,
        daemonPublicKeyB64: parsed.daemonPublicKeyB64,
        minimumSecurity: parsed.minimumSecurity,
        hasRelayAuthSecret: Boolean(parsed.relayAuthSecret),
        hasAuthToken: Boolean(parsed.authToken || AUTH_TOKEN),
      };
      const relaySecrets: HostProfileSecrets = {
        authToken: parsed.authToken || AUTH_TOKEN || undefined,
        relayAuthSecret: parsed.relayAuthSecret,
      };

      transportManager.setWebSocketConstructor(NodeWebSocketCtor);

      // 2. 先验证独立 testConnection(relayProfile, relaySecrets)
      const testRes = await transportManager.testConnection(
        relayProfile,
        relaySecrets,
      );
      expect(testRes.ok).toBe(true);
      expect(typeof testRes.cardCount).toBe('number');

      // 3. 激活 Relay 档案并跑通全部核心接口
      await transportManager.activateProfile(relayProfile, relaySecrets);
      expect(transportManager.getMode()).toBe('relay');
      expect(transportManager.getStatus()).toBe('connected');

      const [cards, providers, models, relayStatus, syncRes] =
        await Promise.all([
          listCards(),
          listProviders(),
          listModels(),
          getRelayStatus(),
          getSyncEvents({ after_seq: 0, limit: 10 }),
        ]);

      expect(Array.isArray(cards)).toBe(true);
      expect(Array.isArray(providers)).toBe(true);
      expect(Array.isArray(models)).toBe(true);
      expect(relayStatus.enabled).toBe(true);
      expect(relayStatus.status).toBe('connected');
      expect(typeof syncRes.head_seq).toBe('number');

      // 4. 经 Relay "TR" RES_CHUNK 二进制流式下载媒体落盘并校验文件头魔数，同时验证 mediaCache 并发去重
      const readyMedia = await listMedia({ status: 'ready', limit: 5 });
      const sampleMediaId =
        readyMedia[0]?.id ??
        cards.find((c) => c.avatar_media_id)?.avatar_media_id ??
        null;

      expect(sampleMediaId).toBeTruthy();
      if (sampleMediaId) {
        const relayOutFile = path.join(
          os.tmpdir(),
          `traveler-live-relay-${Date.now()}.bin`,
        );
        tempFilesToClean.push(relayOutFile);
        const dlRes = await transportManager.downloadToFile(
          `/api/v1/media/${encodeURIComponent(sampleMediaId)}`,
          toFileUri(relayOutFile),
        );
        expect(dlRes.sizeBytes).toBeGreaterThan(0);
        const bytes = fs.readFileSync(relayOutFile);
        expect(bytes.byteLength).toBe(dlRes.sizeBytes);
        if (dlRes.mimeType.startsWith('image/')) {
          expect(isRecognizedImageMagic(bytes)).toBe(true);
        }

        // 验证 mediaCache 经 Relay 拉取并磁盘隔离缓存（并发去重返回同一本地路径）
        const [cached1, cached2] = await Promise.all([
          mediaCache.getCachedMediaUri(sampleMediaId, { forceRefresh: true }),
          mediaCache.getCachedMediaUri(sampleMediaId),
        ]);
        expect(cached1).toBe(cached2);
        await mediaCache.clearCache(transportManager.getServerIdentityKey());
      }

      // 4.5 实测 Relay 异常诊断：错误接入密钥 (401) 与错误静态公钥 (握手失败)
      if (relayProfile.hasRelayAuthSecret) {
        const badSecretRes = await transportManager.testConnection(relayProfile, {
          ...relaySecrets,
          relayAuthSecret: 'definitely-wrong-relay-secret',
        });
        expect(badSecretRes.ok).toBe(false);
        expect(badSecretRes.errorCode).toBe('RELAY_SECRET_INVALID');
        expect(badSecretRes.errorMessage).toContain('401');
      }

      const wrongKeyPair = generateX25519KeyPair();
      const badPkRes = await transportManager.testConnection(
        {
          ...relayProfile,
          daemonPublicKeyB64: encodeBase64(wrongKeyPair.publicKey),
        },
        relaySecrets,
      );
      expect(badPkRes.ok).toBe(false);
      expect(badPkRes.errorCode).toBe('HANDSHAKE_FAILED');
      expect(badPkRes.errorMessage).toContain('握手失败');

      // 5. 经 Relay "TR" REQ_CHUNK 256KiB 流式分块上传 1MB 角色卡 PNG 并验证解析出「荒须朱音」，随后立刻清理草稿
      expect(fs.existsSync(TEST_CHAR_PNG_PATH)).toBe(true);
      const pngStat = fs.statSync(TEST_CHAR_PNG_PATH);
      expect(pngStat.size).toBeGreaterThan(256 * 1024);

      const progressMarks: Array<{ sent: number; total: number }> = [];
      let uploaded: import('@/api/types').DraftRef | null = null;
      try {
        const startRes = await startArchitectSession({
          mode: 'import_st',
          force: true,
          file: {
            fileUri: toFileUri(TEST_CHAR_PNG_PATH),
            fileName: path.basename(TEST_CHAR_PNG_PATH),
            mimeType: 'image/png',
          },
          onProgress: (sent, total) => {
            progressMarks.push({ sent, total });
          },
        });

        uploaded = startRes.session;
        expect(startRes.session).not.toBeNull();
        expect(progressMarks.length).toBeGreaterThanOrEqual(2);
        const lastProgress = progressMarks[progressMarks.length - 1];
        expect(lastProgress.sent).toBe(lastProgress.total);

        const serialized = JSON.stringify(startRes.session);
        expect(serialized).toContain('荒须朱音');
      } finally {
        // 无论断言成功与否，立刻清理构建师草稿保持后端环境干净
        if (uploaded) await deleteArchitectSession(uploaded).catch(() => {});
      }

      // 6. 验证 TransportManager 在 Relay <-> Direct 档案间无缝切换
      const directProfile: HostProfile = {
        id: 'live-direct-switch',
        name: '本地直连切换',
        mode: 'direct',
        directBaseUrl: DIRECT_BASE_URL,
        hasAuthToken: Boolean(AUTH_TOKEN),
      };
      await transportManager.activateProfile(directProfile, {
        authToken: AUTH_TOKEN || undefined,
      });
      expect(transportManager.getMode()).toBe('direct');
      const directCards = await listCards();
      expect(directCards.map((c) => c.id)).toEqual(cards.map((c) => c.id));

      // 再切回 Relay 档案确认二次建连与查询正常
      await transportManager.activateProfile(relayProfile, relaySecrets);
      expect(transportManager.getMode()).toBe('relay');
      const relayCardsAgain = await listCards();
      expect(relayCardsAgain.map((c) => c.id)).toEqual(cards.map((c) => c.id));

      // 额外验证直接实例化 RelayTransportClient 独立生命周期
      const standaloneRelay = new RelayTransportClient({
        profile: relayProfile,
        secrets: relaySecrets,
        WebSocketImpl: NodeWebSocketCtor,
      });
      try {
        await standaloneRelay.connect();
        expect(standaloneRelay.getStatus()).toBe('connected');
      } finally {
        standaloneRelay.disconnect();
      }
    },
    60_000,
  );
});
