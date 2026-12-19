import { zipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { extractSkillItemsFromZipBytes } from '@/api/endpoints';
import {
  buildProactiveDeepLink,
  extractPlainTextSummary,
} from '@/background/ProactiveNotifier';
import { formatStatePatch } from '@/lib/stateFormat';
import { kvStorage } from '@/lib/storage';
import {
  flushArchitectDeltaBuffer,
  useArchitectStreamStore,
} from '@/stores/useArchitectStreamStore';
import { useHostStore } from '@/stores/useHostStore';
import { useStateHighlightStore } from '@/stores/useStateHighlightStore';
import {
  flushAllStreamDeltaBuffers,
  useStreamStore,
} from '@/stores/useStreamStore';
import { useUIStore } from '@/stores/useUIStore';
import { utf8ToBytes } from '@/transport/crypto/primitives';
import {
  CHUNK_FLAG_ABORT,
  CHUNK_FLAG_EOF,
  STREAM_KIND_REQ_CHUNK,
  STREAM_KIND_RES_CHUNK,
  decodeTunnelChunk,
  encodeTunnelChunk,
  isTunnelBinaryChunk,
} from '@/transport/crypto/protectedRecords';
import { transportManager } from '@/transport/TransportManager';

describe('TR 二进制隧道分块、Zip 技能解压与核心 Zustand Stores', () => {
  beforeEach(() => {
    kvStorage.clearAll();
    useStreamStore.getState().resetAllStreams();
    useArchitectStreamStore.getState().resetStream();
    useStateHighlightStore.getState().clearAllHighlights();
    useUIStore.getState().clearAllUnread();
  });

  it('TR 二进制分块编解码往返与非法帧拒绝', () => {
    const payload = new Uint8Array([10, 20, 30, 40, 255]);
    const encoded = encodeTunnelChunk(
      STREAM_KIND_REQ_CHUNK,
      CHUNK_FLAG_EOF,
      'req_abc123',
      payload,
    );

    expect(isTunnelBinaryChunk(encoded)).toBe(true);
    expect(encoded[0]).toBe(0x54);
    expect(encoded[1]).toBe(0x52);

    const decoded = decodeTunnelChunk(encoded);
    expect(decoded.streamKind).toBe(STREAM_KIND_REQ_CHUNK);
    expect(decoded.flags).toBe(CHUNK_FLAG_EOF);
    expect(decoded.isEof).toBe(true);
    expect(decoded.isAbort).toBe(false);
    expect(decoded.reqId).toBe('req_abc123');
    expect(decoded.data).toEqual(payload);

    // 服务端 ABORT 空块
    const abortFrame = encodeTunnelChunk(
      STREAM_KIND_RES_CHUNK,
      CHUNK_FLAG_ABORT,
      'dl_99',
      new Uint8Array(0),
    );
    const decodedAbort = decodeTunnelChunk(abortFrame);
    expect(decodedAbort.isAbort).toBe(true);
    expect(decodedAbort.isEof).toBe(false);
    expect(decodedAbort.data.byteLength).toBe(0);

    // 非法魔数、非法标志位与非 ASCII reqId 拦截
    expect(() => decodeTunnelChunk(new Uint8Array([0x00, 0x00, 1, 0, 1, 65]))).toThrow();
    expect(() =>
      encodeTunnelChunk(0x09, 0, 'req_1', new Uint8Array(0)),
    ).toThrow();
    expect(() =>
      encodeTunnelChunk(STREAM_KIND_REQ_CHUNK, 0x04, 'req_1', new Uint8Array(0)),
    ).toThrow();
    expect(() =>
      encodeTunnelChunk(STREAM_KIND_REQ_CHUNK, 0, '中文id', new Uint8Array(0)),
    ).toThrow();
  });

  it('fflate 解压技能 .zip 自动过滤 __MACOSX 与目录项', () => {
    const zipBytes = zipSync({
      'my-skill/SKILL.md': utf8ToBytes('# My Skill\nhello'),
      'my-skill/scripts/run.py': utf8ToBytes('print("ok")'),
      '__MACOSX/my-skill/._SKILL.md': utf8ToBytes('junk'),
      'my-skill/.DS_Store': utf8ToBytes('junk'),
    });

    const items = extractSkillItemsFromZipBytes(zipBytes);
    expect(items).toHaveLength(2);
    const paths = items.map((i) => i.relativePath).sort();
    expect(paths).toEqual(['my-skill/SKILL.md', 'my-skill/scripts/run.py']);
    expect(items.find((i) => i.fileName === 'SKILL.md')?.mimeType).toBe('text/markdown');
  });

  it('useHostStore 多主机档案管理与安全凭证读写擦除', async () => {
    const store = useHostStore.getState();
    // 清理可能残留的档案
    for (const p of [...store.profiles]) {
      await store.removeProfile(p.id);
    }

    const p1 = await store.addProfile(
      {
        name: '局域网直连',
        mode: 'direct',
        directBaseUrl: 'http://127.0.0.1:8000',
      },
      { authToken: 'secret-token-1' },
    );

    expect(p1.hasAuthToken).toBe(true);
    expect(useHostStore.getState().activeProfileId).toBe(p1.id);
    const secrets1 = await store.getProfileSecrets(p1.id);
    expect(secrets1.authToken).toBe('secret-token-1');

    await store.updateProfile(
      p1.id,
      { name: '局域网直连-改名' },
      { authToken: 'secret-token-2' },
    );
    expect(useHostStore.getState().getActiveProfile()?.name).toBe('局域网直连-改名');
    expect((await store.getProfileSecrets(p1.id)).authToken).toBe('secret-token-2');

    await store.removeProfile(p1.id);
    expect(useHostStore.getState().profiles).toHaveLength(0);
    expect((await store.getProfileSecrets(p1.id)).authToken).toBeUndefined();
  });

  it('useStreamStore 32ms 节流合并、心跳阶段忽略与媒体终态保护', () => {
    const store = useStreamStore.getState();

    // 心跳 phase 不得锁入流式态
    store.setPhase('card_1', 'heartbeat_checking', 't_hb', undefined, 'heartbeat');
    expect(useStreamStore.getState().streamsByCard['card_1']).toBeUndefined();

    // 正常对话流合并 thinking 与 text
    store.setPhase('card_1', 'director_thinking', 'turn_1');
    store.appendThinkingDelta('card_1', '先想一下', 'turn_1', 0);
    store.appendThinkingDelta('card_1', '再决定', 'turn_1', 0);
    store.appendTextDelta('card_1', '你好，', 'turn_1', 0);
    store.appendTextDelta('card_1', '旅行者！', 'turn_1', 0);

    flushAllStreamDeltaBuffers();

    const stream = useStreamStore.getState().streamsByCard['card_1'];
    expect(stream.thinkingText).toBe('先想一下再决定');
    expect(stream.responseText).toBe('你好，旅行者！');
    expect(stream.streamText).toBe('你好，旅行者！');
    expect(stream.phase).toBe('main_streaming');
    expect(stream.isStreaming).toBe(true);

    // 媒体 ready 终态不可被迟到 pending 覆盖
    store.setMediaStatus('m_1', {
      cardId: 'card_1',
      turnId: 'turn_1',
      status: 'ready',
      url: '/api/v1/media/m_1',
    });
    store.setMediaStatus('m_1', {
      cardId: 'card_1',
      turnId: 'turn_1',
      status: 'pending',
    });
    expect(useStreamStore.getState().mediaStatusMap['m_1'].status).toBe('ready');

    store.completeCardStream('card_1', 'turn_1');
    expect(useStreamStore.getState().streamsByCard['card_1']).toBeUndefined();
  });

  it('useArchitectStreamStore 流式合并、工具事件与草稿更新时间', () => {
    const store = useArchitectStreamStore.getState();
    store.beginLocalStream('sess_1', '帮我设计角色');
    store.handleDelta({
      session_id: 'sess_1',
      message_id: 'msg_1',
      kind: 'thinking',
      delta: '梳理人物设定',
    });
    store.handleDelta({
      session_id: 'sess_1',
      message_id: 'msg_1',
      kind: 'text',
      delta: '已完成蓝图草案。',
    });
    flushArchitectDeltaBuffer();

    let state = useArchitectStreamStore.getState();
    expect(state.thinking).toBe('梳理人物设定');
    expect(state.text).toBe('已完成蓝图草案。');

    store.handleTool({
      session_id: 'sess_1',
      message_id: 'msg_1',
      phase: 'start',
      tool_call_id: 'tc_1',
      tool_name: 'upsert_draft_file',
      label: '撰写 SOUL.md',
      target_path: 'MainAgentWorkSpace/SOUL.md',
    });
    store.handleDraftUpdated({
      session_id: 'sess_1',
      changed_paths: ['MainAgentWorkSpace/SOUL.md'],
      deleted_paths: [],
    });
    store.handleDone({
      session_id: 'sess_1',
      message_id: 'msg_1',
      status: 'completed',
    });

    state = useArchitectStreamStore.getState();
    expect(state.isStreaming).toBe(false);
    expect(state.toolEvents[0].status).toBe('done');
    expect(state.lastChangedPaths).toEqual(['MainAgentWorkSpace/SOUL.md']);
    expect(state.lastDraftUpdateAt).not.toBeNull();
  });

  it('useStateHighlightStore 定时衰减与 formatStatePatch 格式化', () => {
    vi.useFakeTimers();
    try {
      const patch = {
        key: 'affection',
        label: '好感度',
        op: 'delta',
        value: 2,
        effective_delta: 2,
        before: 50,
        after: 52,
        reason: '雨中替她撑伞',
      };
      const formatted = formatStatePatch(patch);
      expect(formatted.deltaText).toBe('+2');
      expect(formatted.tone).toBe('positive');
      expect(formatted.transitionText).toBe('50 → 52');

      useStateHighlightStore.getState().recordStateUpdate('card_1', {
        turnId: 't_1',
        patches: [patch],
      });
      expect(useStateHighlightStore.getState().byCard['card_1']).toBeDefined();

      vi.advanceTimersByTime(1500);
      expect(useStateHighlightStore.getState().byCard['card_1']).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('useUIStore 偏好联动与 ProactiveNotifier 纯文本摘要裁剪', () => {
    const ui = useUIStore.getState();
    ui.setBackgroundKeepAliveEnabled(true);
    expect(useUIStore.getState().backgroundKeepAliveEnabled).toBe(true);
    expect(transportManager.isBackgroundKeepAliveEnabled()).toBe(true);
    ui.setBackgroundKeepAliveEnabled(false);
    expect(transportManager.isBackgroundKeepAliveEnabled()).toBe(false);

    ui.setPendingDeepLinkCardId('card_akane');
    expect(ui.consumePendingDeepLinkCardId()).toBe('card_akane');
    expect(useUIStore.getState().pendingDeepLinkCardId).toBeNull();

    const summary = extractPlainTextSummary(
      '<director_note>隐藏</director_note>```ts\nconst x=1;\n``` **晚上好**，今天雨停了，要不要一起去买一杯热可可？'.repeat(3),
      80,
    );
    expect(summary.length).toBeLessThanOrEqual(80);
    expect(summary).not.toContain('```');
    expect(summary).not.toContain('<director_note>');
    expect(buildProactiveDeepLink('Card Lyra')).toBe(
      'traveler://(drawer)?cardId=Card%20Lyra',
    );
  });
});
