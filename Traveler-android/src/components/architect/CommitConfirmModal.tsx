/**
 * 角色卡构建师原子落盘确认、409 乐观锁冲突处理与落盘成功双选项弹窗（CommitConfirmModal）。
 * - 确认态：支持确认/修改目标 card_id（新建模式）、确认 state_enabled、改造模式可选保留或重置已有状态数值；
 * - 冲突态：捕获 409 commit_conflict 时完整展示冲突文件清单，用户明确勾选确认后可触发 force: true 强制提交；
 * - 成功态：展示新卡元信息，提供「立即前往与该角色对话」与「留在此处继续微调」双操作按钮。
 */

import React, { useEffect, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  AlertTriangle,
  CheckCircle2,
  CheckSquare,
  Circle,
  MessageSquare,
  SlidersHorizontal,
  Square,
} from 'lucide-react-native';
import type {
  ArchitectCommitRequest,
  ArchitectCommitResponse,
  ArchitectSession,
} from '@/api/types';
import {
  BottomSheetModal,
  FormField,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
  SwitchRow,
} from '@/components/ui';
import { useTheme } from '@/theme';
import {
  resolveSessionDisplayName,
  resolveSuggestedCardId,
  type CommitConflictInfo,
} from './architectUtils';

export interface CommitConfirmModalProps {
  visible: boolean;
  session: ArchitectSession;
  targetCardName?: string | null;
  pendingAiCount: number;
  hasStateSchemaFile: boolean;
  hasSchemaModifiedInRefactor: boolean;
  stateEnabled: boolean;
  resetStateValues: boolean;
  isCommitting: boolean;
  conflict: CommitConflictInfo | null;
  successResult: ArchitectCommitResponse | null;
  onStateEnabledChange: (enabled: boolean) => void;
  onResetStateValuesChange: (reset: boolean) => void;
  onSubmitCommit: (payload: ArchitectCommitRequest) => void;
  onGoToChat: (cardId: string) => void;
  /** 点击 409 冲突文件列表项，直接跳转打开对应文件红绿 Diff 审阅器 */
  onInspectConflictFile?: (relPath: string) => void;
  onClose: () => void;
}

/**
 * 落盘确认、冲突恢复与结果反馈一体化底部弹窗。
 */
