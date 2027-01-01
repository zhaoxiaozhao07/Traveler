import React, { useEffect, useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  ArrowLeft,
  Check,
  Copy,
  FileText,
  History,
  PencilLine,
  RotateCw,
  Save,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react-native';
import { editTurnAssistantText, queryKeys } from '@/api/endpoints';
import type {
  DirectorTier,
  RegenerateMode,
  ToolTraceEntry,
  TurnRecord,
  TurnUsage,
  UsageDetail,
} from '@/api/types';
import {
  BottomSheetModal,
  FormField,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
} from '@/components/ui';
import { toast } from '@/components/common';
import {
  formatCostUsd,
  formatTimestamp,
  formatTokenCount,
} from '@/lib/utils';
import { useTheme } from '@/theme';

const DIRECTOR_TIER_META: Record<
  DirectorTier,
  { label: string; description: string }
> = {
  PASS: { label: 'PASS · 静默放行', description: '无需干预剧情节奏' },
  VIBE: { label: 'VIBE · 氛围微调', description: '轻柔调整情绪或环境细节' },
  NUDGE: { label: 'NUDGE · 剧情轻推', description: '引入线索或轻推事件发展' },
  STATE_SHIFT: {
    label: 'STATE_SHIFT · 状态跃迁',
    description: '已触发工作区状态或设定更新',
  },
};

function hasUsageStats(usage?: UsageDetail | TurnUsage | null): boolean {
  if (!usage) {
    return false;
  }
  const topHas = Boolean(
    usage.input ||
      usage.output ||
      usage.cache_read ||
      usage.cache_write ||
      usage.reasoning ||
      usage.total_tokens ||
      usage.cost,
  );
  if (topHas) {
    return true;
  }
  const turnUsage = usage as TurnUsage;
  return (
    hasUsageStats(turnUsage.main) ||
    hasUsageStats(turnUsage.back) ||
    hasUsageStats(turnUsage.state)
  );
}

function extractAssistantFullText(turn: TurnRecord | null): string {
  if (!turn?.assistant_content) {
    return '';
  }
  return turn.assistant_content
    .filter((b) => b.type === 'text' && b.text)
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('\n\n');
}

function extractWorldRecallSnapshots(turn: TurnRecord | null): string[] {
  if (!turn?.tool_trace) {
    return [];
  }
  const out: string[] = [];
  for (const entry of turn.tool_trace as ToolTraceEntry[]) {
    if (
      typeof entry === 'object' &&
      entry !== null &&
      'type' in entry &&
      entry.type === 'world_recall_snapshot' &&
      'content' in entry &&
      typeof entry.content === 'string' &&
      entry.content.trim()
    ) {
      out.push(entry.content.trim());
    }
  }
  return out;
}

function UsageMetricRow({
  label,
  detail,
}: {
  label: string;
  detail: UsageDetail;
}) {
  const { colors } = useTheme();
  const inputTokens = detail.input ?? 0;
  const cacheReadTokens = detail.cache_read ?? 0;
  const totalPrompt = inputTokens + cacheReadTokens;
  const hitRate =
    cacheReadTokens > 0 && totalPrompt > 0
      ? Math.min(100, Math.round((cacheReadTokens / totalPrompt) * 100))
      : null;

  return (
    <View style={styles.usageRow}>
      <Text
        style={{
          fontSize: 12,
          fontWeight: '600',
          color: colors.foreground,
          minWidth: 74,
        }}
      >
        {label}
      </Text>
      <View style={styles.usageTags}>
        <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
          输入 {formatTokenCount(detail.input)}
        </Text>
        <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
          输出 {formatTokenCount(detail.output)}
        </Text>
        {cacheReadTokens > 0 ? (
          <Text
            style={{
              fontSize: 11.5,
              fontWeight: '600',
              color: colors.statusDotOnline,
            }}
          >
            缓存命中 {formatTokenCount(cacheReadTokens)}
            {hitRate !== null ? ` (${hitRate}%)` : ''}
          </Text>
        ) : null}
        {detail.cache_write ? (
          <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
            缓存写入 {formatTokenCount(detail.cache_write)}
          </Text>
        ) : null}
        {detail.reasoning ? (
          <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
            推理 {formatTokenCount(detail.reasoning)}
          </Text>
        ) : null}
        {detail.total_tokens ? (
          <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
            合计 {formatTokenCount(detail.total_tokens)}
          </Text>
        ) : null}
        {detail.cost ? (
          <Text
            style={{
              fontSize: 11.5,
              fontWeight: '600',
              color: colors.directorWarn,
            }}
          >
            {formatCostUsd(detail.cost)}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export type TurnActionSheetInitialPanel =
  | 'menu'
  | 'edit_text'
  | 'full_regen'
  | 'select_text'
  | 'director_details';

export interface TurnActionSheetProps {
  visible: boolean;
  turn: TurnRecord | null;
  /** 是否为最新一轮（决定重生成操作是否可用） */
  isLatestTurn: boolean;
  isBusy: boolean;
  /** 当前角色卡是否启用了结构化状态追踪 */
  stateEnabled?: boolean;
  directorDebugMode: boolean;
  initialPanel?: TurnActionSheetInitialPanel;
  onClose: () => void;
  onRegenerate: (
    mode: RegenerateMode,
    hint?: string | null,
  ) => Promise<void> | void;
  onRequestRewind: (turn: TurnRecord) => void;
  onTurnEdited?: (updated: TurnRecord) => void;
}

/**
 * 触控友好的消息轮次操作底部抽屉（TurnActionSheet）：
 * - 复制全文 / 自由选择局部文本；
 * - 仅重生成角色回复 (main_only) / 连同导演重生成 (full_turn + 临时引导词 hint)；
 * - 回退到此轮 (Rewind)；
 * - 导演调试视角专属：查看导演干预 (<director_note>)、模型与分项 Token / Prefix Cache 命中详情。
 */
export function TurnActionSheet({
  visible,
  turn,
  isLatestTurn,
  isBusy,
  stateEnabled = true,
  directorDebugMode,
  initialPanel = 'menu',
  onClose,
  onRegenerate,
  onRequestRewind,
  onTurnEdited,
}: TurnActionSheetProps) {
  const { colors, radii, spacing, typography } = useTheme();
  const queryClient = useQueryClient();
  const [panel, setPanel] = useState<TurnActionSheetInitialPanel>(initialPanel);
  const [directorHint, setDirectorHint] = useState('');
  const [editDraft, setEditDraft] = useState('');
  const [recalcStateAfterEdit, setRecalcStateAfterEdit] = useState(true);

  const fullText = useMemo(() => extractAssistantFullText(turn), [turn]);

  useEffect(() => {
    if (visible) {
      setPanel(initialPanel);
      setDirectorHint('');
      setEditDraft(fullText);
      setRecalcStateAfterEdit(true);
    }
  }, [visible, initialPanel, turn?.id, fullText]);

  const editMutation = useMutation({
    mutationFn: ({
      nextText,
    }: {
      nextText: string;
      shouldRecalcState?: boolean;
    }) => {
      if (!turn) {
        throw new Error('目标轮次不存在');
      }
      return editTurnAssistantText(
        turn.card_id,
        turn.id,
        nextText,
        directorDebugMode,
      );
    },
    onSuccess: (updated, variables) => {
      queryClient.setQueryData<TurnRecord[]>(
        queryKeys.turns(updated.card_id, directorDebugMode),
        (prev) =>
          prev?.map((item) => (item.id === updated.id ? updated : item)),
      );
      void queryClient.invalidateQueries({
        queryKey: ['cards', updated.card_id, 'turns'],
      });
      onTurnEdited?.(updated);
      toast.success('已保存修改后的回复正文');
      onClose();
      if (variables.shouldRecalcState) {
        void onRegenerate('state_only', null);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存修改失败');
    },
  });
  const worldRecallSnapshots = useMemo(
    () => extractWorldRecallSnapshots(turn),
    [turn],
  );

  const hasDirectorDetails = useMemo(() => {
    if (!directorDebugMode || !turn) {
      return false;
    }
    return Boolean(
      turn.director_tier ||
        turn.director_note ||
        turn.model_used_main ||
        turn.model_used_back ||
        hasUsageStats(turn.usage) ||
        worldRecallSnapshots.length > 0,
    );
  }, [directorDebugMode, turn, worldRecallSnapshots.length]);

  const isOpeningGreeting = Boolean(
    turn && turn.origin === 'proactive' && turn.turn_index === 1 && !turn.model_used_main,
  );
  const canRegenerate = isLatestTurn && !isBusy && !isOpeningGreeting;

  const handleCopyAll = async () => {
    const trimmed = fullText.trim();
    if (!trimmed) {
      toast.info('当前轮次没有可复制的正文内容');
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      await Clipboard.setStringAsync(trimmed);
      toast.success('已复制全文到剪贴板');
      onClose();
    } catch {
      toast.error('复制到剪贴板失败');
    }
  };

  const handleRunFullRegenerate = () => {
    const hint = directorHint.trim() || null;
    onClose();
    void onRegenerate('full_turn', hint);
  };

  const titleByPanel: Record<TurnActionSheetInitialPanel, string> = {
    menu: turn ? `第 ${turn.turn_index} 轮消息操作` : '消息操作',
    edit_text: turn ? `编辑第 ${turn.turn_index} 轮回复` : '编辑回复正文',
    full_regen: '连同导演重生成',
    select_text: '自由选择局部文本',
    director_details: turn ? `导演调试详情 · 第 ${turn.turn_index} 轮` : '导演调试详情',
  };

  return (
    <BottomSheetModal
      testID="turn-action-sheet"
      visible={visible && Boolean(turn)}
      onClose={onClose}
      title={titleByPanel[panel]}
      subtitle={
        panel === 'menu' && turn
          ? `${formatTimestamp(turn.created_at, 'datetime')}${turn.model_used_main ? ` · ${turn.model_used_main}` : ''}`
          : undefined
      }
      headerRight={
        panel !== 'menu' ? (
          <Pressable
            onPress={() => setPanel('menu')}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            style={styles.backToMenuBtn}
          >
            <ArrowLeft size={14} color={colors.accent} />
            <Text style={{ fontSize: 12.5, fontWeight: '600', color: colors.accent }}>
              返回
            </Text>
          </Pressable>
        ) : undefined
      }
    >
      {panel === 'menu' && turn ? (
        <View style={{ gap: spacing.sm }}>
          {/* 复制全文 */}
          <ActionRow
            testID="turn-action-copy"
            icon={<Copy size={17} color={colors.foreground} />}
            title="复制全文"
            description="复制本轮角色回复完整文本"
            onPress={() => void handleCopyAll()}
          />

          {/* 自由选择局部文本 */}
          <ActionRow
            testID="turn-action-select-text"
            icon={<FileText size={17} color={colors.foreground} />}
            title="自由选择局部文本"
            description="打开纯文本视图长按拖选局部段落"
            disabled={!fullText.trim()}
            onPress={() => setPanel('select_text')}
          />

          {/* 直接编辑 AI 回复正文 */}
          <ActionRow
            testID="turn-action-edit-text"
            icon={<PencilLine size={17} color={colors.accent} />}
            title="编辑回复正文"
            description="微调本轮角色回复文本（自动保留思考块与配图引用）"
            disabled={isBusy || turn.status === 'running'}
            onPress={() => {
              setEditDraft(fullText);
              setPanel('edit_text');
            }}
          />

          {/* 重生成（仅最新一轮可用） */}
          {canRegenerate ? (
            <>
              <ActionRow
                testID="turn-action-regen-main"
                icon={<RotateCw size={17} color={colors.accent} />}
                title="仅重生成角色回复 (main_only)"
                description="保留本轮导演判定，仅重新演绎角色回复"
                onPress={() => {
                  onClose();
                  void onRegenerate('main_only', null);
                }}
              />
              <ActionRow
                testID="turn-action-regen-full"
                icon={<Sparkles size={17} color={colors.accent} />}
                title="连同导演重生成 (full_turn)"
                description="回档本轮导演工作区变动，可填写临时剧情引导词"
                onPress={() => setPanel('full_regen')}
              />
              {stateEnabled ? (
                <ActionRow
                  testID="turn-action-regen-state"
                  icon={<SlidersHorizontal size={17} color={colors.accent} />}
                  title="仅重生成状态（状态师）"
                  description="保留本轮角色回复正文，仅重新结算结构化状态"
                  onPress={() => {
                    onClose();
                    void onRegenerate('state_only', null);
                  }}
                />
              ) : null}
            </>
          ) : null}

          {/* 导演干预与 Token 详情（仅导演调试视角可见） */}
          {hasDirectorDetails ? (
            <ActionRow
              testID="turn-action-director-details"
              icon={<SlidersHorizontal size={17} color={colors.directorWarn} />}
              title="查看导演干预与 Token 详情"
              description="查看 director_tier、<director_note> 与分项缓存命中率"
              tone="warn"
              onPress={() => setPanel('director_details')}
            />
          ) : null}

          {/* 回退到此轮 */}
          <ActionRow
            testID="turn-action-rewind"
            icon={<History size={17} color={colors.danger} />}
            title={`回退到第 ${turn.turn_index} 轮 (Rewind)`}
            description="通过 Git 同步回档世界书、记忆与结构化状态并清除后续对话"
            tone="danger"
            disabled={isBusy}
            onPress={() => {
              onClose();
              onRequestRewind(turn);
            }}
          />
        </View>
      ) : null}

      {/* 子视图：直接编辑 AI 回复正文 */}
      {panel === 'edit_text' && turn ? (
        <View style={{ gap: spacing.md }}>
          <Text
            style={{
              fontSize: 12.5,
              lineHeight: 19,
              color: colors.foregroundMuted,
            }}
          >
            修改后将直接持久化到历史记录中并作为后续对话上下文，本轮原有的思考过程与媒体图片引用保持不变。
          </Text>
          <FormField
            testID="turn-action-edit-input"
            label="角色回复正文"
            multiline
            numberOfLines={8}
            placeholder="输入修订后的角色回复..."
            value={editDraft}
            onChangeText={setEditDraft}
          />
          {canRegenerate && stateEnabled ? (
            <Pressable
              testID="turn-action-edit-recalc-state-toggle"
              accessibilityRole="checkbox"
              accessibilityState={{ checked: recalcStateAfterEdit }}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                setRecalcStateAfterEdit((v) => !v);
              }}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 10,
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderRadius: radii.card,
                borderWidth: StyleSheet.hairlineWidth * 2,
                borderColor: recalcStateAfterEdit ? colors.accent : colors.border,
                backgroundColor: recalcStateAfterEdit
                  ? colors.accentSoft
                  : colors.card,
              }}
            >
              <View
                style={{
                  width: 18,
                  height: 18,
                  borderRadius: 5,
                  borderWidth: StyleSheet.hairlineWidth * 2,
                  borderColor: recalcStateAfterEdit
                    ? colors.accent
                    : colors.foregroundMuted,
                  backgroundColor: recalcStateAfterEdit
                    ? colors.accent
                    : 'transparent',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {recalcStateAfterEdit ? (
                  <Check size={12} color="#FFFFFF" />
                ) : null}
              </View>
              <Text
                style={{
                  flex: 1,
                  fontSize: 12.5,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                保存后让状态师按修改后的新正文同步重算本轮状态
              </Text>
            </Pressable>
          ) : null}
          <View style={styles.footerButtons}>
            <PrimaryButton
              label="取消"
              variant="secondary"
              disabled={editMutation.isPending}
              onPress={() => setPanel('menu')}
              style={styles.flexBtn}
            />
            <PrimaryButton
              testID="turn-action-confirm-edit"
              label="保存修改"
              variant="accent"
              loading={editMutation.isPending}
              disabled={!editDraft.trim()}
              icon={<Save size={15} color="#FFFFFF" />}
              onPress={() =>
                editMutation.mutate({
                  nextText: editDraft.trim(),
                  shouldRecalcState:
                    canRegenerate && stateEnabled && recalcStateAfterEdit,
                })
              }
              style={styles.flexBtn}
            />
          </View>
        </View>
      ) : null}

      {/* 子视图：连同导演重生成（含临时引导词 hint） */}
      {panel === 'full_regen' ? (
        <View style={{ gap: spacing.md }}>
          <Text
            style={{
              fontSize: 13.5,
              lineHeight: 20,
              color: colors.foregroundMuted,
            }}
          >
            将先回退本轮的导演工作区改动，再重新触发幕后导演与角色演绎。可填写临时剧情引导，留空则由导演自由判定。
          </Text>
          <FormField
            testID="turn-action-hint-input"
            label="临时剧情引导（可选）"
            multiline
            placeholder="例如：希望角色态度更细腻一些，或者顺着刚才提到的线索展开对话..."
            value={directorHint}
            onChangeText={setDirectorHint}
          />
          <View style={styles.footerButtons}>
            <PrimaryButton
              label="取消"
              variant="secondary"
              onPress={() => setPanel('menu')}
              style={styles.flexBtn}
            />
            <PrimaryButton
              testID="turn-action-confirm-full-regen"
              label="开始重生成"
              variant="accent"
              icon={<RotateCw size={15} color="#FFFFFF" />}
              onPress={handleRunFullRegenerate}
              style={styles.flexBtn}
            />
          </View>
        </View>
      ) : null}

      {/* 子视图：自由选择局部文本 */}
      {panel === 'select_text' ? (
        <View style={{ gap: spacing.md }}>
          <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>
            长按下方文字即可自由拖动选择局部内容进行复制：
          </Text>
          <SurfaceCard variant="card">
            <ScrollView style={{ maxHeight: 360 }} nestedScrollEnabled>
              <Text
                selectable
                style={[typography.body, { color: colors.foreground }]}
              >
                {fullText || '暂无正文内容'}
              </Text>
            </ScrollView>
          </SurfaceCard>
          <PrimaryButton
            label="复制全部内容"
            variant="primary"
            fullWidth
            icon={<Copy size={15} color={colors.primaryFg} />}
            onPress={() => void handleCopyAll()}
          />
        </View>
      ) : null}

      {/* 子视图：导演干预与 Token 详情 */}
      {panel === 'director_details' && turn ? (
        <View style={{ gap: spacing.md }}>
          {/* 档位与模型 */}
          <View style={styles.metaBadgeRow}>
            {turn.director_tier && DIRECTOR_TIER_META[turn.director_tier] ? (
              <PillBadge
                label={DIRECTOR_TIER_META[turn.director_tier].label}
                tone="warn"
                bordered
              />
            ) : null}
            {turn.model_used_main ? (
              <PillBadge label={`主模型：${turn.model_used_main}`} tone="neutral" />
            ) : null}
            {turn.model_used_back ? (
              <PillBadge label={`导演：${turn.model_used_back}`} tone="warn" />
            ) : null}
          </View>

          {/* director_note 原文 */}
          {turn.director_note ? (
            <SurfaceCard variant="warn">
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '600',
                  color: colors.directorWarn,
                  marginBottom: 6,
                }}
              >
                导演指令（&lt;director_note&gt;）
              </Text>
              <Text
                selectable
                style={[typography.code, { color: colors.foreground }]}
              >
                {turn.director_note}
              </Text>
            </SurfaceCard>
          ) : null}

          {/* 分项 Token 与 Prefix Cache 统计 */}
          {hasUsageStats(turn.usage) ? (
            <SurfaceCard variant="card" style={{ gap: 8 }}>
              <Text
                style={{
                  fontSize: 12.5,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                Token 与 Prefix Cache 缓存统计
              </Text>
              {turn.usage.main || turn.usage.back || turn.usage.state ? (
                <>
                  {turn.usage.main && hasUsageStats(turn.usage.main) ? (
                    <UsageMetricRow label="主演员" detail={turn.usage.main} />
                  ) : null}
                  {turn.usage.back && hasUsageStats(turn.usage.back) ? (
                    <UsageMetricRow label="幕后导演" detail={turn.usage.back} />
                  ) : null}
                  {turn.usage.state && hasUsageStats(turn.usage.state) ? (
                    <UsageMetricRow label="状态结算" detail={turn.usage.state} />
                  ) : null}
                  <View
                    style={[
                      styles.usageDivider,
                      { borderTopColor: colors.border },
                    ]}
                  >
                    <UsageMetricRow label="本轮合计" detail={turn.usage} />
                  </View>
                </>
              ) : (
                <UsageMetricRow label="本轮用量" detail={turn.usage} />
              )}
            </SurfaceCard>
          ) : null}

          {/* 世界书 FTS 召回快照 */}
          {worldRecallSnapshots.length > 0 ? (
            <SurfaceCard variant="card" style={{ gap: 6 }}>
              <Text
                style={{
                  fontSize: 12.5,
                  fontWeight: '600',
                  color: colors.directorWarn,
                }}
              >
                世界书 FTS 召回快照（{worldRecallSnapshots.length} 段）
              </Text>
              <Text
                selectable
                style={[typography.code, { color: colors.foregroundMuted }]}
              >
                {worldRecallSnapshots.join('\n\n---\n\n')}
              </Text>
            </SurfaceCard>
          ) : null}

          {/* 回退按钮占位美化圆角 */}
          <View style={{ borderRadius: radii.md }} />
        </View>
      ) : null}
    </BottomSheetModal>
  );
}

function ActionRow({
  icon,
  title,
  description,
  tone = 'default',
  disabled = false,
  onPress,
  testID,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  tone?: 'default' | 'warn' | 'danger';
  disabled?: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const { colors, radii } = useTheme();

  const bg =
    tone === 'warn'
      ? colors.warnSoft
      : tone === 'danger'
        ? colors.dangerSoft
        : colors.card;
  const border =
    tone === 'warn'
      ? colors.directorWarn
      : tone === 'danger'
        ? colors.danger
        : colors.border;
  const titleColor =
    tone === 'warn'
      ? colors.directorWarn
      : tone === 'danger'
        ? colors.danger
        : colors.foreground;

  return (
    <Pressable
      testID={testID}
      disabled={disabled}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={title}
      style={({ pressed }) => [
        styles.actionRow,
        {
          backgroundColor: pressed ? colors.surfaceActive : bg,
          borderColor: border,
          borderRadius: radii.card,
          opacity: disabled ? 0.45 : 1,
        },
      ]}
    >
      <View style={styles.actionIcon}>{icon}</View>
      <View style={styles.actionTextCol}>
        <Text style={{ fontSize: 14.5, fontWeight: '600', color: titleColor }}>
          {title}
        </Text>
        <Text
          style={{
            marginTop: 2,
            fontSize: 12,
            lineHeight: 17,
            color: colors.foregroundMuted,
          }}
        >
          {description}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  actionIcon: {
    width: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionTextCol: {
    flex: 1,
    minWidth: 0,
  },
  backToMenuBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  footerButtons: {
    flexDirection: 'row',
    gap: 10,
  },
  flexBtn: {
    flex: 1,
  },
  metaBadgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  usageRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  usageTags: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  usageDivider: {
    borderTopWidth: StyleSheet.hairlineWidth * 2,
    paddingTop: 8,
  },
});
