/**
 * 全屏草稿文件审阅、编辑与单列红绿 Diff 模态弹窗（DraftFileEditorModal）。
 * - 拉取 getArchitectFile(relPath)，顶部通过 SegmentedTabs 切换「预览 | 编辑 | 红绿 Diff」；
 * - 顶栏提供一键「标记为已确认」按钮与待删除标记切换；
 * - 锁定文件展示琥珀保护横幅与二次确认解锁入口（传 unlock_confirm: true）；
 * - 编辑模式保存时提交 content + review_status: 'approved'，提示已标记人工修改防 AI 覆盖。
 */

import React, { useEffect, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  Lock,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Unlock,
} from 'lucide-react-native';
import {
  getArchitectFile,
  queryKeys,
  updateArchitectFile,
} from '@/api/endpoints';
import type {
  ArchitectDraftFileDetail,
  ArchitectDraftFileMeta,
  ArchitectUpdateFileResponse,
  DraftRef,
} from '@/api/types';
import { MarkdownBlock } from '@/components/chat';
import { ConfirmDialog, LoadingSpinner, toast } from '@/components/common';
import { PillBadge, PrimaryButton, SegmentedTabs } from '@/components/ui';
import { useTheme } from '@/theme';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';
import {
  getDraftFileStatusBadge,
  getShortDraftPath,
  isMarkdownPath,
} from './architectUtils';

export type DraftEditorMode = 'preview' | 'edit' | 'diff';

export interface DraftFileEditorModalProps {
  session: DraftRef;
  visible: boolean;
  relPath: string | null;
  fileMeta: ArchitectDraftFileMeta | null;
  initialMode?: DraftEditorMode;
  onClose: () => void;
}

/**
 * 全屏草稿文件审阅与编辑器弹窗。
 */