export function CommitConfirmModal({
  visible,
  session,
  targetCardName,
  pendingAiCount,
  hasStateSchemaFile,
  hasSchemaModifiedInRefactor,
  stateEnabled,
  resetStateValues,
  isCommitting,
  conflict,
  successResult,
  onStateEnabledChange,
  onResetStateValuesChange,
  onSubmitCommit,
  onGoToChat,
  onInspectConflictFile,
  onClose,
}: CommitConfirmModalProps) {
  const { colors, radii, spacing } = useTheme();
  const [customCardId, setCustomCardId] = useState<string>('');
  const [forceChecked, setForceChecked] = useState<boolean>(false);

  const isRefactor = session.mode === 'refactor';
  const displayName = resolveSessionDisplayName(session, targetCardName);
  const totalFiles = session.files?.length ?? 0;

  // 打开弹窗或会话变更时初始化默认目标 card_id 与强覆勾选
  useEffect(() => {
    if (visible) {
      setCustomCardId(resolveSuggestedCardId(session));
      setForceChecked(false);
    }
  }, [session, visible]);

  // 收到新的冲突对象时重置强制勾选，避免误操作
  useEffect(() => {
    if (conflict) {
      setForceChecked(false);
    }
  }, [conflict]);

  const modalTitle = successResult
    ? successResult.mode === 'refactor'
      ? '角色卡更新已原子应用'
      : '角色卡已正式创建'
    : conflict
      ? '检测到目标角色卡文件冲突'
      : isRefactor
        ? '确认应用改造更新'
        : '确认正式创建角色卡';

  const modalSubtitle = successResult
    ? `角色「${successResult.card?.name ?? successResult.card_id}」已完成 Git 快照与索引重建`
    : conflict
      ? '目标卡在改造期间发生了外部文件变动'
      : `将虚拟草稿箱中的 ${totalFiles} 份文件原子写入工作区并生成 Git 快照`;

  const buildCommitPayload = (force: boolean): ArchitectCommitRequest => {
    const trimmedCardId = customCardId.trim();
    return {
      force,
      reset_state_values: isRefactor ? resetStateValues : false,
      state_enabled: stateEnabled,
      card_id: !isRefactor && trimmedCardId ? trimmedCardId : undefined,
    };
  };

  const renderFooter = () => {
    if (successResult) {
      return (
        <View style={styles.footerStack}>
          <PrimaryButton
            testID="architect-goto-chat-btn"
            label="立即前往与该角色对话"
            variant="accent"
            fullWidth
            icon={<MessageSquare size={16} color="#FFFFFF" />}
            onPress={() => onGoToChat(successResult.card_id)}
          />
          <PrimaryButton
            testID="architect-stay-refine-btn"
            label="留在此处继续微调"
            variant="secondary"
            fullWidth
            icon={<SlidersHorizontal size={15} color={colors.foreground} />}
            onPress={onClose}
          />
        </View>
      );
    }

    if (conflict) {
      return (
        <View style={styles.footerRow}>
          <PrimaryButton
            label="暂不应用"
            variant="secondary"
            disabled={isCommitting}
            onPress={onClose}
            style={{ flex: 1 }}
          />
          <PrimaryButton
            testID="architect-confirm-commit-btn"
            label="强制覆盖并提交"
            variant="danger"
            loading={isCommitting}
            disabled={!forceChecked || isCommitting}
            onPress={() => onSubmitCommit(buildCommitPayload(true))}
            style={{ flex: 1.5 }}
          />
        </View>
      );
    }

    return (
      <View style={styles.footerRow}>
        <PrimaryButton
          label="取消"
          variant="secondary"
          disabled={isCommitting}
          onPress={onClose}
          style={{ flex: 1 }}
        />
        <PrimaryButton
          testID="architect-confirm-commit-btn"
          label={isRefactor ? '确认应用更新' : '确认正式创建'}
          variant="primary"
          loading={isCommitting}
          disabled={isCommitting || totalFiles === 0}
          icon={<CheckCircle2 size={16} color={colors.primaryFg} />}
          onPress={() => onSubmitCommit(buildCommitPayload(false))}
          style={{ flex: 1.6 }}
        />
      </View>
    );
  };

  return (
    <BottomSheetModal
      visible={visible}
      onClose={() => {
        if (!isCommitting) {
          onClose();
        }
      }}
      dismissOnBackdrop={!isCommitting}
      title={modalTitle}
      subtitle={modalSubtitle}
      footer={renderFooter()}
      testID="architect-commit-modal"
    >
      {/* 态 1：落盘成功反馈面板 */}
      {successResult ? (
        <View style={{ gap: spacing.md }}>
          <View
            style={[
              styles.successHero,
              {
                backgroundColor: colors.statusDotOnlineSoft,
                borderColor: colors.statusDotOnline,
                borderRadius: radii.card,
              },
            ]}
          >
            <CheckCircle2 size={32} color={colors.statusDotOnline} />
            <Text style={[styles.successTitle, { color: colors.foreground }]}>
              {successResult.card?.name || successResult.card_id}
            </Text>
            <Text style={[styles.successDesc, { color: colors.foregroundMuted }]}>
              已完成虚拟草稿原子落盘、FTS5 世界书索引重建与系统前缀预热。
            </Text>
          </View>

          <SurfaceCard variant="card" style={{ gap: spacing.sm }}>
            <View style={styles.metaRow}>
              <Text style={[styles.metaLabel, { color: colors.foregroundMuted }]}>
                角色卡标识
              </Text>
              <Text style={[styles.metaValueMono, { color: colors.foreground }]}>
                {successResult.card_id}
              </Text>
            </View>
            <View style={styles.metaRow}>
              <Text style={[styles.metaLabel, { color: colors.foregroundMuted }]}>
                Git 快照提交
              </Text>
              <Text style={[styles.metaValueMono, { color: colors.foreground }]}>
                {successResult.commit_sha.slice(0, 10)}
              </Text>
            </View>
            {successResult.created_initial_greeting ? (
              <View style={styles.metaRow}>
                <Text style={[styles.metaLabel, { color: colors.foregroundMuted }]}>
                  初始开场白
                </Text>
                <PillBadge label="已自动写入首轮对话" tone="online" />
              </View>
            ) : null}
          </SurfaceCard>
        </View>
      ) : conflict ? (
        /* 态 2：409 乐观锁冲突文件清单与强制覆盖确认 */
        <View style={{ gap: spacing.md }}>
          <SurfaceCard variant="danger" style={{ gap: spacing.sm }}>
            <View style={styles.conflictHeader}>
              <AlertTriangle size={18} color={colors.danger} />
              <Text style={[styles.conflictTitle, { color: colors.danger }]}>
                乐观锁冲突告警（409）
              </Text>
            </View>
            <Text style={[styles.conflictDesc, { color: colors.foreground }]}>
              {conflict.message}
            </Text>
          </SurfaceCard>

          {conflict.conflictFiles.length > 0 ? (
            <SurfaceCard variant="card" style={{ gap: spacing.sm }}>
              <Text style={[styles.listTitle, { color: colors.foreground }]}>
                冲突文件清单（共 {conflict.conflictFiles.length} 个，点击查看 Diff）：
              </Text>
              <ScrollView style={styles.conflictList} nestedScrollEnabled>
                {conflict.conflictFiles.map((filePath) => (
                  <Pressable
                    key={filePath}
                    onPress={() => onInspectConflictFile?.(filePath)}
                    disabled={!onInspectConflictFile}
                    style={({ pressed }) => [
                      {
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        borderBottomWidth: StyleSheet.hairlineWidth,
                        borderBottomColor: colors.borderSubtle,
                        paddingVertical: 8,
                        opacity: pressed ? 0.7 : 1,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.conflictFileItem,
                        {
                          color: colors.danger,
                          borderBottomWidth: 0,
                          paddingVertical: 0,
                          flex: 1,
                        },
                      ]}
                    >
                      {filePath}
                    </Text>
                    {onInspectConflictFile ? (
                      <Text
                        style={{
                          fontSize: 11.5,
                          fontWeight: '600',
                          color: colors.accent,
                        }}
                      >
                        查看 Diff
                      </Text>
                    ) : null}
                  </Pressable>
                ))}
              </ScrollView>
            </SurfaceCard>
          ) : null}

          <Pressable
            testID="architect-force-commit-checkbox"
            onPress={() => setForceChecked((prev) => !prev)}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: forceChecked }}
            style={[
              styles.checkboxRow,
              {
                backgroundColor: forceChecked ? colors.dangerSoft : colors.card,
                borderColor: forceChecked ? colors.danger : colors.border,
                borderRadius: radii.md,
              },
            ]}
          >
            {forceChecked ? (
              <CheckSquare size={18} color={colors.danger} />
            ) : (
              <Square size={18} color={colors.foregroundMuted} />
            )}
            <Text style={[styles.checkboxLabel, { color: colors.foreground }]}>
              我已确认上述冲突文件清单，强制以当前构建师草稿覆盖落盘（force: true）
            </Text>
          </Pressable>
        </View>
      ) : (
        /* 态 3：标准落盘确认表单 */
        <View style={{ gap: spacing.md }}>
          {/* 未审核 AI 补充提醒 */}
          {pendingAiCount > 0 ? (
            <SurfaceCard variant="warn" style={styles.warnRow}>
              <AlertTriangle size={17} color={colors.directorWarn} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={[styles.warnTitle, { color: colors.directorWarn }]}>
                  仍有 {pendingAiCount} 份「AI 补充（待审）」文件尚未标记确认
                </Text>
                <Text style={[styles.warnDesc, { color: colors.foreground }]}>
                  你仍可直接落盘，或先返回草稿审核清单逐项查阅红绿 Diff。
                </Text>
              </View>
            </SurfaceCard>
          ) : null}

          {/* 基础摘要卡片 */}
          <SurfaceCard variant="card" style={{ gap: spacing.xs }}>
            <View style={styles.metaRow}>
              <Text style={[styles.metaLabel, { color: colors.foregroundMuted }]}>
                目标角色
              </Text>
              <Text style={[styles.metaValue, { color: colors.foreground }]}>
                {displayName}
              </Text>
            </View>
            <View style={styles.metaRow}>
              <Text style={[styles.metaLabel, { color: colors.foregroundMuted }]}>
                待写入草稿文件
              </Text>
              <Text style={[styles.metaValueMono, { color: colors.foreground }]}>
                {totalFiles} 份
              </Text>
            </View>
            <View style={styles.metaRow}>
              <Text style={[styles.metaLabel, { color: colors.foregroundMuted }]}>
                首轮默认开场白
              </Text>
              <PillBadge
                label={
                  session.selected_greeting !== null ? '已选定开场白' : '留空不设默认'
                }
                tone={session.selected_greeting !== null ? 'online' : 'neutral'}
              />
            </View>
          </SurfaceCard>

          {/* 新建/导卡模式允许自定义目标 card_id */}
          {!isRefactor ? (
            <FormField
              testID="architect-commit-card-id-input"
              label="目标角色卡标识（card_id，可选）"
              value={customCardId}
              onChangeText={setCustomCardId}
              placeholder="留空则根据角色名自动生成唯一目录标识"
              monospace
              autoCapitalize="none"
              autoCorrect={false}
              hint="仅支持字母、数字、下划线或短横线，用于本地工作区目录命名。"
            />
          ) : null}

          {/* 结构化状态开关 */}
          {hasStateSchemaFile ? (
            <SurfaceCard variant="card">
              <SwitchRow
                title="落盘后启用结构化状态追踪 (StateAgent)"
                description="启用后每轮对话自动根据 State/schema.json 结算并追踪数值与标签变化。"
                value={stateEnabled}
                onValueChange={onStateEnabledChange}
                style={{ paddingVertical: 2 }}
              />
            </SurfaceCard>
          ) : null}

          {/* 改造模式专属：状态数值保留 / 重置单选 */}
          {isRefactor && (hasSchemaModifiedInRefactor || hasStateSchemaFile) ? (
            <View style={{ gap: spacing.sm }}>
              <Text style={[styles.groupTitle, { color: colors.foreground }]}>
                已有状态数值处理策略
              </Text>

              <Pressable
                testID="architect-keep-state-option"
                onPress={() => onResetStateValuesChange(false)}
                accessibilityRole="radio"
                accessibilityState={{ checked: !resetStateValues }}
                style={[
                  styles.radioCard,
                  {
                    backgroundColor: !resetStateValues
                      ? colors.accentSoft
                      : colors.card,
                    borderColor: !resetStateValues ? colors.accent : colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                {!resetStateValues ? (
                  <CheckCircle2 size={18} color={colors.accent} />
                ) : (
                  <Circle size={18} color={colors.foregroundMuted} />
                )}
                <View style={styles.radioTextCol}>
                  <Text style={[styles.radioTitle, { color: colors.foreground }]}>
                    保留已聊出的当前状态数值（推荐）
                  </Text>
                  <Text style={[styles.radioDesc, { color: colors.foregroundMuted }]}>
                    非破坏性迁移：保留现有字段进度值，仅对新增字段填充默认值。
                  </Text>
                </View>
              </Pressable>

              <Pressable
                testID="architect-reset-state-option"
                onPress={() => onResetStateValuesChange(true)}
                accessibilityRole="radio"
                accessibilityState={{ checked: resetStateValues }}
                style={[
                  styles.radioCard,
                  {
                    backgroundColor: resetStateValues
                      ? colors.warnSoft
                      : colors.card,
                    borderColor: resetStateValues
                      ? colors.directorWarn
                      : colors.border,
                    borderRadius: radii.md,
                  },
                ]}
              >
                {resetStateValues ? (
                  <CheckCircle2 size={18} color={colors.directorWarn} />
                ) : (
                  <Circle size={18} color={colors.foregroundMuted} />
                )}
                <View style={styles.radioTextCol}>
                  <Text style={[styles.radioTitle, { color: colors.foreground }]}>
                    重置为新模板初始默认值
                  </Text>
                  <Text style={[styles.radioDesc, { color: colors.foregroundMuted }]}>
                    清空历史状态进度，以最新 State/schema.json 的 default 值重新初始化。
                  </Text>
                </View>
              </Pressable>
            </View>
          ) : null}
        </View>
      )}
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  footerStack: {
    gap: 10,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
  },
  successHero: {
    alignItems: 'center',
    paddingVertical: 18,
    paddingHorizontal: 14,
    borderWidth: 1,
    gap: 6,
  },
  successTitle: {
    fontSize: 16.5,
    fontWeight: '700',
  },
  successDesc: {
    fontSize: 12.5,
    lineHeight: 18,
    textAlign: 'center',
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingVertical: 3,
  },
  metaLabel: {
    fontSize: 13,
  },
  metaValue: {
    fontSize: 13.5,
    fontWeight: '600',
    flexShrink: 1,
    textAlign: 'right',
  },
  metaValueMono: {
    fontFamily: 'monospace',
    fontSize: 12.5,
    fontWeight: '600',
  },
  conflictHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  conflictTitle: {
    fontSize: 14,
    fontWeight: '700',
  },
  conflictDesc: {
    fontSize: 13,
    lineHeight: 19,
  },
  listTitle: {
    fontSize: 13,
    fontWeight: '600',
  },
  conflictList: {
    maxHeight: 150,
  },
  conflictFileItem: {
    fontFamily: 'monospace',
    fontSize: 12,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  checkboxRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: 12,
    borderWidth: 1,
  },
  checkboxLabel: {
    flex: 1,
    fontSize: 13,
    lineHeight: 19,
    fontWeight: '500',
  },
  warnRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  warnTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  warnDesc: {
    fontSize: 12,
    lineHeight: 17,
  },
  groupTitle: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  radioCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: 12,
    borderWidth: 1,
  },
  radioTextCol: {
    flex: 1,
    gap: 3,
  },
  radioTitle: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  radioDesc: {
    fontSize: 12,
    lineHeight: 17,
  },
});
