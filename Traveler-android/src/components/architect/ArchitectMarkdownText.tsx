/**
 * 角色卡构建师专用原生 Markdown 排版引擎与可折叠思考块组件。
 * 零外部重依赖，支持标题、段落、引用、列表、可横滑代码块（带一键复制）、GFM 简易表格与行内样式，
 * 针对流式增量输出与草稿 Markdown 预览进行了性能优化与明暗双主题适配。
 */

import React, { memo, useEffect, useMemo, useState } from 'react';
import {
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Brain, Check, ChevronDown, ChevronRight, Copy } from 'lucide-react-native';
import { toast } from '@/components/common';
import { formatDurationMs } from '@/lib/utils';
import { useTheme, type Theme } from '@/theme';

// =============================================================================
// Markdown 块级解析结构
// =============================================================================

type MarkdownBlockNode =
  | { type: 'heading'; level: number; text: string }
  | { type: 'code'; language: string; code: string }
  | { type: 'quote'; lines: string[] }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'divider' }
  | { type: 'paragraph'; text: string };

const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const FENCE_RE = /^```([\w+-]*)\s*$/;
const DIVIDER_RE = /^(-{3,}|\*{3,}|_{3,})\s*$/;
const UL_ITEM_RE = /^\s*[-*+]\s+(.+)$/;
const OL_ITEM_RE = /^\s*(\d+)[.)]\s+(.+)$/;
const TABLE_SEP_RE = /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

/**
 * 将 Markdown 源码切分为结构化块级节点数组（兼容流式未闭合代码块）。
 */
function parseMarkdownBlocks(raw: string): MarkdownBlockNode[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const nodes: MarkdownBlockNode[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1. 围栏代码块
    const fenceMatch = FENCE_RE.exec(trimmed);
    if (fenceMatch) {
      const language = fenceMatch[1] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        if (lines[i].trim().startsWith('```')) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      nodes.push({
        type: 'code',
        language,
        code: codeLines.join('\n'),
      });
      continue;
    }

    // 2. 分割线
    if (DIVIDER_RE.test(trimmed)) {
      nodes.push({ type: 'divider' });
      i += 1;
      continue;
    }

    // 3. 标题
    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      nodes.push({
        type: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    // 4. GFM 表格
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      TABLE_SEP_RE.test(lines[i + 1])
    ) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      nodes.push({ type: 'table', headers, rows });
      continue;
    }

    // 5. 引用块
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      nodes.push({ type: 'quote', lines: quoteLines });
      continue;
    }

    // 6. 无序列表
    if (UL_ITEM_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = UL_ITEM_RE.exec(lines[i]);
        if (!m) {
          break;
        }
        items.push(m[1].trim());
        i += 1;
      }
      nodes.push({ type: 'list', ordered: false, items });
      continue;
    }

    // 7. 有序列表
    if (OL_ITEM_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = OL_ITEM_RE.exec(lines[i]);
        if (!m) {
          break;
        }
        items.push(m[2].trim());
        i += 1;
      }
      nodes.push({ type: 'list', ordered: true, items });
      continue;
    }

    // 8. 普通段落（合并连续普通文本行）
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      const nextTrim = next.trim();
      if (
        !nextTrim ||
        FENCE_RE.test(nextTrim) ||
        HEADING_RE.test(nextTrim) ||
        DIVIDER_RE.test(nextTrim) ||
        nextTrim.startsWith('>') ||
        UL_ITEM_RE.test(next) ||
        OL_ITEM_RE.test(next)
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    nodes.push({ type: 'paragraph', text: paraLines.join('\n') });
  }

  return nodes;
}

// =============================================================================
// 行内富文本解析
// =============================================================================

const INLINE_TOKEN_RE =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\n]+\))/g;

/**
 * 渲染行内 Markdown 元素（粗体、斜体、删除线、行内代码与链接）。
 */
