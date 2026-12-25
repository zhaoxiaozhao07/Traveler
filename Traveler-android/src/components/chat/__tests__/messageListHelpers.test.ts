import { describe, expect, it, vi } from 'vitest';
import type { TurnRecord } from '@/api/types';
import { mediaCache } from '@/api/mediaCache';
import {
  clearLocallySettledTurns,
  isTurnSettledLocally,
  markTurnSettledLocally,
} from '@/stores/useStreamStore';
import { RelayTransportClient } from '@/transport/RelayTransportClient';
import { transportManager } from '@/transport/TransportManager';
import {
  acceptDaemonHandshake,
  encodeBase64,
  generateX25519KeyPair,
} from '@/transport/crypto/noiseNk';
import type { ProtectedCodec } from '@/transport/crypto/protectedRecords';
import type { WebSocketLike } from '@/transport/types';
import {
  collectSlidOutTurns,
  computePostGenerationScrollTarget,
  evaluateBottomSeekStep,
  isMainReplyActivelyStreaming,
  MAX_PRESERVED_OLDER_TURNS,
  mergePreservedOlderTurns,
  OLDER_LOAD_COOLDOWN_MS,
  RETAINED_OLDER_TURNS_ON_BOTTOM,
  shouldAutoLoadOlderTurns,
  shouldInferLegacyStateSettling,
  shouldShowScrollFabGroup,
  shouldSkipPostGenerationScrollToStart,
} from '../messageListHelpers';

function makeTurn(turnIndex: number, id = `turn-${turnIndex}`): TurnRecord {
  return {
    id,
    card_id: 'card-test',
    turn_index: turnIndex,
    origin: 'user',
    user_content: [{ type: 'text', text: `用户发言 #${turnIndex}` }],
    director_tier: null,
    director_note: null,
    assistant_content: [{ type: 'text', text: `角色回复 #${turnIndex}` }],
    tool_trace: [],
    pre_turn_commit: 'a',
    post_back_commit: 'b',
    post_turn_commit: 'c',
    status: 'completed',
    is_compacted: false,
    model_used_main: null,
    model_used_back: null,
    usage: {},
    state_patches: [],
    created_at: 1700000000 + turnIndex,
  };
}

