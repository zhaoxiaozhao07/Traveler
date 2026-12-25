import { describe, expect, it } from 'vitest';
import { createScopedStorage, kvStorage } from '@/lib/storage';
import {
  cronToTime,
  encodePathSegments,
  formatCompactTokens,
  formatCountdown,
  formatDurationMs,
  formatFileSize,
  formatRelativeTime,
  formatTime,
  formatTokenCount,
  formatTokens,
  formatTurnFooterMetrics,
  generateUuid,
  isValidHHMM,
  normalizeBaseUrl,
  timeToCron,
} from '@/lib/utils';
import { computeLineDiff } from '@/lib/textDiff';
import { darkColors, darkTheme, getTheme, lightColors, lightTheme } from '@/theme/tokens';

describe('foundation: kvStorage 同步存储封装', () => {
  it('在 Node/Vitest 测试环境下自动降级为 memory 并支持全类型同步读写', () => {
    kvStorage.clearAll();
    expect(kvStorage.backend).toBe('memory');

    kvStorage.setString('theme', 'light');
    expect(kvStorage.getString('theme')).toBe('light');

    kvStorage.setNumber('last_seq_id', 42);
    expect(kvStorage.getNumber('last_seq_id')).toBe(42);

    kvStorage.setBoolean('debug', true);
    expect(kvStorage.getBoolean('debug')).toBe(true);

    kvStorage.setJson('profile', { id: 'p1', mode: 'relay' });
    expect(kvStorage.getJson<{ id: string; mode: string }>('profile')).toEqual({
      id: 'p1',
      mode: 'relay',
    });

    expect(kvStorage.contains('theme')).toBe(true);
    kvStorage.delete('theme');
    expect(kvStorage.contains('theme')).toBe(false);
  });

  it('createScopedStorage 按 server_identity_key 隔离多后端命名空间', () => {
    kvStorage.clearAll();
    const s1 = createScopedStorage('srv_alpha');
    const s2 = createScopedStorage('srv_beta');

    s1.setNumber('last_seq_id', 100);
    s2.setNumber('last_seq_id', 5);

    expect(s1.getNumber('last_seq_id')).toBe(100);
    expect(s2.getNumber('last_seq_id')).toBe(5);
    expect(s1.getAllKeys()).toEqual(['last_seq_id']);

    s1.clearAll();
    expect(s1.getNumber('last_seq_id')).toBeUndefined();
    expect(s2.getNumber('last_seq_id')).toBe(5);
  });
});

describe('foundation: utils 与 textDiff', () => {
  it('正确编码路径段并保留斜杠结构', () => {
    expect(encodePathSegments('/MainAgentWorkSpace/世界书/角色 01.md')).toBe(
      'MainAgentWorkSpace/%E4%B8%96%E7%95%8C%E4%B9%A6/%E8%A7%92%E8%89%B2%2001.md',
    );
  });

  it('正确完成 Cron 与 HH:MM 双向转换', () => {
    expect(isValidHHMM('02:30')).toBe(true);
    expect(isValidHHMM('25:00')).toBe(false);
    expect(cronToTime('30 2 * * *')).toBe('02:30');
    expect(timeToCron('02:30')).toBe('30 2 * * *');
  });

  it('正确格式化 Token、文件大小、耗时、倒计时与时间戳', () => {
    expect(formatTokenCount(1250)).toBe('1.3K');
    expect(formatTokens(1_500_000)).toBe('1.50M');
    expect(formatCompactTokens(1_000_000)).toBe('1M');
    expect(formatCompactTokens(1_500_000)).toBe('1.5M');
    expect(formatCompactTokens(128_000)).toBe('128K');
    expect(formatCompactTokens(12_430)).toBe('12.4K');
    expect(formatCompactTokens(684)).toBe('684');
    expect(
      formatTurnFooterMetrics({
        main: {
          input: 2000,
          cache_read: 8000,
          output: 1200,
          reasoning: 520,
          text_output: 680,
          tps: 54.2,
          context_tokens: 12400,
          context_window: 1_000_000,
        },
      }),
    ).toBe('正文 680 · 54.2 tok/s · 上下文 12.4K/1M · 缓存 80%');
    // 旧历史轮次兼容：使用 fallbackContextWindow 补齐总长度并自动扣除思考 Token
    expect(
      formatTurnFooterMetrics(
        { main: { input: 1000, cache_read: 9000, output: 1500, reasoning: 900 } },
        128_000,
      ),
    ).toBe('正文 600 · 上下文 11.5K/128K · 缓存 90%');
    // 无用量开场白不显示全 0 指标
    expect(formatTurnFooterMetrics({})).toBeNull();
    expect(formatFileSize(2048)).toBe('2.0 KB');
    expect(formatDurationMs(2350)).toBe('2.4 秒');
    expect(formatCountdown(1000 + 125, 1000)).toBe('3 分钟后');
    expect(formatRelativeTime(Date.now() - 10_000)).toBe('刚刚');
    expect(formatTime(0)).toBe('-');
    expect(normalizeBaseUrl('http://192.168.1.2:8000///')).toBe(
      'http://192.168.1.2:8000',
    );
  });

  it('生成合法的 RFC 4122 v4 UUID', () => {
    const id1 = generateUuid();
    const id2 = generateUuid();
    expect(id1).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(id1).not.toBe(id2);
  });

  it('computeLineDiff 准确计算行级增删差异', () => {
    const diff = computeLineDiff('第一行\n第二行\n第三行', '第一行\n第二行改\n第三行\n第四行');
    expect(diff.hasChanges).toBe(true);
    expect(diff.removedCount).toBe(1);
    expect(diff.addedCount).toBe(2);
  });
});

describe('foundation: theme tokens 完整性校验', () => {
  it('明亮模式与深色模式完整对齐手册语义色彩令牌', () => {
    expect(lightColors.background).toBe('#FFFFFF');
    expect(lightColors.card).toBe('#FAFAFA');
    expect(lightColors.sidebar).toBe('#F4F4F5');
    expect(lightColors.primary).toBe('#18181B');
    expect(lightColors.accent).toBe('#2563EB');

    expect(darkColors.background).toBe('#121214');
    expect(darkColors.card).toBe('#18181B');
    expect(darkColors.sidebar).toBe('#1F1F23');
    expect(darkColors.accent).toBe('#60A5FA');

    expect(getTheme('light')).toBe(lightTheme);
    expect(getTheme('dark')).toBe(darkTheme);
  });
});