function renderInlineTokens(
  text: string,
  theme: Theme,
  baseStyle: TextStyle,
): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  INLINE_TOKEN_RE.lastIndex = 0;

  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parts.push(text.slice(lastIdx, match.index));
    }

    const token = match[0];
    const key = `inline-${match.index}`;

    if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <Text
          key={key}
          style={{
            fontFamily: 'monospace',
            fontSize: Math.max(12, (baseStyle.fontSize ?? 14.5) - 1.5),
            backgroundColor: theme.colors.sidebar,
            color: theme.colors.foreground,
          }}
        >
          {` ${token.slice(1, -1)} `}
        </Text>,
      );
    } else if (
      (token.startsWith('**') && token.endsWith('**')) ||
      (token.startsWith('__') && token.endsWith('__'))
    ) {
      parts.push(
        <Text key={key} style={{ fontWeight: '700', color: theme.colors.foreground }}>
          {token.slice(2, -2)}
        </Text>,
      );
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      parts.push(
        <Text
          key={key}
          style={{
            textDecorationLine: 'line-through',
            color: theme.colors.foregroundMuted,
          }}
        >
          {token.slice(2, -2)}
        </Text>,
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      parts.push(
        <Text key={key} style={{ fontStyle: 'italic' }}>
          {token.slice(1, -1)}
        </Text>,
      );
    } else if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        const label = linkMatch[1];
        const url = linkMatch[2];
        parts.push(
          <Text
            key={key}
            style={{
              color: theme.colors.accent,
              textDecorationLine: 'underline',
            }}
            onPress={() => {
              if (/^https?:\/\//i.test(url)) {
                void Linking.openURL(url).catch(() => {});
              }
            }}
          >
            {label}
          </Text>,
        );
      } else {
        parts.push(token);
      }
    } else {
      parts.push(token);
    }

    lastIdx = match.index + token.length;
  }

  if (lastIdx < text.length) {
    parts.push(text.slice(lastIdx));
  }

  return parts;
}

// =============================================================================
// 代码块子组件（支持横向滚动与一键复制）
// =============================================================================

const CodeBlockView = memo(function CodeBlockView({
  language,
  code,
}: {
  language: string;
  code: string;
}) {
  const { colors, radii, typography } = useTheme();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await Clipboard.setStringAsync(code);
      setCopied(true);
      toast.success('已复制代码块');
      setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error('复制失败');
    }
  };

  return (
    <View
      style={[
        styles.codeBox,
        {
          backgroundColor: colors.sidebar,
          borderColor: colors.border,
          borderRadius: radii.md,
        },
      ]}
    >
      <View
        style={[
          styles.codeHeader,
          {
            borderBottomColor: colors.border,
            backgroundColor: colors.card,
          },
        ]}
      >
        <Text
          style={{
            fontFamily: 'monospace',
            fontSize: 11.5,
            color: colors.foregroundMuted,
            fontWeight: '600',
          }}
        >
          {language || 'code'}
        </Text>
        <Pressable
          onPress={() => void handleCopy()}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          accessibilityRole="button"
          accessibilityLabel="复制代码块"
          style={styles.copyBtn}
        >
          {copied ? (
            <Check size={13} color={colors.statusDotOnline} />
          ) : (
            <Copy size={13} color={colors.foregroundMuted} />
          )}
          <Text
            style={{
              fontSize: 11.5,
              color: copied ? colors.statusDotOnline : colors.foregroundMuted,
              fontWeight: '500',
            }}
          >
            {copied ? '已复制' : '复制'}
          </Text>
        </Pressable>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator
        contentContainerStyle={styles.codeScrollContent}
      >
        <Text
          selectable
          style={[
            typography.code,
            {
              color: colors.foreground,
            },
          ]}
        >
          {code || ' '}
        </Text>
      </ScrollView>
    </View>
  );
});

// =============================================================================
// Markdown 主组件
// =============================================================================