describe('MessageList 长对话防跳动与滚动定位辅助逻辑', () => {
  it('聊超 50 轮最新页右移时精确捕获被滑出的旧轮次，且绝不误留 Rewind 未来轮次', () => {
    const prev51 = Array.from({ length: 51 }, (_, idx) => makeTurn(idx + 1));
    const next50 = Array.from({ length: 50 }, (_, idx) => makeTurn(idx + 2));

    const slidOut = collectSlidOutTurns(prev51, next50, 50);
    expect(slidOut.map((t) => t.turn_index)).toEqual([1]);

    // 连续新增多轮导致左边界右移多条
    const prev50 = Array.from({ length: 50 }, (_, idx) => makeTurn(idx + 1));
    const jumpedNext50 = Array.from({ length: 50 }, (_, idx) => makeTurn(idx + 5));
    expect(
      collectSlidOutTurns(prev50, jumpedNext50, 50).map((t) => t.turn_index),
    ).toEqual([1, 2, 3, 4]);

    // 外部 Rewind 导致最大轮次倒退时必须返回空数组
    const rewound = Array.from({ length: 40 }, (_, idx) => makeTurn(idx + 1));
    expect(collectSlidOutTurns(prev50, rewound, 50)).toEqual([]);

    // 未满一页（< 50）不归档
    const shortPrev = Array.from({ length: 10 }, (_, idx) => makeTurn(idx + 1));
    const shortNext = Array.from({ length: 11 }, (_, idx) => makeTurn(idx + 1));
    expect(collectSlidOutTurns(shortPrev, shortNext, 50)).toEqual([]);
  });

  it('mergePreservedOlderTurns 去重升序并遵守软上限保留较新历史', () => {
    const existing = [makeTurn(3), makeTurn(1)];
    const incoming = [makeTurn(2), makeTurn(3), makeTurn(4)];
    const merged = mergePreservedOlderTurns(existing, incoming, 3);
    expect(merged.map((t) => t.turn_index)).toEqual([2, 3, 4]);

    // 验证默认保留上限与回底释放缓冲阈值合理（防止高楼层无限堆积内存）
    expect(MAX_PRESERVED_OLDER_TURNS).toBe(120);
    expect(RETAINED_OLDER_TURNS_ON_BOTTOM).toBe(30);
    const largeBatch = Array.from({ length: 150 }, (_, idx) => makeTurn(idx + 1));
    const capped = mergePreservedOlderTurns([], largeBatch);
    expect(capped).toHaveLength(MAX_PRESERVED_OLDER_TURNS);
    expect(capped[0].turn_index).toBe(31);
    expect(capped[capped.length - 1].turn_index).toBe(150);
  });

  it('computePostGenerationScrollTarget 基于原生实测坐标精准定位至 4 楼模型回复开头，杜绝弹回 1/2 楼', () => {
    // 整页不足一屏无需滚动
    expect(
      computePostGenerationScrollTarget({
        contentHeight: 500,
        layoutHeight: 700,
        footerHeight: 18,
        bottomContentPadding: 16,
        cellTopY: 160,
        cellHeight: 300,
        assistantOffsetY: 80,
        assistantHeight: 202,
      }),
    ).toEqual({ kind: 'none' });

    // 目标行或 4 楼回复尚未完成原生测量时返回 pending，绝不误算出 offset=0 弹回 1 楼
    expect(
      computePostGenerationScrollTarget({
        contentHeight: 8000,
        layoutHeight: 720,
        footerHeight: 18,
        bottomContentPadding: 16,
        cellTopY: 6000,
        cellHeight: 0,
        assistantOffsetY: 0,
        assistantHeight: 0,
      }),
    ).toEqual({ kind: 'pending' });
    expect(
      computePostGenerationScrollTarget({
        contentHeight: 8000,
        layoutHeight: 720,
        footerHeight: 18,
        bottomContentPadding: 16,
        cellTopY: 6000,
        cellHeight: 1500,
        assistantOffsetY: 120,
        assistantHeight: 0,
      }),
    ).toEqual({ kind: 'pending' });

    // 3 楼用户气泡（高 120dp + gap 12dp = 132dp）+ 4 楼超长回复（1400dp > 视口 720dp）：
    // 必须精准跳到 4 楼（AssistantTurn）顶部留 8dp，而不是 1/2 楼或 3 楼用户气泡顶部
    expect(
      computePostGenerationScrollTarget({
        contentHeight: 3500,
        layoutHeight: 720,
        footerHeight: 18,
        bottomContentPadding: 16,
        cellTopY: 1880,
        cellHeight: 1550,
        assistantOffsetY: 132,
        assistantHeight: 1400,
      }),
    ).toEqual({
      kind: 'offset',
      offset: 1880 + 132 - 8,
    });

    // 3 楼用户发大图或长文（assistantOffsetY = 520dp）+ 4 楼中等回复（480dp < 视口 720dp）：
    // 仍能自然钳制在最大可滚动偏移（底部），在视口内完整展示 4 楼全文
    expect(
      computePostGenerationScrollTarget({
        contentHeight: 3052,
        layoutHeight: 720,
        footerHeight: 18,
        bottomContentPadding: 16,
        cellTopY: 2000,
        cellHeight: 1018,
        assistantOffsetY: 520,
        assistantHeight: 480,
      }),
    ).toEqual({
      kind: 'offset',
      offset: 3052 - 720,
    });

    // 4 楼短回复（280dp）：自然停靠底部完整展示 4 楼并保留上方 3 楼上下文
    expect(
      computePostGenerationScrollTarget({
        contentHeight: 2400,
        layoutHeight: 720,
        footerHeight: 18,
        bottomContentPadding: 16,
        cellTopY: 1960,
        cellHeight: 406,
        assistantOffsetY: 108,
        assistantHeight: 280,
      }),
    ).toEqual({
      kind: 'offset',
      offset: 2400 - 720,
    });

    // 当 Cell.onLayout 先于 ScrollView.onContentSizeChange 到达导致 contentHeight 暂时偏小时，
    // 必须按 cellTopY + cellHeight + footerHeight + bottomContentPadding 下界保护，绝不误跳 1/2 楼
    expect(
      computePostGenerationScrollTarget({
        contentHeight: 1920,
        layoutHeight: 720,
        footerHeight: 18,
        bottomContentPadding: 16,
        cellTopY: 1880,
        cellHeight: 1550,
        assistantOffsetY: 132,
        assistantHeight: 1400,
      }),
    ).toEqual({
      kind: 'offset',
      offset: 1880 + 132 - 8,
    });
  });

  it('isMainReplyActivelyStreaming 在进入 state_settling 瞬间立即收口主回复态以便提前阅读正文', () => {
    // 导演思考 / 工具执行 / 主模型吐字阶段均属于主模型生成中
    expect(
      isMainReplyActivelyStreaming({
        isLiveStreaming: true,
        liveStreamPhase: 'director_thinking',
        isSubmitting: true,
        isRegenerating: false,
        hasSettledMainInCurrentRun: false,
      }),
    ).toBe(true);
    expect(
      isMainReplyActivelyStreaming({
        isLiveStreaming: true,
        liveStreamPhase: 'main_streaming',
        isSubmitting: true,
        isRegenerating: false,
        hasSettledMainInCurrentRun: false,
      }),
    ).toBe(true);

    // 主模型回复完毕、进入状态师写状态（state_settling）或无状态卡收尾（main_completed）后必须立即返回 false
    expect(
      isMainReplyActivelyStreaming({
        isLiveStreaming: true,
        liveStreamPhase: 'state_settling',
        isSubmitting: true,
        isRegenerating: false,
        hasSettledMainInCurrentRun: true,
      }),
    ).toBe(false);
    expect(
      isMainReplyActivelyStreaming({
        isLiveStreaming: true,
        liveStreamPhase: 'main_completed',
        isSubmitting: true,
        isRegenerating: false,
        hasSettledMainInCurrentRun: true,
      }),
    ).toBe(false);

    // 刚结束流式瞬态（isSubmitting 尚未微任务清零但本轮已结算主回复）不回弹为 true
    expect(
      isMainReplyActivelyStreaming({
        isLiveStreaming: false,
        liveStreamPhase: null,
        isSubmitting: true,
        isRegenerating: false,
        hasSettledMainInCurrentRun: true,
      }),
    ).toBe(false);

    // 刚按下发送或重生成尚未收到首个流帧时为 true
    expect(
      isMainReplyActivelyStreaming({
        isLiveStreaming: false,
        liveStreamPhase: null,
        isSubmitting: true,
        isRegenerating: false,
        hasSettledMainInCurrentRun: false,
      }),
    ).toBe(true);
    expect(
      isMainReplyActivelyStreaming({
        isLiveStreaming: false,
        liveStreamPhase: null,
        isSubmitting: false,
        isRegenerating: true,
        hasSettledMainInCurrentRun: false,
      }),
    ).toBe(true);

    // 空闲态为 false
    expect(
      isMainReplyActivelyStreaming({
        isLiveStreaming: false,
        liveStreamPhase: null,
        isSubmitting: false,
        isRegenerating: false,
        hasSettledMainInCurrentRun: false,
      }),
    ).toBe(false);
  });

  it('shouldSkipPostGenerationScrollToStart 精准区分翻看前序历史与停留在 4 楼中下部', () => {
    // 1. 全程未手动上滑：必须跳回 4 楼开头
    expect(
      shouldSkipPostGenerationScrollToStart({
        userManuallyScrolledUp: false,
        currentOffsetY: 2600,
        layoutHeight: 700,
        assistantTopY: 2012,
        targetOffset: 2004,
      }),
    ).toBe(false);

    // 2. 流式期间轻触微滑仍停在 4 楼中下部（4 楼开头仍在屏幕上方不可见）：照常跳回 4 楼开头
    expect(
      shouldSkipPostGenerationScrollToStart({
        userManuallyScrolledUp: true,
        currentOffsetY: 2350,
        layoutHeight: 700,
        assistantTopY: 2012,
        targetOffset: 2004,
      }),
    ).toBe(false);

    // 3. 用户已自己滑到 4 楼开头附近阅读：跳过避免微颤
    expect(
      shouldSkipPostGenerationScrollToStart({
        userManuallyScrolledUp: true,
        currentOffsetY: 2018,
        layoutHeight: 700,
        assistantTopY: 2012,
        targetOffset: 2004,
      }),
    ).toBe(true);

    // 4. 用户已主动上翻至 1/2 楼历史区：尊重用户翻历史，不强拉回来
    expect(
      shouldSkipPostGenerationScrollToStart({
        userManuallyScrolledUp: true,
        currentOffsetY: 400,
        layoutHeight: 700,
        assistantTopY: 2012,
        targetOffset: 2004,
      }),
    ).toBe(true);
  });

  it('shouldInferLegacyStateSettling 仅在未升级旧后端正文静默期触发，绝不误判思考或工具衔接期', () => {
    const base = {
      supportsStatePhase: false,
      stateEnabled: true,
      isWaitingTurnResponse: true,
      isStreaming: true,
      phase: 'main_streaming',
      isActivelyThinking: false,
      hasToolInCurrentStep: false,
      hasRunningTool: false,
      responseTextLength: 180,
      lastTextDeltaAt: 10_000,
      nowMs: 10_800,
    };

    // 旧后端正文停止 >= 750ms 且仍在等待响应 -> 自动识别进入状态师结算期
    expect(shouldInferLegacyStateSettling(base)).toBe(true);

    // 尚未达到静默阈值 -> 不触发
    expect(
      shouldInferLegacyStateSettling({ ...base, nowMs: 10_500 }),
    ).toBe(false);

    // 新版后端已显式声明 supportsStatePhase -> 由事件精确驱动，不走静默推断
    expect(
      shouldInferLegacyStateSettling({ ...base, supportsStatePhase: true }),
    ).toBe(false);

    // 正在思考、刚调完工具等下一步模型输出、有运行中工具或尚无正文 -> 严禁误判
    expect(
      shouldInferLegacyStateSettling({ ...base, isActivelyThinking: true }),
    ).toBe(false);
    expect(
      shouldInferLegacyStateSettling({ ...base, hasToolInCurrentStep: true }),
    ).toBe(false);
    expect(
      shouldInferLegacyStateSettling({ ...base, hasRunningTool: true }),
    ).toBe(false);
    expect(
      shouldInferLegacyStateSettling({ ...base, responseTextLength: 0 }),
    ).toBe(false);
    expect(
      shouldInferLegacyStateSettling({ ...base, stateEnabled: false }),
    ).toBe(false);
  });

  it('shouldAutoLoadOlderTurns 严格拦截非用户交互、入场收敛、流式期间及冷却期内误触', () => {
    const validBase = {
      offsetY: 20,
      prevOffsetY: 160,
      contentHeight: 6000,
      layoutHeight: 720,
      hasCompletedInitialScroll: true,
      isInitialSettling: false,
      isActivelyGenerating: false,
      isUserInitiatedScroll: true,
      hasMoreOlder: true,
      isLoading: false,
      turnCount: 50,
      nowMs: 10_000,
      lastLoadCompletedAtMs: 0,
    };

    expect(shouldAutoLoadOlderTurns(validBase)).toBe(true);
    // 非用户拖拽/惯性（例如虚拟列表重排瞬间报出 y=0）必须拦截
    expect(
      shouldAutoLoadOlderTurns({ ...validBase, isUserInitiatedScroll: false }),
    ).toBe(false);
    // 首次进入卡片收敛期内必须拦截
    expect(
      shouldAutoLoadOlderTurns({ ...validBase, isInitialSettling: true }),
    ).toBe(false);
    // 流式吐字中必须拦截
    expect(
      shouldAutoLoadOlderTurns({ ...validBase, isActivelyGenerating: true }),
    ).toBe(false);
    // 正在往下滚动时必须拦截
    expect(
      shouldAutoLoadOlderTurns({ ...validBase, offsetY: 60, prevOffsetY: 10 }),
    ).toBe(false);
    // 冷却窗口内必须拦截防雪崩连拉
    expect(
      shouldAutoLoadOlderTurns({
        ...validBase,
        nowMs: 10_000,
        lastLoadCompletedAtMs: 10_000 - OLDER_LOAD_COOLDOWN_MS + 50,
      }),
    ).toBe(false);
  });

  it('evaluateBottomSeekStep 在未挂载尾项时无动画高速推进虚拟批次并等待视口与稳定期', () => {
    // 1. 列表为空直接完成
    expect(
      evaluateBottomSeekStep({
        itemCount: 0,
        layoutHeight: 720,
        contentHeight: 0,
        offsetY: 0,
        isLastItemMeasured: false,
        lastItemTopY: null,
        lastItemHeight: null,
        preferAnimated: false,
        msSinceLastHeightGrowth: 0,
        elapsedMs: 0,
        attempts: 0,
      }),
    ).toEqual({ kind: 'done' });

    // 2. 视口尚未完成 onLayout（layoutHeight === 0）：等待布局，绝不提前结束导致留在第 1 楼
    expect(
      evaluateBottomSeekStep({
        itemCount: 50,
        layoutHeight: 0,
        contentHeight: 2400,
        offsetY: 0,
        isLastItemMeasured: false,
        lastItemTopY: null,
        lastItemHeight: null,
        preferAnimated: false,
        msSinceLastHeightGrowth: 0,
        elapsedMs: 20,
        attempts: 0,
      }),
    ).toEqual({ kind: 'wait_layout' });

    // 3. 最新楼层尚未挂载测高（后面楼层被 VirtualizedList 截断为 0）：
    //    即便 preferAnimated=true 也必须无动画推进虚拟窗口，防止点击到最新楼层只滑两层停在半路
    expect(
      evaluateBottomSeekStep({
        itemCount: 50,
        layoutHeight: 720,
        contentHeight: 3600,
        offsetY: 0,
        isLastItemMeasured: false,
        lastItemTopY: null,
        lastItemHeight: null,
        preferAnimated: true,
        msSinceLastHeightGrowth: 10,
        elapsedMs: 40,
        attempts: 0,
      }),
    ).toEqual({ kind: 'scroll', animated: false, targetOffset: 3600 });

    // 4. 尾项已测高且首次即可直达（attempts === 0）：尊重 preferAnimated=true 平滑滚至 maxOffset
    expect(
      evaluateBottomSeekStep({
        itemCount: 20,
        layoutHeight: 720,
        contentHeight: 12000,
        offsetY: 8000,
        isLastItemMeasured: true,
        lastItemTopY: 10800,
        lastItemHeight: 1180,
        preferAnimated: true,
        msSinceLastHeightGrowth: 200,
        elapsedMs: 10,
        attempts: 0,
      }),
    ).toEqual({ kind: 'scroll', animated: true, targetOffset: 12000 - 720 });

    // 5. 跨批次推进后（attempts > 0）尾项刚刚测高但尚未贴底：直接无动画精准落位
    expect(
      evaluateBottomSeekStep({
        itemCount: 50,
        layoutHeight: 720,
        contentHeight: 42000,
        offsetY: 36000,
        isLastItemMeasured: true,
        lastItemTopY: 40500,
        lastItemHeight: 1480,
        preferAnimated: true,
        msSinceLastHeightGrowth: 20,
        elapsedMs: 240,
        attempts: 3,
      }),
    ).toEqual({ kind: 'scroll', animated: false, targetOffset: 42000 - 720 });

    // 6. 已到位但刚发生高度增长（< 160ms）：进入 hold_settle 观察期；静默满 160ms 后 done
    expect(
      evaluateBottomSeekStep({
        itemCount: 50,
        layoutHeight: 720,
        contentHeight: 42000,
        offsetY: 42000 - 720 - 8,
        isLastItemMeasured: true,
        lastItemTopY: 40500,
        lastItemHeight: 1480,
        preferAnimated: false,
        msSinceLastHeightGrowth: 60,
        elapsedMs: 320,
        attempts: 4,
      }),
    ).toEqual({ kind: 'hold_settle' });

    expect(
      evaluateBottomSeekStep({
        itemCount: 50,
        layoutHeight: 720,
        contentHeight: 42000,
        offsetY: 42000 - 720 - 8,
        isLastItemMeasured: true,
        lastItemTopY: 40500,
        lastItemHeight: 1480,
        preferAnimated: false,
        msSinceLastHeightGrowth: 180,
        elapsedMs: 480,
        attempts: 4,
      }),
    ).toEqual({ kind: 'done' });

    // 7. 超过最大耗时或最大推进步数时安全熔断结束
    expect(
      evaluateBottomSeekStep({
        itemCount: 50,
        layoutHeight: 720,
        contentHeight: 3600,
        offsetY: 0,
        isLastItemMeasured: false,
        lastItemTopY: null,
        lastItemHeight: null,
        preferAnimated: false,
        msSinceLastHeightGrowth: 0,
        elapsedMs: 2800,
        attempts: 5,
      }),
    ).toEqual({ kind: 'done' });
    expect(
      evaluateBottomSeekStep({
        itemCount: 50,
        layoutHeight: 720,
        contentHeight: 3600,
        offsetY: 0,
        isLastItemMeasured: false,
        lastItemTopY: null,
        lastItemHeight: null,
        preferAnimated: false,
        msSinceLastHeightGrowth: 0,
        elapsedMs: 500,
        attempts: 32,
      }),
    ).toEqual({ kind: 'done' });
  });

  it('shouldShowScrollFabGroup 严格仅在用户滑动期间显示快捷按钮，未滑动时隐藏', () => {
    // 未滑动时：无论位于顶部、中间还是底部均隐藏
    expect(
      shouldShowScrollFabGroup({
        hasAnyContent: true,
        isUserScrollActive: false,
        isNearTop: true,
        isNearBottom: false,
      }),
    ).toBe(false);
    expect(
      shouldShowScrollFabGroup({
        hasAnyContent: true,
        isUserScrollActive: false,
        isNearTop: false,
        isNearBottom: false,
      }),
    ).toBe(false);
    expect(
      shouldShowScrollFabGroup({
        hasAnyContent: true,
        isUserScrollActive: false,
        isNearTop: false,
        isNearBottom: true,
      }),
    ).toBe(false);

    // 用户滑动时：不在顶部或不在底部时显示；整页不足一屏（既近顶又近底）或空列表仍隐藏
    expect(
      shouldShowScrollFabGroup({
        hasAnyContent: true,
        isUserScrollActive: true,
        isNearTop: false,
        isNearBottom: true,
      }),
    ).toBe(true);
    expect(
      shouldShowScrollFabGroup({
        hasAnyContent: true,
        isUserScrollActive: true,
        isNearTop: true,
        isNearBottom: false,
      }),
    ).toBe(true);
    expect(
      shouldShowScrollFabGroup({
        hasAnyContent: true,
        isUserScrollActive: true,
        isNearTop: true,
        isNearBottom: true,
      }),
    ).toBe(false);
    expect(
      shouldShowScrollFabGroup({
        hasAnyContent: false,
        isUserScrollActive: true,
        isNearTop: false,
        isNearBottom: false,
      }),
    ).toBe(false);
  });

  it('本地权威落盘轮次追踪精确区分本机提交与跨端更新且支持 TTL 过期', () => {
    vi.useFakeTimers();
    try {
      clearLocallySettledTurns();
      markTurnSettledLocally('card-1', 'turn-51');
      expect(isTurnSettledLocally('card-1', 'turn-51')).toBe(true);
      expect(isTurnSettledLocally('card-1', 'turn-50')).toBe(false);
      expect(isTurnSettledLocally('card-2', 'turn-51')).toBe(false);

      vi.advanceTimersByTime(6_000);
      expect(isTurnSettledLocally('card-1', 'turn-51')).toBe(false);
    } finally {
      clearLocallySettledTurns();
      vi.useRealTimers();
    }
  });

  it('mediaCache 支持同步内存命中查询并在逐出/清空时同步失效', async () => {
    const serverKey = 'relay:test-server-memory-hit';
    const mediaPath = '/api/v1/media/avatar-sync-hit';
    const downloadSpy = vi
      .spyOn(transportManager, 'downloadToFile')
      .mockResolvedValue({ mimeType: 'image/png', sizeBytes: 512 });

    try {
      expect(mediaCache.peekMemoryCachedPathUri(mediaPath, serverKey)).toBeNull();
      const resolvedUri = await mediaCache.getCachedPathUri(mediaPath, {
        serverIdentityKey: serverKey,
        forceRefresh: true,
      });
      expect(mediaCache.peekMemoryCachedPathUri(mediaPath, serverKey)).toBe(
        resolvedUri,
      );

      await mediaCache.evictPath(mediaPath, serverKey);
      expect(mediaCache.peekMemoryCachedPathUri(mediaPath, serverKey)).toBeNull();
    } finally {
      downloadSpy.mockRestore();
      await mediaCache.clearCache(serverKey);
    }
  });

  it('RelayTransportClient 持续收到已解密业务帧时刷新活性时间戳，不误触发心跳超时断连', async () => {
    vi.useFakeTimers();
    const daemonKeys = generateX25519KeyPair();
    let daemonCodec: ProtectedCodec | null = null;
    let fakeWsInstance: {
      readyState: number;
      binaryType: string;
      onopen: ((event: unknown) => void) | null;
      onmessage: ((event: { data: unknown }) => void) | null;
      onerror: ((event: unknown) => void) | null;
      onclose: ((event: { code?: number; reason?: string }) => void) | null;
      send: (data: string | ArrayBuffer | Uint8Array) => void;
      close: (code?: number, reason?: string) => void;
      closedCode: number | null;
    } | null = null;

    class MockRelayWebSocket implements WebSocketLike {
      public readyState = 0;
      public binaryType = 'arraybuffer';
      public onopen: ((event: unknown) => void) | null = null;
      public onmessage: ((event: { data: unknown }) => void) | null = null;
      public onerror: ((event: unknown) => void) | null = null;
      public onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
      public closedCode: number | null = null;

      constructor(_url: string) {
        fakeWsInstance = this;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: string | ArrayBuffer | Uint8Array): void {
        if (typeof data === 'string') {
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === 'e2ee_hello') {
            const accepted = acceptDaemonHandshake(data, daemonKeys.privateKey);
            daemonCodec = accepted.codec;
            queueMicrotask(() => {
              this.onmessage?.({ data: accepted.readyText });
            });
          }
          return;
        }
        if (daemonCodec) {
          const raw =
            data instanceof Uint8Array ? data : new Uint8Array(data);
          const dec = daemonCodec.decrypt(true, raw);
          if (dec.kind === 'text' && dec.text) {
            const msg = JSON.parse(dec.text) as { type?: string };
            if (msg.type === 'auth') {
              const authOk = daemonCodec.encrypt(
                JSON.stringify({ kind: 'control', event_type: 'auth_ok' }),
              );
              queueMicrotask(() => {
                this.onmessage?.({ data: authOk.payload });
              });
            }
            // 故意不回复 pong，模拟大流量期间 pong 排队延迟，仅靠业务流帧维持活性
          }
        }
      }

      close(code?: number, reason?: string): void {
        this.closedCode = code ?? 1000;
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const client = new RelayTransportClient({
      profile: {
        id: 'p-relay-hb',
        name: '测试中转',
        mode: 'relay',
        relayEndpoint: 'wss://relay.example.test',
        relayServerId: 'srv-hb-test',
        daemonPublicKeyB64: encodeBase64(daemonKeys.publicKey),
        minimumSecurity: 'protected',
        hasAuthToken: true,
      },
      secrets: { authToken: 'secret-token' },
      WebSocketImpl: MockRelayWebSocket,
    });

    try {
      const connectPromise = client.connect();
      await vi.advanceTimersByTimeAsync(20);
      await connectPromise;
      expect(client.getStatus()).toBe('connected');
      expect(daemonCodec).not.toBeNull();
      expect(fakeWsInstance).not.toBeNull();

      // 连续 90 秒（超过 60s 心跳超时阈值）期间没有收到 pong，但每 20 秒收到合法加密流式帧
      for (let i = 0; i < 4; i += 1) {
        await vi.advanceTimersByTimeAsync(20_000);
        const frame = daemonCodec!.encrypt(
          JSON.stringify({
            kind: 'transient',
            card_id: 'card-1',
            event_type: 'text_delta',
            payload: { turn_id: 't-1', content_index: 0, delta: `片段${i}` },
          }),
        );
        fakeWsInstance!.onmessage?.({ data: frame.payload });
      }
      await vi.advanceTimersByTimeAsync(10_000);

      // 连接必须保持健康在线，绝不能被误判为 4000 Heartbeat timeout
      expect(client.getStatus()).toBe('connected');
      expect(fakeWsInstance!.closedCode).toBeNull();
    } finally {
      client.disconnect();
      vi.useRealTimers();
    }
  });
});
