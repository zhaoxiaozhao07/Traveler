import React, { memo, useCallback, useMemo, useState } from 'react';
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
import * as Haptics from 'expo-haptics';
import { Check, Copy } from 'lucide-react-native';
import { AuthImage, toast } from '@/components/common';
import { mediaCache } from '@/api/mediaCache';
import { getSyntaxPalette, highlightCode } from '@/lib/syntaxHighlight';
import { useUIStore } from '@/stores';
import { useTheme } from '@/theme';
import { formatInlineLatex, MathFormulaBlock } from './MathFormulaView';

// =============================================================================
// 顶层 Markdown 安全分块切分器（对齐 Traveler-web/src/components/chat/MarkdownBlock.tsx）
// =============================================================================

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
const LIST_ITEM_START_RE = /^[ ]{0,3}(?:[-*+]|\d+[.)])\s+/;
const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const HR_RE = /^[ ]{0,3}(?:[-*_][ ]*){3,}$/;
const TABLE_SEP_RE = /^\|?[\s:-]+\|[\s|:-]*$/;
const STANDALONE_IMAGE_RE = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/;
const LOCAL_MEDIA_PATH_RE = /^\/api\/v1\/media\/([^/?#]+)$/;

/**
 * 将完整 Markdown 安全切分为顶层独立块：
 * - 严禁在未闭合的围栏代码块（``` / ~~~）中间切断；
 * - 严禁在未闭合的多行块级公式（$$ ... $$）中间切断；
 * - 连续列表项与缩进续行保持完整不拆碎。
 * 切分后历史闭合块由 React.memo 冻结，流式期间仅刷新末尾活跃块。
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    return [];
  }

  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let currentLines: string[] = [];

  let inFence = false;
  let fenceChar = '';
  let fenceLength = 0;
  let inDisplayMath = false;

  const flushCurrent = () => {
    if (currentLines.length === 0) {
      return;
    }
    const text = currentLines.join('\n').trimEnd();
    if (text.trim().length > 0) {
      blocks.push(text);
    }
    currentLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (inFence) {
      currentLines.push(line);
      const closeRe = new RegExp(
        `^[ ]{0,3}${fenceChar}{${fenceLength},}[ \\t]*$`,
      );
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = '';
        fenceLength = 0;
        flushCurrent();
      }
      continue;
    }

    if (inDisplayMath) {
      currentLines.push(line);
      if (trimmed.endsWith('$$')) {
        inDisplayMath = false;
        flushCurrent();
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0];
      const rest = line.slice(fenceMatch[0].length);
      if (char === '~' || !rest.includes('`')) {
        flushCurrent();
        inFence = true;
        fenceChar = char;
        fenceLength = marker.length;
        currentLines.push(line);
        continue;
      }
    }

    if (trimmed.startsWith('$$')) {
      flushCurrent();
      const afterOpen = trimmed.slice(2);
      if (afterOpen.includes('$$')) {
        blocks.push(line);
      } else {
        inDisplayMath = true;
        currentLines.push(line);
      }
      continue;
    }

    if (!LIST_ITEM_START_RE.test(line) && STANDALONE_IMAGE_RE.test(trimmed)) {
      flushCurrent();
      blocks.push(trimmed);
      continue;
    }

    if (trimmed === '') {
      let nextNonEmptyIdx = i + 1;
      while (
        nextNonEmptyIdx < lines.length &&
        lines[nextNonEmptyIdx].trim() === ''
      ) {
        nextNonEmptyIdx += 1;
      }

      if (currentLines.length > 0 && nextNonEmptyIdx < lines.length) {
        const nextLine = lines[nextNonEmptyIdx];
        const prevIsList = LIST_ITEM_START_RE.test(currentLines[0]);
        const nextIsIndented = /^(?: {2,}|\t)\S/.test(nextLine);
        const nextIsList = LIST_ITEM_START_RE.test(nextLine);
        if (prevIsList && (nextIsIndented || nextIsList)) {
          currentLines.push(line);
          continue;
        }
      }

      flushCurrent();
      continue;
    }

    currentLines.push(line);
  }

  flushCurrent();
  return blocks;
}

// =============================================================================
// 行内富文本解析器（加粗/斜体/删除线/行内代码/行内公式/超链接）
// =============================================================================

interface InlineToken {
  type:
    | 'text'
    | 'bold'
    | 'italic'
    | 'boldItalic'
    | 'strike'
    | 'code'
    | 'math'
    | 'link'
    | 'dialogue';
  content: string;
  href?: string;
}

const INLINE_TOKEN_RE =
  /(`[^`\n]+`|\$\$(?!\s)[^$\n]+?\$\$|\$(?!\s)[^$\n]+?\$|\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)|\*\*\*([^*]+?)\*\*\*|___([^_]+?)___|\*\*([^*]+?)\*\*|__([^_]+?)__|~~([^~]+?)~~|\*([^*\n]+?)\*|_([^_\n]+?)_|(“[^”\n]+”|「[^」\n]+」|『[^』\n]+』))/g;

function tokenizeInline(input: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  INLINE_TOKEN_RE.lastIndex = 0;

  while ((match = INLINE_TOKEN_RE.exec(input)) !== null) {
    if (match.index > lastIdx) {
      tokens.push({ type: 'text', content: input.slice(lastIdx, match.index) });
    }

    const full = match[0];
    if (full.startsWith('`') && full.endsWith('`')) {
      tokens.push({ type: 'code', content: full.slice(1, -1) });
    } else if (full.startsWith('$$') && full.endsWith('$$')) {
      tokens.push({ type: 'math', content: full.slice(2, -2).trim() });
    } else if (full.startsWith('$') && full.endsWith('$')) {
      tokens.push({ type: 'math', content: full.slice(1, -1).trim() });
    } else if (match[2] !== undefined && match[3] !== undefined) {
      tokens.push({ type: 'link', content: match[2], href: match[3] });
    } else if (match[4] !== undefined || match[5] !== undefined) {
      tokens.push({ type: 'boldItalic', content: match[4] ?? match[5] });
    } else if (match[6] !== undefined || match[7] !== undefined) {
      tokens.push({ type: 'bold', content: match[6] ?? match[7] });
    } else if (match[8] !== undefined) {
      tokens.push({ type: 'strike', content: match[8] });
    } else if (match[9] !== undefined || match[10] !== undefined) {
      tokens.push({ type: 'italic', content: match[9] ?? match[10] });
    } else if (match[11] !== undefined) {
      tokens.push({ type: 'dialogue', content: match[11] });
    } else {
      tokens.push({ type: 'text', content: full });
    }

    lastIdx = match.index + full.length;
  }

  if (lastIdx < input.length) {
    tokens.push({ type: 'text', content: input.slice(lastIdx) });
  }

  return tokens;
}

function InlineRichText({
  text,
  style,
}: {
  text: string;
  style?: StyleProp<TextStyle>;
}) {
  const { colors, typography } = useTheme();
  const tokens = useMemo(() => tokenizeInline(text), [text]);
  const narrativeColor = colors.foreground;
  const dialogueColor = colors.foreground;
  const italicThoughtColor = colors.foregroundMuted;

  return (
    <Text
      style={[
        typography.body,
        {
          color: narrativeColor,
        },
        style,
      ]}
    >
      {tokens.map((tok, idx) => {
        const key = `${tok.type}-${idx}`;
        switch (tok.type) {
          case 'dialogue':
            return (
              <Text
                key={key}
                style={{
                  color: dialogueColor,
                }}
              >
                {tok.content}
              </Text>
            );
          case 'bold':
            return (
              <Text
                key={key}
                style={{ fontWeight: '700', color: dialogueColor }}
              >
                {tok.content}
              </Text>
            );
          case 'italic':
            return (
              <Text
                key={key}
                style={{ fontStyle: 'italic', color: italicThoughtColor }}
              >
                {tok.content}
              </Text>
            );
          case 'boldItalic':
            return (
              <Text
                key={key}
                style={{
                  fontWeight: '700',
                  fontStyle: 'italic',
                  color: dialogueColor,
                }}
              >
                {tok.content}
              </Text>
            );
          case 'strike':
            return (
              <Text
                key={key}
                style={{
                  textDecorationLine: 'line-through',
                  color: colors.foregroundMuted,
                }}
              >
                {tok.content}
              </Text>
            );
          case 'code':
            return (
              <Text
                key={key}
                style={{
                  fontFamily: 'monospace',
                  fontSize: 13.5,
                  backgroundColor: colors.sidebar,
                  color: colors.foreground,
                }}
              >
                {` ${tok.content} `}
              </Text>
            );
          case 'math':
            return (
              <Text
                key={key}
                style={{
                  fontFamily: 'serif',
                  fontSize: 15,
                  backgroundColor: colors.accentSoft,
                  color: colors.accent,
                }}
              >
                {` ${formatInlineLatex(tok.content)} `}
              </Text>
            );
          case 'link':
            return (
              <Text
                key={key}
                style={{
                  color: colors.accent,
                  textDecorationLine: 'underline',
                }}
                onPress={() => {
                  if (tok.href) {
                    void Linking.openURL(tok.href).catch(() => {
                      toast.error('无法打开外部链接');
                    });
                  }
                }}
              >
                {tok.content}
              </Text>
            );
          default:
            return <React.Fragment key={key}>{tok.content}</React.Fragment>;
        }
      })}
    </Text>
  );
}

// =============================================================================
// 代码块子组件（等宽横向滚动 + 语言标签 + 一键复制）
// =============================================================================

const CodeFenceBlock = memo(function CodeFenceBlock({
  code,
  language,
}: {
  code: string;
  language: string;
}) {
  const { colors, isDark, radii, touchTarget, typography } = useTheme();
  const [copied, setCopied] = useState(false);

  const displayLang = (language || 'text').trim().toUpperCase();
  const syntaxTokens = useMemo(() => highlightCode(code, language), [code, language]);
  const palette = useMemo(() => getSyntaxPalette(isDark), [isDark]);

  const handleCopy = useCallback(async () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      await Clipboard.setStringAsync(code);
      setCopied(true);
      toast.success('已复制代码内容');
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error('复制代码失败');
    }
  }, [code]);

  return (
    <View
      style={[
        styles.codeCard,
        {
          backgroundColor: colors.card,
          borderColor: colors.border,
          borderRadius: radii.card,
        },
      ]}
    >
      <View
        style={[
          styles.codeHeader,
          {
            backgroundColor: colors.sidebar,
            borderBottomColor: colors.border,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={{
            fontFamily: 'monospace',
            fontSize: 11.5,
            fontWeight: '600',
            color: colors.foregroundMuted,
          }}
        >
          {displayLang}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="复制代码"
          onPress={() => void handleCopy()}
          hitSlop={touchTarget.hitSlop}
          style={({ pressed }) => [
            styles.copyCodeBtn,
            pressed && { opacity: 0.7 },
          ]}
        >
          {copied ? (
            <>
              <Check size={13} color={colors.statusDotOnline} />
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: '600',
                  color: colors.statusDotOnline,
                }}
              >
                已复制
              </Text>
            </>
          ) : (
            <>
              <Copy size={13} color={colors.foregroundMuted} />
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: '500',
                  color: colors.foregroundMuted,
                }}
              >
                复制
              </Text>
            </>
          )}
        </Pressable>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.codeScrollContent}
      >
        <Text selectable style={[typography.code, { color: palette.plain }]}>
          {syntaxTokens.map((tok, idx) => (
            <Text
              key={`st-${idx}`}
              style={{
                color: palette[tok.kind],
                fontStyle: tok.kind === 'comment' ? 'italic' : 'normal',
                fontWeight:
                  tok.kind === 'keyword' || tok.kind === 'diffHunk' ? '600' : '400',
              }}
            >
              {tok.text}
            </Text>
          ))}
        </Text>
      </ScrollView>
    </View>
  );
});

// =============================================================================
// GFM 表格子组件（横向滚动防窄屏撑破）
// =============================================================================

function parseTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

const GfmTableBlock = memo(function GfmTableBlock({
  lines,
}: {
  lines: string[];
}) {
  const { colors, radii } = useTheme();
  const headers = useMemo(() => parseTableCells(lines[0] ?? ''), [lines]);
  const rows = useMemo(
    () => lines.slice(2).map((line) => parseTableCells(line)),
    [lines],
  );

  return (
    <View
      style={[
        styles.tableOuter,
        {
          borderColor: colors.border,
          borderRadius: radii.md,
          backgroundColor: colors.background,
        },
      ]}
    >
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View>
          {/* 表头 */}
          <View
            style={[
              styles.tableRow,
              {
                backgroundColor: colors.sidebar,
                borderBottomColor: colors.border,
                borderBottomWidth: StyleSheet.hairlineWidth * 2,
              },
            ]}
          >
            {headers.map((cell, colIdx) => (
              <View
                key={`th-${colIdx}`}
                style={[
                  styles.tableCell,
                  colIdx > 0 && {
                    borderLeftWidth: StyleSheet.hairlineWidth * 2,
                    borderLeftColor: colors.borderSubtle,
                  },
                ]}
              >
                <InlineRichText
                  text={cell}
                  style={{ fontSize: 13.5, lineHeight: 20, fontWeight: '600' }}
                />
              </View>
            ))}
          </View>

          {/* 表体 */}
          {rows.map((row, rowIdx) => (
            <View
              key={`tr-${rowIdx}`}
              style={[
                styles.tableRow,
                rowIdx < rows.length - 1 && {
                  borderBottomWidth: StyleSheet.hairlineWidth * 2,
                  borderBottomColor: colors.borderSubtle,
                },
              ]}
            >
              {headers.map((_, colIdx) => (
                <View
                  key={`td-${rowIdx}-${colIdx}`}
                  style={[
                    styles.tableCell,
                    colIdx > 0 && {
                      borderLeftWidth: StyleSheet.hairlineWidth * 2,
                      borderLeftColor: colors.borderSubtle,
                    },
                  ]}
                >
                  <InlineRichText
                    text={row[colIdx] ?? ''}
                    style={{ fontSize: 13.5, lineHeight: 20 }}
                  />
                </View>
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
});

// =============================================================================
// 内嵌图片子组件（自动将 /api/v1/media/{id} 转交 AuthImage + 点击进灯箱）
// =============================================================================

const EmbeddedImageBlock = memo(function EmbeddedImageBlock({
  alt,
  src,
}: {
  alt: string;
  src: string;
}) {
  const { colors, radii } = useTheme();
  const openLightbox = useUIStore((s) => s.openLightbox);

  const mediaMatch = LOCAL_MEDIA_PATH_RE.exec(src.trim());
  const mediaId = mediaMatch ? decodeURIComponent(mediaMatch[1]) : undefined;

  const handleOpen = useCallback(async () => {
    if (mediaId) {
      const localUri = await mediaCache
        .getCachedMediaUri(mediaId)
        .catch(() => src);
      openLightbox({
        uri: localUri,
        mediaId,
        title: alt || '插图',
      });
      return;
    }
    openLightbox({
      uri: src,
      title: alt || '插图',
    });
  }, [alt, mediaId, openLightbox, src]);

  return (
    <View
      style={[
        styles.imageWrap,
        {
          borderColor: colors.border,
          borderRadius: radii.card,
          backgroundColor: colors.card,
        },
      ]}
    >
      <AuthImage
        mediaId={mediaId}
        uri={mediaId ? undefined : src}
        fallbackText={alt || '图'}
        contentFit="cover"
        borderRadius={radii.card}
        style={styles.embeddedImage}
        onPress={() => void handleOpen()}
      />
    </View>
  );
});

// =============================================================================
// 单块渲染器（React.memo 冻结历史闭合块）
// =============================================================================

const MarkdownChunk = memo(function MarkdownChunk({
  chunk,
}: {
  chunk: string;
}) {
  const { colors, radii, typography } = useTheme();
  const lines = useMemo(() => chunk.split('\n'), [chunk]);
  const firstLine = lines[0] ?? '';
  const trimmedFirst = firstLine.trim();

  // 1. 围栏代码块
  const fenceMatch = FENCE_OPEN_RE.exec(firstLine);
  if (fenceMatch) {
    const marker = fenceMatch[1];
    const fenceChar = marker[0];
    const language = firstLine.slice(fenceMatch[0].length).trim().split(/\s+/)[0] ?? '';
    const lastLine = lines[lines.length - 1] ?? '';
    const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${marker.length},}[ \\t]*$`);
    const bodyLines =
      lines.length > 1 && closeRe.test(lastLine)
        ? lines.slice(1, -1)
        : lines.slice(1);
    return <CodeFenceBlock code={bodyLines.join('\n')} language={language} />;
  }

  // 2. 块级数学公式 $$ ... $$
  if (trimmedFirst.startsWith('$$')) {
    const formula = chunk
      .trim()
      .replace(/^\$\$/, '')
      .replace(/\$\$$/, '')
      .trim();
    return <MathFormulaBlock formula={formula} />;
  }

  // 3. 分割线（精致居中装饰线）
  if (lines.length === 1 && HR_RE.test(trimmedFirst)) {
    return (
      <View style={styles.hrWrap}>
        <View style={[styles.hrLine, { backgroundColor: colors.border }]} />
        <View style={[styles.hrDot, { backgroundColor: colors.foregroundExtraMuted }]} />
        <View style={[styles.hrLine, { backgroundColor: colors.border }]} />
      </View>
    );
  }

  // 4. 独立图片行
  if (lines.length === 1) {
    const imgMatch = STANDALONE_IMAGE_RE.exec(trimmedFirst);
    if (imgMatch) {
      return <EmbeddedImageBlock alt={imgMatch[1]} src={imgMatch[2]} />;
    }
  }

  // 5. GFM 表格
  if (
    lines.length >= 2 &&
    firstLine.includes('|') &&
    TABLE_SEP_RE.test(lines[1].trim())
  ) {
    return <GfmTableBlock lines={lines} />;
  }

  // 6. 标题（若块内包含标题后紧跟正文则逐行拆 render）
  const headingMatch = HEADING_RE.exec(trimmedFirst);
  if (headingMatch) {
    const level = headingMatch[1].length;
    const headingSizes: Record<number, { fontSize: number; lineHeight: number }> = {
      1: { fontSize: 20, lineHeight: 28 },
      2: { fontSize: 18, lineHeight: 26 },
      3: { fontSize: 16.5, lineHeight: 24 },
      4: { fontSize: 15.5, lineHeight: 23 },
      5: { fontSize: 14.5, lineHeight: 21 },
      6: { fontSize: 14, lineHeight: 20 },
    };
    const metric = headingSizes[level] ?? headingSizes[3];
    const restText = lines.slice(1).join('\n').trim();
    return (
      <View style={{ gap: 6 }}>
        <InlineRichText
          text={headingMatch[2]}
          style={{
            fontSize: metric.fontSize,
            lineHeight: metric.lineHeight,
            fontWeight: '700',
            color: colors.foreground,
          }}
        />
        {restText ? <InlineRichText text={restText} /> : null}
      </View>
    );
  }

  // 7. 引用块（全部或首行以 > 开头）
  if (trimmedFirst.startsWith('>')) {
    const quoteBody = lines
      .map((line) => line.replace(/^[ ]{0,3}>\s?/, ''))
      .join('\n');
    return (
      <View
        style={[
          styles.blockquote,
          {
            borderLeftColor: colors.accent,
            backgroundColor: colors.card,
            borderRadius: radii.sm,
          },
        ]}
      >
        <InlineRichText
          text={quoteBody}
          style={{ color: colors.foregroundMuted }}
        />
      </View>
    );
  }

  // 8. 无序或有序列表
  if (LIST_ITEM_START_RE.test(firstLine)) {
    const items: Array<{ bullet: string; indent: number; body: string }> = [];
    for (const rawLine of lines) {
      if (!rawLine.trim()) {
        continue;
      }
      const ulMatch = /^([ ]*)([-*+])\s+(.*)$/.exec(rawLine);
      const olMatch = /^([ ]*)(\d+[.)])\s+(.*)$/.exec(rawLine);
      if (ulMatch) {
        items.push({
          bullet: '•',
          indent: Math.min(3, Math.floor(ulMatch[1].length / 2)),
          body: ulMatch[3],
        });
      } else if (olMatch) {
        items.push({
          bullet: olMatch[2],
          indent: Math.min(3, Math.floor(olMatch[1].length / 2)),
          body: olMatch[3],
        });
      } else if (items.length > 0) {
        items[items.length - 1].body += `\n${rawLine.trim()}`;
      }
    }

    return (
      <View style={styles.listWrap}>
        {items.map((item, idx) => (
          <View
            key={`li-${idx}`}
            style={[styles.listRow, { paddingLeft: item.indent * 14 }]}
          >
            <Text
              style={[
                typography.body,
                styles.listBullet,
                { color: colors.foregroundMuted },
              ]}
            >
              {item.bullet}
            </Text>
            <View style={styles.listBody}>
              <InlineRichText text={item.body} />
            </View>
          </View>
        ))}
      </View>
    );
  }

  // 9. 独立斜体心理独白段（整段由 *...* 或 _..._ 包裹时呈现柔和左侧细线引语排版）
  const trimmedChunk = chunk.trim();
  const isPureItalicThought =
    lines.length === 1 &&
    ((trimmedChunk.startsWith('*') &&
      trimmedChunk.endsWith('*') &&
      !trimmedChunk.startsWith('**') &&
      trimmedChunk.indexOf('*', 1) === trimmedChunk.length - 1) ||
      (trimmedChunk.startsWith('_') &&
        trimmedChunk.endsWith('_') &&
        !trimmedChunk.startsWith('__') &&
        trimmedChunk.indexOf('_', 1) === trimmedChunk.length - 1)) &&
    trimmedChunk.length > 2;

  if (isPureItalicThought) {
    return (
      <View
        style={[
          styles.thoughtCallout,
          {
            borderLeftColor: colors.border,
          },
        ]}
      >
        <InlineRichText text={trimmedChunk} />
      </View>
    );
  }

  // 10. 普通段落（保留单换行呼吸感）
  return <InlineRichText text={chunk} />;
});

// =============================================================================
// 对外导出：高性能块级 Memo 富文本引擎
// =============================================================================

export interface MarkdownBlockProps {
  /** 完整 Markdown 源文本 */
  content: string;
  /** 是否正处于流式生成中（保留接口对齐 Web 端） */
  isStreaming?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * 移动端高性能块级 Memo Markdown 渲染引擎：
 * - 按空行/代码围栏/块级公式切分顶层块，已闭合历史块通过 React.memo 零重绘；
 * - 适配中文长篇角色扮演沉浸阅读（15.5sp / 26sp 行高，10dp 段落间距）。
 */
export const MarkdownBlock = memo(function MarkdownBlock({
  content,
  style,
}: MarkdownBlockProps) {
  const { typography } = useTheme();
  const blocks = useMemo(() => splitMarkdownBlocks(content), [content]);

  if (blocks.length === 0) {
    return null;
  }

  return (
    <View style={[{ gap: typography.paragraphGap }, style]}>
      {blocks.map((chunk, index) => (
        <MarkdownChunk key={`md-block-${index}`} chunk={chunk} />
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  codeCard: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    overflow: 'hidden',
  },
  codeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  copyCodeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  codeScrollContent: {
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  mathBlock: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  hrWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginVertical: 8,
    paddingHorizontal: 16,
  },
  hrLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth * 2,
  },
  hrDot: {
    width: 4,
    height: 4,
    borderRadius: 2,
    opacity: 0.7,
  },
  thoughtCallout: {
    borderLeftWidth: 2,
    paddingLeft: 11,
    marginVertical: 1,
  },
  blockquote: {
    borderLeftWidth: 3,
    paddingLeft: 12,
    paddingRight: 10,
    paddingVertical: 8,
  },
  listWrap: {
    gap: 6,
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  listBullet: {
    minWidth: 16,
    fontWeight: '600',
  },
  listBody: {
    flex: 1,
    minWidth: 0,
  },
  tableOuter: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    overflow: 'hidden',
  },
  tableRow: {
    flexDirection: 'row',
  },
  tableCell: {
    minWidth: 92,
    maxWidth: 220,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  imageWrap: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    overflow: 'hidden',
    width: '100%',
    maxWidth: 420,
    alignSelf: 'center',
    alignItems: 'center',
    justifyContent: 'center',
  },
  embeddedImage: {
    width: '100%',
    aspectRatio: 4 / 3,
    maxHeight: 320,
    alignSelf: 'center',
  },
});
