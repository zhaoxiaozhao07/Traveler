import { zipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { extractSkillItemsFromZipBytes } from '@/api/endpoints';
import { mediaCache } from '@/api/mediaCache';
import {
  ACTION_STOP_KEEPALIVE,
  foregroundKeepAlive,
} from '@/background/ForegroundKeepAlive';
import {
  buildProactiveDeepLink,
  extractPlainTextSummary,
} from '@/background/ProactiveNotifier';
import { detectImageExtensionFromHeader } from '@/lib/imageFormat';
import { formatStatePatch } from '@/lib/stateFormat';
import { kvStorage } from '@/lib/storage';
import { highlightCode } from '@/lib/syntaxHighlight';
import { diagnoseRelayFailure } from '@/transport/RelayTransportClient';
import {
  AGENT_LOOP_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  resolveRequestTimeoutMs,
  truncateUtf8Bytes,
} from '@/transport/types';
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

    // 无活跃流时收到 state_settling（例如 state_only 或中途接入）必须安全忽略，严禁创建空正文流
    store.setPhase('card_1', 'state_settling', 'turn_orphan');
    expect(useStreamStore.getState().streamsByCard['card_1']).toBeUndefined();

    // 有活跃流时进入 state_settling：刷出缓冲增量、保留全部正文、收敛思考与运行中工具
    store.handleTransientFrame({
      kind: 'transient',
      card_id: 'card_1',
      event_type: 'phase',
      payload: {
        phase: 'main_streaming',
        turn_id: 'turn_2',
        supports_state_phase: true,
      },
      ts: Date.now(),
    });
    store.handleToolStart('card_1', {
      turn_id: 'turn_2',
      tool_call_id: 'tc_state_1',
      tool_name: 'read_file',
      agent: 'main',
    });
    store.appendThinkingDelta('card_1', '整理线索', 'turn_2', 0);
    store.appendTextDelta('card_1', '主模型完整正文已结束。', 'turn_2', 1);
    store.setPhase('card_1', 'state_settling', 'turn_2');

    const settlingStream = useStreamStore.getState().streamsByCard['card_1'];
    expect(settlingStream).toBeDefined();
    expect(settlingStream.phase).toBe('state_settling');
    expect(settlingStream.isStreaming).toBe(true);
    expect(settlingStream.supportsStatePhase).toBe(true);
    expect(settlingStream.lastTextDeltaAt).not.toBeNull();
    expect(settlingStream.responseText).toBe('主模型完整正文已结束。');
    expect(settlingStream.isActivelyThinking).toBe(false);
    expect(settlingStream.tools[0]?.status).toBe('done');

    // 不同 turnId 的 state_settling 必须被忽略
    store.setPhase('card_1', 'state_settling', 'turn_other');
    expect(useStreamStore.getState().streamsByCard['card_1'].turnId).toBe('turn_2');

    store.completeCardStream('card_1', 'turn_2');
    expect(useStreamStore.getState().streamsByCard['card_1']).toBeUndefined();

    // main_completed 阶段同样需已有活跃流并正确收口思考与正文
    store.setPhase('card_1', 'main_completed', 'turn_orphan_done');
    expect(useStreamStore.getState().streamsByCard['card_1']).toBeUndefined();

    store.setPhase('card_1', 'main_streaming', 'turn_3', undefined, undefined, true);
    store.appendTextDelta('card_1', '无状态卡正文完结。', 'turn_3', 0);
    store.setPhase('card_1', 'main_completed', 'turn_3');
    const doneStream = useStreamStore.getState().streamsByCard['card_1'];
    expect(doneStream.phase).toBe('main_completed');
    expect(doneStream.supportsStatePhase).toBe(true);
    expect(doneStream.responseText).toBe('无状态卡正文完结。');
    store.completeCardStream('card_1', 'turn_3');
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
      '<director_note>隐藏幕后指令</director_note><think>内部思考</think>```ts\nconst x=1;\n``` **晚上好**，今天雨停了，要不要一起去买一杯热可可？'.repeat(3),
      80,
    );
    expect(summary.length).toBeLessThanOrEqual(80);
    expect(summary).not.toContain('```');
    expect(summary).not.toContain('<director_note>');
    expect(summary).not.toContain('隐藏幕后指令');
    expect(summary).not.toContain('内部思考');
    expect(buildProactiveDeepLink('Card Lyra')).toBe(
      'traveler://(drawer)?cardId=Card%20Lyra',
    );
  });

  it('ForegroundKeepAlive 统一事件中枢支持后台点击缓存回放与停止动作分发', () => {
    // 在尚无订阅者时模拟后台点击通知，事件应被缓存并在订阅时立刻回放
    foregroundKeepAlive.handleNotifeeEvent({
      type: 1,
      detail: {
        notification: {
          data: { cardId: 'card_bg_press', turnId: 'turn_99' },
        },
      },
    });

    const received: Array<Record<string, unknown>> = [];
    const unsubPress = foregroundKeepAlive.onNotificationPress((data) => {
      received.push(data);
    });
    expect(received.length).toBe(1);
    expect(received[0].cardId).toBe('card_bg_press');
    unsubPress();

    let stopCount = 0;
    const unsubStop = foregroundKeepAlive.onUserRequestStop(() => {
      stopCount += 1;
    });
    foregroundKeepAlive.handleNotifeeEvent({
      type: 2,
      detail: { pressAction: { id: ACTION_STOP_KEEPALIVE } },
    });
    expect(stopCount).toBe(1);
    unsubStop();
  });

  it('传输超时策略区分 HTTP Method、Close Reason UTF-8 123B 截断与 1009/1012 诊断', () => {
    // GET 历史轮次走普通 60s 超时，POST 发消息与任务立即重试/心跳走 600s 超时
    expect(resolveRequestTimeoutMs('/api/v1/cards/c1/turns', undefined, 'GET')).toBe(
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    expect(resolveRequestTimeoutMs('/api/v1/cards/c1/turns', undefined, 'POST')).toBe(
      AGENT_LOOP_TIMEOUT_MS,
    );
    expect(
      resolveRequestTimeoutMs('/api/v1/jobs/job_1/retry?run_now=true', undefined, 'POST'),
    ).toBe(AGENT_LOOP_TIMEOUT_MS);
    expect(
      resolveRequestTimeoutMs('/api/v1/cards/c1/heartbeat/trigger', undefined, 'POST'),
    ).toBe(AGENT_LOOP_TIMEOUT_MS);

    // 中文长关闭原因严格控制在 120 UTF-8 字节以内（低于 RFC 6455 123B 上限）
    const longZh = '端到端加密通道异常断开请检查网络连接并重试'.repeat(5);
    const truncated = truncateUtf8Bytes(longZh, 120);
    expect(new TextEncoder().encode(truncated).byteLength).toBeLessThanOrEqual(120);

    // 1009 诊断与已连接后的重连期 1012 不误锁死公钥失败
    const err1009 = diagnoseRelayFailure({ closeCode: 1009, phase: 'ready' });
    expect(err1009.code).toBe('MESSAGE_TOO_BIG');
    const err1012Reconnect = diagnoseRelayFailure({
      closeCode: 1012,
      phase: 'handshaking',
      handshakeElapsedMs: 500,
      hasConnectedOnce: true,
    });
    expect(err1012Reconnect.code).toBe('DAEMON_OFFLINE');
  });

  it('Zip 技能包拦截路径穿越并过滤 .git / node_modules 与魔数图片后缀识别', () => {
    const evilZip = zipSync({
      '../escape.txt': utf8ToBytes('evil'),
    });
    expect(() => extractSkillItemsFromZipBytes(evilZip)).toThrow(/穿越/);

    const cleanZip = zipSync({
      'my-skill/SKILL.md': utf8ToBytes('# demo'),
      'my-skill/.git/config': utf8ToBytes('ignored'),
      'my-skill/node_modules/a/index.js': utf8ToBytes('ignored'),
      'my-skill/__pycache__/x.pyc': utf8ToBytes('ignored'),
    });
    const extracted = extractSkillItemsFromZipBytes(cleanZip);
    expect(extracted.map((x) => x.relativePath)).toEqual(['my-skill/SKILL.md']);

    // 图片文件头魔数检测
    expect(
      detectImageExtensionFromHeader(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    ).toBe('png');
    expect(detectImageExtensionFromHeader(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpg');
    expect(
      detectImageExtensionFromHeader(
        new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
      ),
    ).toBe('webp');
    expect(detectImageExtensionFromHeader(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBe('gif');
  });

  it('语法高亮分词与 mediaCache 并发取消隔离（防取消传染）', async () => {
    const tsTokens = highlightCode('const x: number = 42; // 注释', 'ts');
    expect(tsTokens.some((t) => t.kind === 'keyword' && t.text === 'const')).toBe(true);
    expect(tsTokens.some((t) => t.kind === 'number' && t.text === '42')).toBe(true);
    expect(tsTokens.some((t) => t.kind === 'comment')).toBe(true);

    // 模拟两个组件并发下载同一媒体：首个组件卸载 abort 时，第二个组件必须正常拿到结果
    let resolveDownload!: (val: { mimeType: string; sizeBytes: number }) => void;
    const downloadSpy = vi
      .spyOn(transportManager, 'downloadToFile')
      .mockImplementation(
        (_path, _dest, opts) =>
          new Promise((resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              reject(new Error('underlying aborted'));
            });
            resolveDownload = resolve;
          }),
      );

    try {
      const ctrlA = new AbortController();
      const ctrlB = new AbortController();
      const pA = mediaCache.getCachedPathUri('/api/v1/media/shared_test_1', {
        serverIdentityKey: 'direct:http://127.0.0.1:8000',
        forceRefresh: true,
        signal: ctrlA.signal,
      });
      const pB = mediaCache.getCachedPathUri('/api/v1/media/shared_test_1', {
        serverIdentityKey: 'direct:http://127.0.0.1:8000',
        signal: ctrlB.signal,
      });

      // 等待 ensureDirectory 异步微任务执行完毕进入 downloadToFile
      await new Promise((r) => setTimeout(r, 30));

      // 仅合并为 1 次底层下载
      expect(downloadSpy).toHaveBeenCalledTimes(1);
      // 取消 A，不应中断 B
      ctrlA.abort();
      await expect(pA).rejects.toThrow();

      resolveDownload({ mimeType: 'image/png', sizeBytes: 1024 });
      const uriB = await pB;
      expect(uriB).toContain('traveler-media');
    } finally {
      downloadSpy.mockRestore();
      await mediaCache.clearCache();
    }
  });
});
