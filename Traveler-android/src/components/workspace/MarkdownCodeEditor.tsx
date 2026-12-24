import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  ArrowLeft,
  Code2,
  Eye,
  Info,
  Lock,
  Save,
  Settings2,
  Trash2,
} from 'lucide-react-native';
import {
  deleteCardFile,
  queryKeys,
  readCardFile,
  writeCardFile,
} from '@/api/endpoints';
import type { CardFileEntry } from '@/api/types';
import { MarkdownBlock } from '@/components/chat';
import { ConfirmDialog, LoadingSpinner, toast } from '@/components/common';
import { PillBadge, PrimaryButton, SurfaceCard } from '@/components/ui';
import { useTheme } from '@/theme';

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function isStateCurrentPath(filePath: string): boolean {
  return normalizeRelPath(filePath).toLowerCase() === 'state/current.json';
}

export function isStateDirPath(filePath: string): boolean {
  const norm = normalizeRelPath(filePath);
  return norm === 'State' || norm.startsWith('State/');
}

function isCardYamlPath(filePath: string): boolean {
  return normalizeRelPath(filePath).toLowerCase() === 'card.yaml';
}

const PROTECTED_WORKSPACE_PATHS = new Set([
  'card.yaml',
  'state/current.json',
  'state/schema.json',
  'mainagentworkspace/identity.md',
  'mainagentworkspace/soul.md',
  'mainagentworkspace/agents.md',
]);

function isProtectedFilePath(filePath: string): boolean {
  return PROTECTED_WORKSPACE_PATHS.has(normalizeRelPath(filePath).toLowerCase());
}

function isMarkdownFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith('.md') ||
    lower.endsWith('.markdown') ||
    lower.endsWith('.mdx')
  );
}

export interface MarkdownCodeEditorProps {
  cardId: string;
  entry: CardFileEntry;
  directorDebugMode: boolean;
  /** 当外层页面已有统一返回顶栏时隐藏内层重复返回按钮，避免双返回栏 */
  hideBackButton?: boolean;
  onBack: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenCardSettings?: () => void;
}

/**
 * 角色工作区文件全屏阅读与源码编辑器：
 * - 支持「渲染预览」与「源码编辑」切换；
 * - 对 read_only 文件与 State/current.json 严格展示只读锁标并禁用编辑保存；
 * - 保存调用 writeCardFile 并提示已生成 Git 快照；存在未保存改动返回时弹窗确认拦截。
 */