export interface ArchitectMarkdownTextProps {
  content: string;
  /** 是否处于流式输出态（末尾追加轻光标） */
  isStreaming?: boolean;
  /** 紧凑排版用于对话卡片，标准排版用于全屏草稿阅读 */
  compact?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * 构建师原生 Markdown 渲染组件。
 */
export const ArchitectMarkdownText = memo(function ArchitectMarkdownText({
  content,
  isStreaming = false,
  compact = false,
  style,
  testID,
}: ArchitectMarkdownTextProps) {
  const theme = useTheme();
  const { colors, radii } = theme;

  const blocks = useMemo(() => parseMarkdownBlocks(content || ''), [content]);

  const bodyTextStyle: TextStyle = useMemo(
    () => ({
      fontSize: compact ? 14.5 : 15.5,
      lineHeight: compact ? 23 : 26,
      color: colors.foreground,
    }),
    [colors.foreground, compact],
  );

  if (blocks.length === 0) {
    return null;
  }

  return (
    <View testID={testID} style={[styles.root, style]}>
      {blocks.map((block, index) => {
        const key = `md-${block.type}-${index}`;
        const isLast = index === blocks.length - 1;

        switch (block.type) {
          case 'heading': {
            const headingSizes = [19, 17, 15.5, 14.5];
            const fontSize = headingSizes[Math.min(block.level - 1, 3)] ?? 15;
            return (
              <Text
                key={key}
                selectable
                style={{
                  fontSize,
                  lineHeight: Math.round(fontSize * 1.4),
                  fontWeight: '700',
                  color: colors.foreground,
                  marginTop: index > 0 ? 6 : 0,
                }}
              >
                {renderInlineTokens(block.text, theme, { fontSize })}
              </Text>
            );
          }

          case 'code':
            return (
              <CodeBlockView
                key={key}
                language={block.language}
                code={block.code}
              />
            );

          case 'quote':
            return (
              <View
                key={key}
                style={[
                  styles.quoteBox,
                  {
                    borderLeftColor: colors.accent,
                    backgroundColor: colors.card,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <Text
                  selectable
                  style={[
                    bodyTextStyle,
                    { color: colors.foregroundMuted },
                  ]}
                >
                  {renderInlineTokens(block.lines.join('\n'), theme, bodyTextStyle)}
                </Text>
              </View>
            );

          case 'list':
            return (
              <View key={key} style={styles.listBox}>
                {block.items.map((item, itemIdx) => (
                  <View key={`${key}-item-${itemIdx}`} style={styles.listRow}>
                    <Text
                      style={[
                        bodyTextStyle,
                        styles.listBullet,
                        { color: colors.foregroundMuted },
                      ]}
                    >
                      {block.ordered ? `${itemIdx + 1}.` : '•'}
                    </Text>
                    <Text selectable style={[bodyTextStyle, styles.listText]}>
                      {renderInlineTokens(item, theme, bodyTextStyle)}
                    </Text>
                  </View>
                ))}
              </View>
            );

          case 'table':
            return (
              <ScrollView
                key={key}
                horizontal
                showsHorizontalScrollIndicator
                style={[
                  styles.tableScroll,
                  {
                    borderColor: colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <View>
                  <View
                    style={[
                      styles.tableRow,
                      {
                        backgroundColor: colors.sidebar,
                        borderBottomColor: colors.border,
                      },
                    ]}
                  >
                    {block.headers.map((head, hIdx) => (
                      <Text
                        key={`th-${hIdx}`}
                        selectable
                        style={[
                          styles.tableCell,
                          {
                            color: colors.foreground,
                            fontWeight: '600',
                            borderRightColor: colors.borderSubtle,
                          },
                        ]}
                      >
                        {head}
                      </Text>
                    ))}
                  </View>
                  {block.rows.map((row, rIdx) => (
                    <View
                      key={`tr-${rIdx}`}
                      style={[
                        styles.tableRow,
                        {
                          backgroundColor: colors.background,
                          borderBottomColor: colors.borderSubtle,
                        },
                      ]}
                    >
                      {block.headers.map((_, cIdx) => (
                        <Text
                          key={`td-${rIdx}-${cIdx}`}
                          selectable
                          style={[
                            styles.tableCell,
                            {
                              color: colors.foreground,
                              borderRightColor: colors.borderSubtle,
                            },
                          ]}
                        >
                          {row[cIdx] ?? ''}
                        </Text>
                      ))}
                    </View>
                  ))}
                </View>
              </ScrollView>
            );

          case 'divider':
            return (
              <View
                key={key}
                style={[styles.divider, { backgroundColor: colors.border }]}
              />
            );

          case 'paragraph':
          default:
            return (
              <Text key={key} selectable style={bodyTextStyle}>
                {renderInlineTokens(block.text, theme, bodyTextStyle)}
                {isStreaming && isLast ? (
                  <Text style={{ color: colors.accent, fontWeight: '700' }}>
                    {' ▍'}
                  </Text>
                ) : null}
              </Text>
            );
        }
      })}
    </View>
  );
});

// =============================================================================
// 构建师可折叠思考块组件
// =============================================================================

export interface ArchitectThinkingBlockProps {
  content: string;
  isThinking?: boolean;
  hasResponseStarted?: boolean;
  startedAt?: number | null;
  baseElapsedMs?: number;
  durationMs?: number | null;
  defaultExpanded?: boolean;
}

/**
 * 构建师思考过程可折叠卡片：
 * 思考中默认展开并实时计时；正文开始吐字后若用户未手动操作则自动折叠节省竖屏空间。
 */
export const ArchitectThinkingBlock = memo(function ArchitectThinkingBlock({
  content,
  isThinking = false,
  hasResponseStarted = false,
  startedAt = null,
  baseElapsedMs = 0,
  durationMs = null,
  defaultExpanded = false,
}: ArchitectThinkingBlockProps) {
  const { colors, radii, typography } = useTheme();
  const [expanded, setExpanded] = useState(defaultExpanded || isThinking);
  const [userToggled, setUserToggled] = useState(false);
  const [tickNow, setTickNow] = useState(() => Date.now());

  useEffect(() => {
    if (!isThinking) {
      return;
    }
    const timer = setInterval(() => {
      setTickNow(Date.now());
    }, 300);
    return () => clearInterval(timer);
  }, [isThinking]);

  useEffect(() => {
    if (userToggled) {
      return;
    }
    if (isThinking && !hasResponseStarted) {
      setExpanded(true);
    } else if (hasResponseStarted) {
      setExpanded(false);
    }
  }, [hasResponseStarted, isThinking, userToggled]);

  const effectiveDurationMs = useMemo(() => {
    if (isThinking && startedAt !== null) {
      return baseElapsedMs + Math.max(0, tickNow - startedAt);
    }
    if (durationMs !== null && durationMs !== undefined) {
      return durationMs;
    }
    return baseElapsedMs > 0 ? baseElapsedMs : null;
  }, [baseElapsedMs, durationMs, isThinking, startedAt, tickNow]);

  const headerTitle = isThinking
    ? effectiveDurationMs !== null
      ? `正在思考 · ${formatDurationMs(effectiveDurationMs)}`
      : '正在思考...'
    : effectiveDurationMs !== null
      ? `已完成思考（${formatDurationMs(effectiveDurationMs)}）`
      : '思考过程';

  return (
    <View
      style={[
        styles.thinkingCard,
        {
          backgroundColor: colors.card,
          borderColor: colors.border,
          borderRadius: radii.card,
        },
      ]}
    >
      <Pressable
        onPress={() => {
          setUserToggled(true);
          setExpanded((prev) => !prev);
        }}
        accessibilityRole="button"
        accessibilityLabel={expanded ? '收起思考过程' : '展开思考过程'}
        style={styles.thinkingHeader}
      >
        <View style={styles.thinkingHeaderLeft}>
          <Brain
            size={14}
            color={isThinking ? colors.accent : colors.foregroundMuted}
          />
          <Text
            numberOfLines={1}
            style={{
              fontSize: 12.5,
              fontWeight: '600',
              color: isThinking ? colors.accent : colors.foregroundMuted,
            }}
          >
            {headerTitle}
          </Text>
        </View>
        {expanded ? (
          <ChevronDown size={15} color={colors.foregroundMuted} />
        ) : (
          <ChevronRight size={15} color={colors.foregroundMuted} />
        )}
      </Pressable>

      {expanded && content.trim() ? (
        <View
          style={[
            styles.thinkingBody,
            { borderTopColor: colors.borderSubtle },
          ]}
        >
          <Text
            selectable
            style={[
              typography.secondary,
              { color: colors.foregroundMuted },
            ]}
          >
            {content}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    gap: 8,
  },
  codeBox: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  codeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  copyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 2,
    paddingHorizontal: 4,
  },
  codeScrollContent: {
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  quoteBox: {
    borderLeftWidth: 3,
    paddingLeft: 10,
    paddingRight: 8,
    paddingVertical: 6,
  },
  listBox: {
    gap: 4,
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
  },
  listBullet: {
    minWidth: 16,
    textAlign: 'right',
    fontWeight: '600',
  },
  listText: {
    flex: 1,
  },
  tableScroll: {
    borderWidth: 1,
  },
  tableRow: {
    flexDirection: 'row',
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  tableCell: {
    minWidth: 96,
    maxWidth: 220,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12.5,
    lineHeight: 18,
    borderRightWidth: StyleSheet.hairlineWidth * 2,
  },
  divider: {
    height: 1,
    marginVertical: 4,
  },
  thinkingCard: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  thinkingHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 9,
    minHeight: 40,
  },
  thinkingHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flex: 1,
  },
  thinkingBody: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
});
