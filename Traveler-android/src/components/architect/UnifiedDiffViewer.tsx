/**
 * 移动端单列行内红绿 Unified Diff 审阅组件。
 * 复用 @/lib/textDiff 的 computeLineDiff 引擎，针对手机窄屏优化：
 * - 单列上下紧凑呈现红底删除行（-）与绿底新增行（+）；
 * - 默认支持长行横向滚动，同时支持一键切换自动换行阅读；
 * - 未改动大段上下文自动折叠为可点击展开条。
 */

import React, { memo, useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import {
  CheckCircle2,
  ChevronsDownUp,
  ChevronsUpDown,
  WrapText,
} from 'lucide-react-native';
import { computeLineDiff, type DiffLine } from '@/lib/textDiff';
import { useTheme } from '@/theme';

export interface UnifiedDiffViewerProps {
  /** 基准旧文本 */
  baseText: string | null | undefined;
  /** 当前新草稿文本 */
  nextText: string | null | undefined;
  /** 可选标题（如文件名或开场白名称） */
  title?: string;
  /** 基准侧说明标签 */
  baseLabel?: string;
  /** 目标侧说明标签 */
  nextLabel?: string;
  /** 未改动行保留的上下文行数，默认 2 行 */
  contextLines?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

const DiffRow = memo(function DiffRow({
  line,
  wrapLines,
}: {
  line: DiffLine;
  wrapLines: boolean;
}) {
  const { colors } = useTheme();
  const isAdded = line.kind === 'added';
  const isRemoved = line.kind === 'removed';

  const rowBg = isAdded
    ? colors.diffAddBg
    : isRemoved
      ? colors.diffDelBg
      : 'transparent';

  const markerColor = isAdded
    ? colors.diffAddFg
    : isRemoved
      ? colors.diffDelFg
      : colors.foregroundExtraMuted;

  const lineNumColor = isAdded
    ? colors.diffAddFg
    : isRemoved
      ? colors.diffDelFg
      : colors.foregroundExtraMuted;

  const textColor = isAdded || isRemoved ? colors.foreground : colors.foregroundMuted;

  return (
    <View style={[styles.diffRow, { backgroundColor: rowBg }]}>
      <Text
        style={[
          styles.lineNumCell,
          {
            color: lineNumColor,
            borderRightColor: colors.borderSubtle,
          },
        ]}
      >
        {line.oldLineNumber ?? ''}
      </Text>
      <Text
        style={[
          styles.lineNumCell,
          {
            color: lineNumColor,
            borderRightColor: colors.borderSubtle,
          },
        ]}
      >
        {line.newLineNumber ?? ''}
      </Text>
      <Text style={[styles.markerCell, { color: markerColor }]}>
        {isAdded ? '+' : isRemoved ? '-' : ' '}
      </Text>
      <Text
        selectable
        style={[
          styles.codeText,
          wrapLines ? styles.codeTextWrap : styles.codeTextNoWrap,
          { color: textColor },
        ]}
      >
        {line.text || ' '}
      </Text>
    </View>
  );
});

/**
 * 单列行内红绿 Diff 查看器。
 */
export const UnifiedDiffViewer = memo(function UnifiedDiffViewer({
  baseText,
  nextText,
  title,
  baseLabel,
  nextLabel,
  contextLines = 2,
  style,
  testID,
}: UnifiedDiffViewerProps) {
  const { colors, radii } = useTheme();
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [expandAll, setExpandAll] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);

  const diff = useMemo(
    () => computeLineDiff(baseText, nextText, contextLines),
    [baseText, nextText, contextLines],
  );

  const collapsedBlockCount = useMemo(
    () => diff.blocks.filter((b) => b.type === 'collapsed').length,
    [diff.blocks],
  );

  const handleToggleExpandAll = () => {
    setExpandAll((prev) => {
      const next = !prev;
      if (!next) {
        setExpandedIds({});
      }
      return next;
    });
  };

  const renderBlocks = () => (
    <View style={styles.blocksContainer}>
      {diff.blocks.map((block) => {
        if (block.type === 'line') {
          return (
            <DiffRow
              key={block.id}
              line={block.line}
              wrapLines={wrapLines}
            />
          );
        }

        const isExpanded = expandAll || Boolean(expandedIds[block.id]);
        if (isExpanded) {
          return (
            <View key={block.id}>
              {block.lines.map((line, idx) => (
                <DiffRow
                  key={`${block.id}-expanded-${idx}`}
                  line={line}
                  wrapLines={wrapLines}
                />
              ))}
            </View>
          );
        }

        return (
          <Pressable
            key={block.id}
            onPress={() =>
              setExpandedIds((prev) => ({
                ...prev,
                [block.id]: true,
              }))
            }
            accessibilityRole="button"
            accessibilityLabel={`展开 ${block.hiddenCount} 行未改动内容`}
            style={({ pressed }) => [
              styles.collapsedBar,
              {
                backgroundColor: pressed ? colors.surfaceActive : colors.sidebar,
                borderTopColor: colors.borderSubtle,
                borderBottomColor: colors.borderSubtle,
              },
            ]}
          >
            <ChevronsUpDown size={13} color={colors.accent} />
            <Text style={[styles.collapsedText, { color: colors.foregroundMuted }]}>
              展开 {block.hiddenCount} 行未改动内容
            </Text>
          </Pressable>
        );
      })}
    </View>
  );

  return (
    <View
      testID={testID}
      style={[
        styles.container,
        {
          backgroundColor: colors.background,
          borderColor: colors.border,
          borderRadius: radii.card,
        },
        style,
      ]}
    >
      {/* 顶部统计与工具栏 */}
      <View
        style={[
          styles.header,
          {
            backgroundColor: colors.card,
            borderBottomColor: colors.border,
          },
        ]}
      >
        <View style={styles.headerMeta}>
          {title ? (
            <Text
              numberOfLines={1}
              style={[styles.titleText, { color: colors.foreground }]}
            >
              {title}
            </Text>
          ) : null}
          <View style={styles.statsRow}>
            {baseLabel && nextLabel ? (
              <Text
                numberOfLines={1}
                style={[styles.labelPair, { color: colors.foregroundMuted }]}
              >
                {baseLabel} {'->'} {nextLabel}
              </Text>
            ) : null}
            <View
              style={[
                styles.countPill,
                { backgroundColor: colors.diffAddBg, borderRadius: radii.sm },
              ]}
            >
              <Text style={[styles.countText, { color: colors.diffAddFg }]}>
                +{diff.addedCount}
              </Text>
            </View>
            <View
              style={[
                styles.countPill,
                { backgroundColor: colors.diffDelBg, borderRadius: radii.sm },
              ]}
            >
              <Text style={[styles.countText, { color: colors.diffDelFg }]}>
                -{diff.removedCount}
              </Text>
            </View>
          </View>
        </View>

        <View style={styles.headerActions}>
          <Pressable
            onPress={() => setWrapLines((prev) => !prev)}
            accessibilityRole="button"
            accessibilityLabel={wrapLines ? '切换为横向滚动' : '切换为自动换行'}
            style={({ pressed }) => [
              styles.toolChip,
              {
                backgroundColor: wrapLines
                  ? colors.accentSoft
                  : pressed
                    ? colors.surfaceActive
                    : colors.background,
                borderColor: wrapLines ? colors.accent : colors.border,
                borderRadius: radii.sm,
              },
            ]}
          >
            <WrapText
              size={13}
              color={wrapLines ? colors.accent : colors.foregroundMuted}
            />
            <Text
              style={[
                styles.toolChipText,
                { color: wrapLines ? colors.accent : colors.foregroundMuted },
              ]}
            >
              {wrapLines ? '换行' : '横滑'}
            </Text>
          </Pressable>

          {collapsedBlockCount > 0 ? (
            <Pressable
              onPress={handleToggleExpandAll}
              accessibilityRole="button"
              accessibilityLabel={expandAll ? '折叠未改动区' : '展开全部上下文'}
              style={({ pressed }) => [
                styles.toolChip,
                {
                  backgroundColor: pressed ? colors.surfaceActive : colors.background,
                  borderColor: colors.border,
                  borderRadius: radii.sm,
                },
              ]}
            >
              {expandAll ? (
                <ChevronsDownUp size={13} color={colors.foregroundMuted} />
              ) : (
                <ChevronsUpDown size={13} color={colors.foregroundMuted} />
              )}
              <Text
                style={[styles.toolChipText, { color: colors.foregroundMuted }]}
              >
                {expandAll ? '折叠' : '全展'}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Diff 主体内容 */}
      {!diff.hasChanges ? (
        <View style={styles.emptyBox}>
          <CheckCircle2 size={24} color={colors.statusDotOnline} />
          <Text style={[styles.emptyTitle, { color: colors.foreground }]}>
            当前内容与基准版本完全一致
          </Text>
          <Text style={[styles.emptyDesc, { color: colors.foregroundMuted }]}>
            已自动忽略换行符（CRLF/LF）与末尾空行差异
          </Text>
        </View>
      ) : wrapLines ? (
        <View style={styles.bodyWrap}>{renderBlocks()}</View>
      ) : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator
          contentContainerStyle={styles.horizontalScrollContent}
        >
          {renderBlocks()}
        </ScrollView>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  headerMeta: {
    flex: 1,
    gap: 4,
  },
  titleText: {
    fontFamily: 'monospace',
    fontSize: 12,
    fontWeight: '600',
  },
  statsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  labelPair: {
    fontSize: 11.5,
  },
  countPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  countText: {
    fontFamily: 'monospace',
    fontSize: 11,
    fontWeight: '700',
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  toolChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderWidth: 1,
  },
  toolChipText: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  horizontalScrollContent: {
    minWidth: '100%',
    paddingVertical: 4,
  },
  bodyWrap: {
    paddingVertical: 4,
  },
  blocksContainer: {
    minWidth: '100%',
  },
  diffRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingVertical: 2,
    minHeight: 22,
  },
  lineNumCell: {
    width: 34,
    paddingHorizontal: 4,
    textAlign: 'right',
    fontFamily: 'monospace',
    fontSize: 11,
    lineHeight: 19,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  markerCell: {
    width: 20,
    textAlign: 'center',
    fontFamily: 'monospace',
    fontSize: 12,
    lineHeight: 19,
    fontWeight: '700',
  },
  codeText: {
    fontFamily: 'monospace',
    fontSize: 12.5,
    lineHeight: 19,
    paddingRight: 14,
  },
  codeTextWrap: {
    flex: 1,
    flexShrink: 1,
  },
  codeTextNoWrap: {
    flexShrink: 0,
  },
  collapsedBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 7,
    paddingHorizontal: 12,
    marginVertical: 2,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  collapsedText: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  emptyBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 32,
    paddingHorizontal: 16,
    gap: 6,
  },
  emptyTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  emptyDesc: {
    fontSize: 12,
    textAlign: 'center',
  },
});