export function MarkdownCodeEditor({
  cardId,
  entry,
  directorDebugMode,
  hideBackButton = false,
  onBack,
  onDirtyChange,
  onOpenCardSettings,
}: MarkdownCodeEditorProps) {
  const { colors, radii, spacing, touchTarget, typography } = useTheme();
  const queryClient = useQueryClient();

  const isStateCurrent = isStateCurrentPath(entry.path);
  const isReadOnly = Boolean(entry.read_only || isStateCurrent);
  const isMarkdown = isMarkdownFile(entry.path);
  const isCardYaml = isCardYamlPath(entry.path);

  const [viewMode, setViewMode] = useState<'preview' | 'edit'>('preview');
  const [draftContent, setDraftContent] = useState('');
  const [baselineContent, setBaselineContent] = useState('');
  const [syncedKey, setSyncedKey] = useState<string | null>(null);
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  const canDeleteFile = !isReadOnly && !isProtectedFilePath(entry.path);

  const fileKey = `${cardId}::${entry.path}`;

  const contentQuery = useQuery({
    queryKey: queryKeys.cardFileContent(cardId, entry.path, directorDebugMode),
    queryFn: () => readCardFile(cardId, entry.path, directorDebugMode),
    staleTime: 5_000,
  });

  const isDirty = Boolean(
    !isReadOnly && syncedKey === fileKey && draftContent !== baselineContent,
  );
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  // 切换文件时恢复预览态
  useEffect(() => {
    setViewMode('preview');
    setSyncedKey(null);
    setDraftContent('');
    setBaselineContent('');
  }, [fileKey]);

  // 安全同步服务端内容（避免覆盖用户正在编辑的脏草稿）
  useEffect(() => {
    if (!contentQuery.isSuccess || !contentQuery.data) {
      return;
    }
    if (
      normalizeRelPath(contentQuery.data.path) !== normalizeRelPath(entry.path)
    ) {
      return;
    }
    const latest = contentQuery.data.content;
    if (syncedKey !== fileKey) {
      setBaselineContent(latest);
      setDraftContent(latest);
      setSyncedKey(fileKey);
      return;
    }
    if (!isDirtyRef.current && latest !== baselineContent) {
      setBaselineContent(latest);
      setDraftContent(latest);
    }
  }, [
    baselineContent,
    contentQuery.data,
    contentQuery.isSuccess,
    entry.path,
    fileKey,
    syncedKey,
  ]);

  const saveMutation = useMutation({
    mutationFn: (nextContent: string) =>
      writeCardFile(cardId, entry.path, nextContent),
    onSuccess: (res, savedText) => {
      setBaselineContent(savedText);
      queryClient.setQueryData(
        queryKeys.cardFileContent(cardId, entry.path, directorDebugMode),
        {
          card_id: cardId,
          path: entry.path,
          content: savedText,
        },
      );
      void queryClient.invalidateQueries({
        queryKey: ['cards', cardId, 'files'],
      });
      if (isStateDirPath(entry.path)) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.cardStatePrefix(cardId),
        });
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      const shortCommit = res.commit ? res.commit.slice(0, 7) : 'HEAD';
      toast.success(`已保存并自动生成 Git 快照（${shortCommit}）`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存文件失败');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteCardFile(cardId, entry.path),
    onSuccess: (res) => {
      setDeleteConfirmOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['cards', cardId, 'files'] });
      void queryClient.invalidateQueries({ queryKey: ['cards', cardId, 'fileContent'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cardGitLog(cardId, directorDebugMode) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(`已删除文件 ${res.path}`);
      onDirtyChange?.(false);
      onBack();
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除文件失败');
    },
  });

  const handleRequestBack = useCallback(() => {
    if (isDirty) {
      setLeaveConfirmOpen(true);
      return;
    }
    onBack();
  }, [isDirty, onBack]);

  const handleSave = () => {
    if (isReadOnly || !isDirty || saveMutation.isPending) {
      return;
    }
    saveMutation.mutate(draftContent);
  };

  return (
    <KeyboardAvoidingView
      testID="workspace-file-editor"
      style={[styles.container, { backgroundColor: colors.background }]}
      behavior="padding"
    >
      {/* 文件工具栏 */}
      <View
        style={[
          styles.toolbar,
          {
            backgroundColor: colors.card,
            borderBottomColor: colors.border,
            paddingHorizontal: spacing.md,
          },
        ]}
      >
        {!hideBackButton ? (
          <Pressable
            testID="workspace-editor-back-btn"
            accessibilityRole="button"
            accessibilityLabel="返回文件目录"
            onPress={handleRequestBack}
            hitSlop={touchTarget.hitSlop}
            style={({ pressed }) => [
              styles.backBtn,
              {
                borderRadius: radii.md,
                backgroundColor: pressed ? colors.surfaceActive : 'transparent',
              },
            ]}
          >
            <ArrowLeft size={18} color={colors.foreground} />
          </Pressable>
        ) : null}

        <View style={styles.pathCol}>
          <View style={styles.nameRow}>
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                fontSize: 14,
                fontWeight: '600',
                color: colors.foreground,
              }}
            >
              {entry.name}
            </Text>
            {isReadOnly ? (
              <PillBadge
                label="只读"
                tone="neutral"
                icon={<Lock size={10} color={colors.foregroundMuted} />}
              />
            ) : isDirty ? (
              <PillBadge label="未保存" tone="warn" dot />
            ) : null}
          </View>
          <Text
            numberOfLines={1}
            style={{
              fontFamily: 'monospace',
              fontSize: 11,
              color: colors.foregroundMuted,
            }}
          >
            {entry.path}
          </Text>
        </View>

        {!isReadOnly ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            {canDeleteFile ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="删除此文件"
                onPress={() => setDeleteConfirmOpen(true)}
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: radii.md,
                  borderWidth: 1,
                  borderColor: colors.danger,
                  backgroundColor: colors.dangerSoft,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Trash2 size={14} color={colors.danger} />
              </Pressable>
            ) : null}
            <PrimaryButton
              testID="workspace-editor-save-btn"
              label="保存"
              variant={isDirty ? 'primary' : 'secondary'}
              size="sm"
              loading={saveMutation.isPending}
              disabled={!isDirty}
              icon={
                <Save
                  size={13.5}
                  color={isDirty ? colors.primaryFg : colors.foregroundMuted}
                />
              }
              onPress={handleSave}
            />
          </View>
        ) : null}
      </View>

      {/* 预览 / 源码编辑切换栏 */}
      {!isReadOnly ? (
        <View
          style={[
            styles.modeRow,
            {
              backgroundColor: colors.background,
              borderBottomColor: colors.borderSubtle,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          <View
            style={[
              styles.modeSwitchTrack,
              {
                backgroundColor: colors.sidebar,
                borderRadius: radii.md,
              },
            ]}
          >
            <Pressable
              testID="workspace-editor-preview-tab"
              onPress={() => setViewMode('preview')}
              style={[
                styles.modeBtn,
                {
                  borderRadius: radii.sm,
                  backgroundColor:
                    viewMode === 'preview' ? colors.background : 'transparent',
                },
              ]}
            >
              <Eye
                size={13.5}
                color={
                  viewMode === 'preview'
                    ? colors.accent
                    : colors.foregroundMuted
                }
              />
              <Text
                style={{
                  fontSize: 12.5,
                  fontWeight: viewMode === 'preview' ? '600' : '500',
                  color:
                    viewMode === 'preview'
                      ? colors.foreground
                      : colors.foregroundMuted,
                }}
              >
                渲染预览
              </Text>
            </Pressable>

            <Pressable
              testID="workspace-editor-source-tab"
              onPress={() => setViewMode('edit')}
              style={[
                styles.modeBtn,
                {
                  borderRadius: radii.sm,
                  backgroundColor:
                    viewMode === 'edit' ? colors.background : 'transparent',
                },
              ]}
            >
              <Code2
                size={13.5}
                color={
                  viewMode === 'edit' ? colors.accent : colors.foregroundMuted
                }
              />
              <Text
                style={{
                  fontSize: 12.5,
                  fontWeight: viewMode === 'edit' ? '600' : '500',
                  color:
                    viewMode === 'edit'
                      ? colors.foreground
                      : colors.foregroundMuted,
                }}
              >
                源码编辑
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* State/current.json 运行态只读专项提示条（与 Web 端对齐） */}
      {isStateCurrent ? (
        <View style={{ paddingHorizontal: spacing.md, paddingTop: spacing.sm }}>
          <SurfaceCard variant="warn" style={{ padding: 10 }}>
            <View style={styles.tipRow}>
              <Lock size={14} color={colors.directorWarn} />
              <Text
                style={{
                  flex: 1,
                  fontSize: 12,
                  lineHeight: 17,
                  color: colors.foreground,
                }}
              >
                State/current.json 为结构化状态运行态快照，每轮对话后由 StateAgent 自动校验结算并生成 Git 记录，不支持手动修改。
              </Text>
            </View>
          </SurfaceCard>
        </View>
      ) : null}

      {/* card.yaml 元数据温馨提示 */}
      {isCardYaml ? (
        <View style={{ paddingHorizontal: spacing.md, paddingTop: spacing.sm }}>
          <SurfaceCard variant="accent" style={{ padding: 10 }}>
            <View style={styles.tipRow}>
              <Info size={14} color={colors.accent} />
              <Text
                style={{
                  flex: 1,
                  fontSize: 12,
                  lineHeight: 17,
                  color: colors.foreground,
                }}
              >
                card.yaml 为角色卡静态元数据；日常调整心跳、触发器或模型槽位建议直接在单卡设置中修改。
              </Text>
              {onOpenCardSettings ? (
                <Pressable onPress={onOpenCardSettings} style={styles.tipBtn}>
                  <Settings2 size={13} color={colors.accent} />
                  <Text
                    style={{
                      fontSize: 11.5,
                      fontWeight: '600',
                      color: colors.accent,
                    }}
                  >
                    单卡设置
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </SurfaceCard>
        </View>
      ) : null}

      {/* 主内容区 */}
      {contentQuery.isLoading && syncedKey !== fileKey ? (
        <LoadingSpinner fullScreen label="正在读取文件内容..." />
      ) : contentQuery.isError ? (
        <View style={[styles.errorWrap, { padding: spacing.xl }]}>
          <SurfaceCard variant="danger" style={{ width: '100%' }}>
            <View style={styles.tipRow}>
              <AlertCircle size={16} color={colors.danger} />
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: '600',
                  color: colors.danger,
                }}
              >
                文件读取失败
              </Text>
            </View>
            <Text
              style={{
                marginTop: 6,
                fontSize: 13,
                color: colors.foreground,
              }}
            >
              {contentQuery.error instanceof Error
                ? contentQuery.error.message
                : '请检查网络或文件访问权限'}
            </Text>
            <View style={{ marginTop: spacing.md }}>
              <PrimaryButton
                label="重新读取"
                variant="secondary"
                size="sm"
                onPress={() => void contentQuery.refetch()}
              />
            </View>
          </SurfaceCard>
        </View>
      ) : viewMode === 'edit' && !isReadOnly ? (
        <TextInput
          testID="workspace-code-textarea"
          value={draftContent}
          onChangeText={setDraftContent}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          textAlignVertical="top"
          placeholder="在此输入文件内容..."
          placeholderTextColor={colors.foregroundExtraMuted}
          selectionColor={colors.accent}
          style={[
            styles.editorInput,
            typography.code,
            {
              color: colors.foreground,
              backgroundColor: colors.background,
              paddingHorizontal: spacing.lg,
              paddingVertical: spacing.md,
            },
          ]}
        />
      ) : (
        <ScrollView
          style={styles.flex}
          contentContainerStyle={{
            padding: spacing.lg,
            paddingBottom: spacing.xxxl,
          }}
          showsVerticalScrollIndicator={false}
        >
          {draftContent.trim().length === 0 ? (
            <Text style={{ fontSize: 13.5, color: colors.foregroundExtraMuted }}>
              （空文件）
            </Text>
          ) : isMarkdown ? (
            <MarkdownBlock content={draftContent} />
          ) : (
            <SurfaceCard variant="card">
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <Text
                  selectable
                  style={[typography.code, { color: colors.foreground }]}
                >
                  {draftContent}
                </Text>
              </ScrollView>
            </SurfaceCard>
          )}
        </ScrollView>
      )}

      {/* 未保存修改离开拦截确认 */}
      <ConfirmDialog
        visible={deleteConfirmOpen}
        destructive
        title="确认删除工作区文件？"
        description={`确认删除「${entry.path}」吗？删除将写入 Git 历史并同步移除 FTS5 索引。`}
        confirmLabel="确认删除"
        cancelLabel="取消"
        loading={deleteMutation.isPending}
        onCancel={() => {
          if (!deleteMutation.isPending) {
            setDeleteConfirmOpen(false);
          }
        }}
        onConfirm={() => deleteMutation.mutate()}
      />

      <ConfirmDialog
        visible={leaveConfirmOpen}
        title="放弃未保存的修改？"
        description={`文件「${entry.name}」有尚未保存的改动，返回目录树后这些更改将会丢失。`}
        confirmLabel="放弃并返回"
        cancelLabel="继续编辑"
        destructive
        onCancel={() => setLeaveConfirmOpen(false)}
        onConfirm={() => {
          setLeaveConfirmOpen(false);
          onBack();
        }}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  backBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pathCol: {
    flex: 1,
    minWidth: 0,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  modeRow: {
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  modeSwitchTrack: {
    flexDirection: 'row',
    padding: 3,
    gap: 4,
  },
  modeBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 34,
  },
  tipRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  tipBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  errorWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  editorInput: {
    flex: 1,
    width: '100%',
  },
});
