import React, { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { BookOpen, ChevronDown, ChevronUp } from 'lucide-react-native';
import { BottomSheetModal } from '@/components/ui';
import { useTheme } from '@/theme';
import { MarkdownBlock } from './MarkdownBlock';

export interface PlayerBriefCardProps {
  /** 角色卡 ID（切卡时自动重置为默认折叠态） */
  cardId: string;
  /** 面向玩家的背景简报 Markdown 文本 */
  brief: string;
  /** 是否尚未发送首条用户消息 */
  isFreshOpening?: boolean;
  /** 展开/收起状态切换回调（供外层列表对齐卡片顶部） */
  onExpandedChange?: (expanded: boolean) => void;
}

/**
 * 移动端对话开头默认折叠的「前情背景」卡片：
 * - 默认收起不挤占阅读视野，点击即展开查看当前身份、现实处境与已知人物关系；
 * - 仅向玩家与幕后导演展示，绝不会剧透给前台角色。
 */
export function PlayerBriefCard({
  cardId,
  brief,
  isFreshOpening = false,
  onExpandedChange,
}: PlayerBriefCardProps) {
  const { colors, radii } = useTheme();
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [cardId]);

  const trimmed = brief.trim();
  if (!trimmed) {
    return null;
  }

  const handleToggle = () => {
    setExpanded((prev) => {
      const next = !prev;
      onExpandedChange?.(next);
      return next;
    });
  };

  return (
    <View
      testID="player-brief-card"
      style={[
        styles.card,
        {
          backgroundColor: colors.card,
          borderColor: colors.border,
          borderRadius: radii.card,
        },
      ]}
    >
      <Pressable
        testID="player-brief-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={handleToggle}
        style={({ pressed }) => [
          styles.header,
          {
            backgroundColor: pressed ? colors.surfaceActive : 'transparent',
          },
        ]}
      >
        <View
          style={[
            styles.iconBox,
            {
              backgroundColor: colors.accentSoft,
              borderRadius: radii.md,
            },
          ]}
        >
          <BookOpen size={15} color={colors.accent} />
        </View>

        <View style={styles.titleCol}>
          <View style={styles.titleRow}>
            <Text
              style={{
                fontSize: 13,
                fontWeight: '700',
                color: colors.foreground,
              }}
            >
              前情背景
            </Text>
            {isFreshOpening && !expanded ? (
              <View
                style={[
                  styles.badge,
                  {
                    backgroundColor: colors.accentSoft,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 10,
                    fontWeight: '600',
                    color: colors.accent,
                  }}
                >
                  开局建议查阅
                </Text>
              </View>
            ) : null}
          </View>
          <Text
            numberOfLines={1}
            style={{
              fontSize: 11.5,
              color: colors.foregroundMuted,
              marginTop: 1,
            }}
          >
            {expanded
              ? '仅你与幕后导演可见，不会剧透给前台角色'
              : '默认折叠 · 点击展开了解当前身份、处境与已知关系'}
          </Text>
        </View>

        <View
          style={[
            styles.togglePill,
            {
              backgroundColor: colors.sidebar,
              borderColor: colors.borderSubtle,
              borderRadius: radii.pill,
            },
          ]}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: '600',
              color: colors.foregroundMuted,
            }}
          >
            {expanded ? '收起' : '展开'}
          </Text>
          {expanded ? (
            <ChevronUp size={13} color={colors.foregroundMuted} />
          ) : (
            <ChevronDown size={13} color={colors.foregroundMuted} />
          )}
        </View>
      </Pressable>

      {expanded ? (
        <View
          style={[
            styles.body,
            {
              borderTopColor: colors.borderSubtle,
              backgroundColor: colors.background,
            },
          ]}
        >
          <MarkdownBlock content={trimmed} />
        </View>
      ) : null}
    </View>
  );
}

export interface PlayerBriefSheetProps {
  visible: boolean;
  onClose: () => void;
  cardName: string;
  brief: string;
}

/**
 * 顶栏一键唤起的「前情背景」底部抽屉，聊到任意轮次都能秒查背景设定。
 */
export function PlayerBriefSheet({
  visible,
  onClose,
  cardName,
  brief,
}: PlayerBriefSheetProps) {
  const scrollViewRef = useRef<ScrollView | null>(null);
  const trimmed = brief.trim();

  // 每次打开抽屉时强制复位滚动位置至开头第一行
  useEffect(() => {
    if (!visible) {
      return;
    }
    const timer = setTimeout(() => {
      scrollViewRef.current?.scrollTo({ y: 0, animated: false });
    }, 0);
    return () => clearTimeout(timer);
  }, [visible]);

  if (!trimmed) {
    return null;
  }

  return (
    <BottomSheetModal
      testID="player-brief-sheet"
      visible={visible}
      onClose={onClose}
      scrollable={false}
      title={`前情背景 · ${cardName}`}
      subtitle="仅向你与幕后导演展示，前台角色不知晓其中未公开的前提"
    >
      <ScrollView
        ref={scrollViewRef}
        style={{ maxHeight: 480 }}
        showsVerticalScrollIndicator={false}
      >
        <MarkdownBlock content={trimmed} />
      </ScrollView>
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth * 2,
    overflow: 'hidden',
    marginBottom: 12,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  iconBox: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleCol: {
    flex: 1,
    minWidth: 0,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 1.5,
  },
  togglePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  body: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
});