export function DraftFileEditorModal({
  session,
  visible,
  relPath,
  fileMeta,
  initialMode = 'preview',
  onClose,
}: DraftFileEditorModalProps) {
  const queryClient = useQueryClient();
  const { colors, radii, spacing, touchTarget } = useTheme();
  const insets = useSafeAreaInsets();

  const [mode, setMode] = useState<DraftEditorMode>(initialMode);
  const [editContent, setEditContent] = useState<string>('');
  const [editBase, setEditBase] = useState<DraftRef>(session);
  const [isDirty, setIsDirty] = useState<boolean>(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [unlockConfirmOpen, setUnlockConfirmOpen] = useState(false);
  const [discardEditConfirmOpen, setDiscardEditConfirmOpen] = useState(false);

  const {
    data: fileDetail,
    isLoading,
    error: loadError,
    refetch,
  } = useQuery({
    queryKey: queryKeys.architectFile(relPath ?? '__none__', session),
    queryFn: () => getArchitectFile(relPath!, session),
    enabled: visible && Boolean(relPath),
    staleTime: 10_000,
  });

  // 打开新文件时重置视图模式与脏态
  useEffect(() => {
    if (visible && relPath) {
      setMode(initialMode);
      setIsDirty(false);
      setSaveError(null);
    }
  }, [initialMode, relPath, visible]);

  // 同步远端正文到编辑缓冲
  useEffect(() => {
    if (!fileDetail) {
      if (!isDirty) {
        setEditContent('');
      }
      return;
    }
    if (!isDirty) {
      setEditContent(fileDetail.draft_content ?? '');
      setEditBase({ id: fileDetail.session_id, revision: fileDetail.revision });
    }
  }, [fileDetail, isDirty]);

  const applyFileUpdateCache = (
    targetRelPath: string,
    res: ArchitectUpdateFileResponse,
  ) => {
    const detail: ArchitectDraftFileDetail | null = res.file
      ? res.file
      : res.rel_path
        ? (res as ArchitectDraftFileDetail)
        : null;
    if (detail) {
      queryClient.setQueryData(queryKeys.architectFile(targetRelPath, res.session), detail);
    } else {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectFile(targetRelPath),
      });
    }
    if (res.session) {
      queryClient.setQueryData(queryKeys.architectSession, {
        session: res.session,
      });
    } else {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectSession,
      });
    }
  };

  const saveMutation = useMutation({
    mutationFn: ({ target, content }: { target: string; content: string }) =>
      updateArchitectFile(target, {
        content,
        review_status: 'approved',
      }, editBase),
    onSuccess: (res, vars) => {
      applyFileUpdateCache(vars.target, res);
      setIsDirty(false);
      setSaveError(null);
      toast.success(
        `已保存 ${getShortDraftPath(vars.target)}，并标记为人工修改以防 AI 覆盖`,
      );
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : '保存草稿文件失败';
      setSaveError(msg);
      void queryClient.invalidateQueries({ queryKey: queryKeys.architectSession });
      toast.error(msg);
    },
  });

  const approveMutation = useMutation({
    mutationFn: ({
      target,
      nextStatus,
    }: {
      target: string;
      nextStatus: 'approved' | 'pending';
    }) => updateArchitectFile(target, { review_status: nextStatus }, session),
    onSuccess: (res, vars) => {
      applyFileUpdateCache(vars.target, res);
      toast.success(
        vars.nextStatus === 'approved' ? '已标记为已确认' : '已取消确认标记',
      );
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '更新审核状态失败');
    },
  });

  const unlockMutation = useMutation({
    mutationFn: (target: string) =>
      updateArchitectFile(target, {
        is_locked: false,
        unlock_confirm: true,
      }, session),
    onSuccess: (res, target) => {
      applyFileUpdateCache(target, res);
      setUnlockConfirmOpen(false);
      toast.success(`已解锁 ${getShortDraftPath(target)}，现在可编辑`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '解锁文件失败');
    },
  });

  const toggleDeleteMutation = useMutation({
    mutationFn: ({ target, isDeleted }: { target: string; isDeleted: boolean }) =>
      updateArchitectFile(target, { is_deleted: isDeleted }, session),
    onSuccess: (res, vars) => {
      applyFileUpdateCache(vars.target, res);
      if (vars.isDeleted && mode === 'edit') {
        setMode('preview');
      }
      toast.success(vars.isDeleted ? '已标记该文件为待删除' : '已恢复该文件');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '更新删除标记失败');
    },
  });

  const isLocked = Boolean(fileDetail?.is_locked ?? fileMeta?.is_locked);
  const isDeleted = Boolean(fileDetail?.is_deleted ?? fileMeta?.is_deleted);
  const reviewStatus =
    fileDetail?.review_status ?? fileMeta?.review_status ?? 'pending';
  const sourceType =
    fileDetail?.source_type ?? fileMeta?.source_type ?? 'existing';
  const fileSummary = fileDetail?.summary ?? fileMeta?.summary ?? '';
  const hasBaseContent =
    fileDetail?.base_content !== null && fileDetail?.base_content !== undefined;
  const effectiveDraftContent = isDirty
    ? editContent
    : fileDetail?.draft_content ?? '';
  const badge = getDraftFileStatusBadge(sourceType, reviewStatus, isDeleted);

  useEffect(() => {
    if ((isLocked || isDeleted) && mode === 'edit') {
      setMode('preview');
    }
  }, [isDeleted, isLocked, mode]);

  const handleRequestClose = () => {
    if (isDirty) {
      setDiscardEditConfirmOpen(true);
      return;
    }
    onClose();
  };

  const handleCopyContent = async () => {
    try {
      await Clipboard.setStringAsync(effectiveDraftContent);
      toast.success('已复制文件全文');
    } catch {
      toast.error('复制失败');
    }
  };

  const editorTabs = [
    { value: 'preview' as const, label: '预览' },
    {
      value: 'edit' as const,
      label: isDirty ? '编辑 *' : '编辑',
      disabled: isLocked || isDeleted,
    },
    { value: 'diff' as const, label: '红绿 Diff' },
  ];

  return (
    <Modal
      visible={visible}
      animationType="slide"
      statusBarTranslucent
      onRequestClose={handleRequestClose}
    >
      <KeyboardAvoidingView
        behavior="padding"
        style={[
          styles.root,
          {
            backgroundColor: colors.background,
            paddingTop: insets.top,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        {/* 顶栏 */}
        <View
          style={[
            styles.header,
            {
              backgroundColor: colors.background,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Pressable
            testID="architect-file-modal-close-btn"
            onPress={handleRequestClose}
            hitSlop={touchTarget.hitSlop}
            accessibilityRole="button"
            accessibilityLabel="返回草稿清单"
            style={styles.iconBtn}
          >
            <ArrowLeft size={20} color={colors.foreground} />
          </Pressable>

          <View style={styles.titleBlock}>
            <Text
              numberOfLines={1}
              style={[styles.fileName, { color: colors.foreground }]}
            >
              {relPath ? getShortDraftPath(relPath) : '草稿文件'}
            </Text>
            <Text
              numberOfLines={1}
              style={[styles.fullPath, { color: colors.foregroundMuted }]}
            >
              {relPath || ''}
            </Text>
          </View>

          <View style={styles.headerActions}>
            {relPath && !isDeleted ? (
              <Pressable
                testID="architect-file-approve-btn"
                disabled={approveMutation.isPending}
                onPress={() =>
                  approveMutation.mutate({
                    target: relPath,
                    nextStatus:
                      reviewStatus === 'approved' ? 'pending' : 'approved',
                  })
                }
                accessibilityRole="button"
                accessibilityLabel={
                  reviewStatus === 'approved' ? '取消已确认标记' : '标记为已确认'
                }
                style={({ pressed }) => [
                  styles.approveBtn,
                  {
                    backgroundColor:
                      reviewStatus === 'approved'
                        ? colors.statusDotOnlineSoft
                        : colors.sidebar,
                    borderColor:
                      reviewStatus === 'approved'
                        ? colors.statusDotOnline
                        : colors.border,
                    borderRadius: radii.pill,
                    opacity: approveMutation.isPending ? 0.5 : pressed ? 0.75 : 1,
                  },
                ]}
              >
                <Check
                  size={13}
                  color={
                    reviewStatus === 'approved'
                      ? colors.statusDotOnline
                      : colors.foreground
                  }
                />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '600',
                    color:
                      reviewStatus === 'approved'
                        ? colors.statusDotOnline
                        : colors.foreground,
                  }}
                >
                  {reviewStatus === 'approved' ? '已确认' : '标记已确认'}
                </Text>
              </Pressable>
            ) : null}

            {relPath && !isLocked ? (
              <Pressable
                testID="architect-file-delete-toggle-btn"
                disabled={toggleDeleteMutation.isPending}
                onPress={() =>
                  toggleDeleteMutation.mutate({
                    target: relPath,
                    isDeleted: !isDeleted,
                  })
                }
                hitSlop={touchTarget.hitSlop}
                accessibilityRole="button"
                accessibilityLabel={isDeleted ? '恢复该文件' : '标记为待删除'}
                style={styles.iconBtn}
              >
                {isDeleted ? (
                  <RotateCcw size={18} color={colors.accent} />
                ) : (
                  <Trash2 size={18} color={colors.foregroundMuted} />
                )}
              </Pressable>
            ) : null}
          </View>
        </View>

        {/* 次级状态栏 + 三态分段器 */}
        <View
          style={[
            styles.subHeader,
            {
              backgroundColor: colors.card,
              borderBottomColor: colors.borderSubtle,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          <View style={styles.statusRow}>
            <PillBadge label={badge.label} tone={badge.tone} />
            {isLocked ? (
              <PillBadge
                label="已锁定"
                tone="warn"
                icon={<Lock size={11} color={colors.directorWarn} />}
              />
            ) : null}
            <View style={{ flex: 1 }} />
            <Pressable
              onPress={() => void handleCopyContent()}
              hitSlop={touchTarget.hitSlop}
              accessibilityRole="button"
              accessibilityLabel="复制文件全文"
              style={styles.copyInlineBtn}
            >
              <Copy size={13} color={colors.foregroundMuted} />
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                复制
              </Text>
            </Pressable>
          </View>

          <SegmentedTabs<DraftEditorMode>
            testID="architect-file-mode-tabs"
            size="sm"
            options={editorTabs}
            value={mode}
            onChange={setMode}
          />
        </View>

        {/* 锁定保护横幅 */}
        {isLocked ? (
          <View
            style={[
              styles.bannerRow,
              {
                backgroundColor: colors.warnSoft,
                borderBottomColor: colors.directorWarn,
              },
            ]}
          >
            <Lock size={15} color={colors.directorWarn} />
            <Text style={[styles.bannerText, { color: colors.foreground }]}>
              已锁定保护：默认禁止修改历史记忆文件，防止破坏长期对话记忆。
            </Text>
            <Pressable
              testID="architect-file-unlock-btn"
              onPress={() => setUnlockConfirmOpen(true)}
              style={[
                styles.bannerBtn,
                {
                  backgroundColor: colors.background,
                  borderColor: colors.directorWarn,
                  borderRadius: radii.sm,
                },
              ]}
            >
              <Unlock size={12} color={colors.directorWarn} />
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: '600',
                  color: colors.directorWarn,
                }}
              >
                解锁编辑
              </Text>
            </Pressable>
          </View>
        ) : null}

        {/* AI 补充说明摘要 */}
        {fileSummary ? (
          <View
            style={[
              styles.summaryBanner,
              {
                backgroundColor: colors.card,
                borderBottomColor: colors.borderSubtle,
              },
            ]}
          >
            <Sparkles size={14} color={colors.accent} />
            <Text style={[styles.summaryText, { color: colors.foregroundMuted }]}>
              {fileSummary}
            </Text>
          </View>
        ) : null}

        {/* 保存校验错误提示 */}
        {saveError ? (
          <View
            style={[
              styles.bannerRow,
              {
                backgroundColor: colors.dangerSoft,
                borderBottomColor: colors.danger,
              },
            ]}
          >
            <AlertTriangle size={15} color={colors.danger} />
            <Text style={[styles.bannerText, { color: colors.danger }]}>
              {saveError}
            </Text>
          </View>
        ) : null}

        {/* 文件主体展示/编辑/Diff区 */}
        <View style={styles.body}>
          {isLoading ? (
            <LoadingSpinner fullScreen label="正在读取草稿文件内容..." />
          ) : loadError ? (
            <View style={styles.errorBox}>
              <AlertTriangle size={24} color={colors.danger} />
              <Text style={[styles.errorTitle, { color: colors.foreground }]}>
                加载草稿文件失败
              </Text>
              <Text style={[styles.errorDesc, { color: colors.foregroundMuted }]}>
                {loadError instanceof Error ? loadError.message : '未知错误'}
              </Text>
              <PrimaryButton
                label="重试读取"
                variant="secondary"
                size="sm"
                onPress={() => void refetch()}
              />
            </View>
          ) : mode === 'preview' ? (
            <ScrollView
              contentContainerStyle={{ padding: spacing.lg }}
              showsVerticalScrollIndicator
            >
              {relPath && isMarkdownPath(relPath) ? (
                effectiveDraftContent.trim() ? (
                  <MarkdownBlock content={effectiveDraftContent} />
                ) : (
                  <Text
                    style={{
                      fontSize: 13.5,
                      color: colors.foregroundMuted,
                      textAlign: 'center',
                      paddingVertical: 32,
                    }}
                  >
                    文件内容为空
                  </Text>
                )
              ) : (
                <ScrollView
                  horizontal
                  style={[
                    styles.rawCodeCard,
                    {
                      backgroundColor: colors.card,
                      borderColor: colors.border,
                      borderRadius: radii.card,
                    },
                  ]}
                  contentContainerStyle={{ padding: spacing.md }}
                >
                  <Text
                    selectable
                    style={[
                      styles.rawCodeText,
                      { color: colors.foreground },
                    ]}
                  >
                    {effectiveDraftContent || '（文件内容为空）'}
                  </Text>
                </ScrollView>
              )}
            </ScrollView>
          ) : mode === 'edit' ? (
            <View style={styles.editContainer}>
              <TextInput
                testID="architect-file-editor-input"
                value={editContent}
                onChangeText={(val) => {
                  setEditContent(val);
                  setIsDirty(true);
                  if (saveError) {
                    setSaveError(null);
                  }
                }}
                multiline
                autoCapitalize="none"
                autoCorrect={false}
                textAlignVertical="top"
                placeholder="在此编辑草稿内容..."
                placeholderTextColor={colors.foregroundExtraMuted}
                style={[
                  styles.editorTextarea,
                  {
                    backgroundColor: colors.background,
                    color: colors.foreground,
                    padding: spacing.md,
                  },
                ]}
              />

              <View
                style={[
                  styles.editFooter,
                  {
                    backgroundColor: colors.card,
                    borderTopColor: colors.border,
                    paddingHorizontal: spacing.md,
                  },
                ]}
              >
                <PrimaryButton
                  label="撤销改动"
                  variant="secondary"
                  size="sm"
                  disabled={!isDirty || saveMutation.isPending}
                  onPress={() => {
                    setEditContent(fileDetail?.draft_content ?? '');
                    setIsDirty(false);
                    setSaveError(null);
                  }}
                  style={{ flex: 1 }}
                />
                <PrimaryButton
                  testID="architect-file-save-btn"
                  label="保存并标记已确认"
                  variant="primary"
                  size="sm"
                  loading={saveMutation.isPending}
                  disabled={!isDirty || !relPath || saveMutation.isPending}
                  icon={<Save size={14} color={colors.primaryFg} />}
                  onPress={() => {
                    if (relPath) {
                      saveMutation.mutate({
                        target: relPath,
                        content: editContent,
                      });
                    }
                  }}
                  style={{ flex: 2 }}
                />
              </View>
            </View>
          ) : (
            <ScrollView
              contentContainerStyle={{ padding: spacing.md }}
              showsVerticalScrollIndicator
            >
              <UnifiedDiffViewer
                testID="architect-file-diff-viewer"
                baseText={hasBaseContent ? fileDetail?.base_content : ''}
                nextText={isDeleted ? '' : effectiveDraftContent}
                title={relPath ?? undefined}
                baseLabel={hasBaseContent ? '原有基准' : '新建空白'}
                nextLabel={isDeleted ? '标记删除' : '当前草稿'}
              />
            </ScrollView>
          )}
        </View>

        {/* 二次确认解锁受保护文件 */}
        <ConfirmDialog
          visible={unlockConfirmOpen}
          destructive
          title="确认解锁受保护的记忆文件？"
          description={
            relPath
              ? `文件「${relPath}」默认处于锁定保护状态以防止历史对话记忆受损。解锁后，你和构建师均可修改该文件。确定要解锁吗？`
              : undefined
          }
          confirmLabel="确认解锁"
          cancelLabel="保持锁定"
          loading={unlockMutation.isPending}
          onCancel={() => setUnlockConfirmOpen(false)}
          onConfirm={() => {
            if (relPath) {
              unlockMutation.mutate(relPath);
            }
          }}
        />

        {/* 未保存改动拦截 */}
        <ConfirmDialog
          visible={discardEditConfirmOpen}
          destructive
          title="存在未保存的编辑改动"
          description="直接返回将丢失当前编辑器中尚未保存的文本修改，确定放弃并返回吗？"
          confirmLabel="放弃修改"
          cancelLabel="继续编辑"
          onCancel={() => setDiscardEditConfirmOpen(false)}
          onConfirm={() => {
            setDiscardEditConfirmOpen(false);
            setIsDirty(false);
            setSaveError(null);
            onClose();
          }}
        />
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
    minHeight: 54,
  },
  iconBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleBlock: {
    flex: 1,
  },
  fileName: {
    fontSize: 15,
    fontWeight: '600',
  },
  fullPath: {
    fontFamily: 'monospace',
    fontSize: 11,
    marginTop: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  approveBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
    minHeight: 34,
  },
  subHeader: {
    paddingVertical: 10,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  copyInlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 2,
    paddingHorizontal: 4,
  },
  bannerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: 1,
  },
  bannerText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  bannerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderWidth: 1,
  },
  summaryBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  summaryText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  body: {
    flex: 1,
  },
  errorBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 10,
  },
  errorTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  errorDesc: {
    fontSize: 13,
    textAlign: 'center',
  },
  rawCodeCard: {
    borderWidth: 1,
  },
  rawCodeText: {
    fontFamily: 'monospace',
    fontSize: 13,
    lineHeight: 20,
  },
  editContainer: {
    flex: 1,
  },
  editorTextarea: {
    flex: 1,
    fontFamily: 'monospace',
    fontSize: 13,
    lineHeight: 21,
  },
  editFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
});
