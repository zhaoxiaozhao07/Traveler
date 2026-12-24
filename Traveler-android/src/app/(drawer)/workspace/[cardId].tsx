import React, { useCallback, useEffect, useState } from 'react';
import {
  BackHandler,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  AlertTriangle,
  ArrowLeft,
  Eye,
  RefreshCw,
} from 'lucide-react-native';
import { getCard, getCardState, queryKeys } from '@/api/endpoints';
import type { CardFileEntry } from '@/api/types';
import { ConfirmDialog, LoadingSpinner, toast } from '@/components/common';
import { SegmentedTabs } from '@/components/ui';
import {
  GitHistoryTab,
  isSafeMainPath,
  MarkdownCodeEditor,
  StateReadOnlyTab,
  VfsFileTreeTab,
} from '@/components/workspace';
import { useUIStore, type WorkspaceTab } from '@/stores';
import { useTheme } from '@/theme';

const WORKSPACE_TABS = [
  { value: 'state' as const, label: '状态' },
  { value: 'files' as const, label: '文件' },
  { value: 'git' as const, label: '历史' },
];

/**
 * 角色工作区独立全屏页（/(drawer)/workspace/[cardId]）：
 * - 顶栏返回、角色名、导演调试视角快切按钮与刷新按钮；
 * - 顶部 SegmentedTabs：「状态」（只读）|「文件」（防剧透树 + 全屏预览/源码编辑）；
 * - 若卡片无有效 State/schema.json 则自动回退至「文件」页签；
 * - 支持 query 参数 ?tab=state|files，并完整处理编辑态未保存返回确认。
 */
export default function WorkspaceScreen() {
  const router = useRouter();
  const navigation = useNavigation();
  const params = useLocalSearchParams<{ cardId?: string; tab?: string }>();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { colors, radii, spacing } = useTheme();

  const cardId =
    typeof params.cardId === 'string' && params.cardId.trim()
      ? params.cardId.trim()
      : useUIStore.getState().activeCardId ?? '';

  const requestedTab: WorkspaceTab =
    params.tab === 'state' || params.tab === 'files' || params.tab === 'git'
      ? params.tab
      : 'state';

  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const toggleDirectorDebugMode = useUIStore((s) => s.toggleDirectorDebugMode);

  const [activeTab, setActiveTab] = useState<WorkspaceTab>(requestedTab);
  const [selectedFile, setSelectedFile] = useState<CardFileEntry | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);

  // 路由 tab 参数更新时同步切换页签
  useEffect(() => {
    if (params.tab === 'state' || params.tab === 'files' || params.tab === 'git') {
      setActiveTab(params.tab);
    }
  }, [params.tab]);

  // 切换卡片时清理已打开文件状态
  useEffect(() => {
    setSelectedFile(null);
    setEditorDirty(false);
  }, [cardId]);

  const cardQuery = useQuery({
    queryKey: queryKeys.card(cardId),
    queryFn: () => getCard(cardId),
    enabled: Boolean(cardId),
    staleTime: 15_000,
  });

  const stateQuery = useQuery({
    queryKey: queryKeys.cardState(cardId, directorDebugMode),
    queryFn: () => getCardState(cardId, directorDebugMode),
    enabled: Boolean(cardId),
    staleTime: 10_000,
  });

  const hasSchema = Boolean(stateQuery.data?.has_schema);

  // 若卡片未配置有效 State/schema.json，默认自动切到「文件」页签
  useEffect(() => {
    if (stateQuery.isSuccess && !stateQuery.data.has_schema && activeTab === 'state') {
      setActiveTab('files');
    }
  }, [activeTab, stateQuery.data?.has_schema, stateQuery.isSuccess]);

  // 防剧透守卫：关闭导演调试视角时若正打开非安全路径文件，立即关闭编辑器返回文件树
  useEffect(() => {
    if (
      !directorDebugMode &&
      selectedFile &&
      !isSafeMainPath(selectedFile.path)
    ) {
      setSelectedFile(null);
      setEditorDirty(false);
    }
  }, [directorDebugMode, selectedFile]);

  const handleNavigateBack = useCallback(() => {
    if (selectedFile) {
      if (editorDirty) {
        setLeaveConfirmOpen(true);
        return;
      }
      setSelectedFile(null);
      return;
    }
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(drawer)');
    }
  }, [editorDirty, router, selectedFile]);

  // 拦截 Android 系统物理返回键
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (selectedFile) {
        handleNavigateBack();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [handleNavigateBack, selectedFile]);

  // 拦截 React Navigation 离开事件（如侧滑或编程式导航），防止未保存文件改动静默丢失
  useEffect(() => {
    if (!selectedFile || !editorDirty) {
      return;
    }
    const unsub = navigation.addListener('beforeRemove', (e) => {
      e.preventDefault();
      setLeaveConfirmOpen(true);
    });
    return unsub;
  }, [editorDirty, navigation, selectedFile]);

  const handleRefreshAll = async () => {
    if (!cardId) {
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.cardStatePrefix(cardId) }),
      queryClient.invalidateQueries({ queryKey: ['cards', cardId, 'files'] }),
      selectedFile && !editorDirty
        ? queryClient.invalidateQueries({
            queryKey: queryKeys.cardFileContent(
              cardId,
              selectedFile.path,
              directorDebugMode,
            ),
          })
        : Promise.resolve(),
    ]);
    toast.info('工作区数据已刷新');
  };

  const handleToggleDebug = () => {
    void Haptics.selectionAsync().catch(() => {});
    toggleDirectorDebugMode();
  };

  const card = cardQuery.data;
  // 状态尚在首次加载时保持用户的 activeTab（避免先闪出文件页签再跳回状态页签）
  const effectiveTab: WorkspaceTab =
    activeTab === 'state' && stateQuery.isSuccess && !hasSchema
      ? 'files'
      : activeTab;

  return (
    <View
      testID="workspace-screen"
      style={[styles.screen, { backgroundColor: colors.background }]}
    >
      {/* 顶栏 */}
      <View
        style={[
          styles.topBarOuter,
          {
            paddingTop: insets.top,
            backgroundColor: colors.background,
            borderBottomColor: colors.border,
          },
        ]}
      >
        <View style={[styles.topBarRow, { paddingHorizontal: spacing.sm }]}>
          <Pressable
            testID="workspace-back-btn"
            accessibilityRole="button"
            accessibilityLabel="返回上一页"
            onPress={handleNavigateBack}
            style={({ pressed }) => [
              styles.iconBtn,
              {
                borderRadius: radii.md,
                backgroundColor: pressed ? colors.surfaceActive : 'transparent',
              },
            ]}
          >
            <ArrowLeft size={20} color={colors.foreground} />
          </Pressable>

          <View style={styles.titleCol}>
            <Text
              numberOfLines={1}
              style={{
                fontSize: 16,
                fontWeight: '600',
                color: colors.foreground,
              }}
            >
              {selectedFile
                ? selectedFile.name
                : card?.name
                  ? `${card.name} · 工作区`
                  : '角色工作区'}
            </Text>
          </View>

          <View style={styles.rightActions}>
            <Pressable
              testID="workspace-debug-toggle-btn"
              accessibilityRole="switch"
              accessibilityState={{ checked: directorDebugMode }}
              accessibilityLabel={
                directorDebugMode ? '关闭导演调试视角' : '开启导演调试视角'
              }
              onPress={handleToggleDebug}
              style={({ pressed }) => [
                styles.iconBtn,
                {
                  borderRadius: radii.md,
                  backgroundColor: directorDebugMode
                    ? colors.warnSoft
                    : pressed
                      ? colors.surfaceActive
                      : 'transparent',
                  borderColor: directorDebugMode
                    ? colors.directorWarn
                    : 'transparent',
                  borderWidth: directorDebugMode ? StyleSheet.hairlineWidth * 2 : 0,
                },
              ]}
            >
              {directorDebugMode ? (
                <AlertTriangle size={18} color={colors.directorWarn} />
              ) : (
                <Eye size={19} color={colors.foregroundMuted} />
              )}
            </Pressable>

            <Pressable
              testID="workspace-refresh-btn"
              accessibilityRole="button"
              accessibilityLabel="刷新工作区"
              onPress={() => void handleRefreshAll()}
              style={({ pressed }) => [
                styles.iconBtn,
                {
                  borderRadius: radii.md,
                  backgroundColor: pressed ? colors.surfaceActive : 'transparent',
                },
              ]}
            >
              <RefreshCw size={18} color={colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>

        {directorDebugMode ? (
          <View
            style={[
              styles.debugBanner,
              {
                backgroundColor: colors.warnSoft,
                borderTopColor: colors.borderSubtle,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 11,
                fontWeight: '600',
                color: colors.directorWarn,
              }}
            >
              导演调试视角已开启 · 隐藏状态与幕后文件可见
            </Text>
          </View>
        ) : null}
      </View>

      {/* 主内容区域 */}
      {!cardId || (cardQuery.isLoading && !card) ? (
        <LoadingSpinner fullScreen label="正在载入角色工作区..." />
      ) : selectedFile ? (
        <MarkdownCodeEditor
          cardId={cardId}
          entry={selectedFile}
          directorDebugMode={directorDebugMode}
          hideBackButton
          onBack={() => {
            setSelectedFile(null);
            setEditorDirty(false);
          }}
          onDirtyChange={setEditorDirty}
          onOpenCardSettings={() => {
            router.push({
              pathname: '/(drawer)/card-settings/[cardId]' as never,
              params: { cardId } as never,
            });
          }}
        />
      ) : (
        <View style={styles.flex}>
          {/* 顶部「状态 | 文件」分段切换器 */}
          <View
            style={[
              styles.tabsWrap,
              {
                paddingHorizontal: spacing.lg,
                paddingVertical: spacing.sm,
                borderBottomColor: colors.borderSubtle,
              },
            ]}
          >
            <SegmentedTabs<WorkspaceTab>
              testID="workspace-segmented-tabs"
              options={WORKSPACE_TABS.map((opt) => ({
                ...opt,
                disabled: opt.value === 'state' && stateQuery.isSuccess && !hasSchema,
              }))}
              value={effectiveTab}
              onChange={(next) => setActiveTab(next)}
            />
          </View>

          {effectiveTab === 'state' && card ? (
            <StateReadOnlyTab
              card={card}
              stateData={stateQuery.data}
              isLoading={stateQuery.isLoading}
              isRefetching={stateQuery.isRefetching}
              errorMessage={
                stateQuery.isError
                  ? stateQuery.error instanceof Error
                    ? stateQuery.error.message
                    : '读取状态失败'
                  : null
              }
              directorDebugMode={directorDebugMode}
              onRetry={() => void stateQuery.refetch()}
              onRefresh={() => void stateQuery.refetch()}
              onOpenCardStateSettings={() => {
                router.push({
                  pathname: '/(drawer)/card-settings/[cardId]' as never,
                  params: { cardId, tab: 'state' } as never,
                });
              }}
            />
          ) : effectiveTab === 'git' ? (
            <GitHistoryTab cardId={cardId} />
          ) : (
            <VfsFileTreeTab
              cardId={cardId}
              directorDebugMode={directorDebugMode}
              onOpenFile={(entry) => setSelectedFile(entry)}
            />
          )}
        </View>
      )}

      {/* 物理返回或顶栏返回拦截未保存修改 */}
      <ConfirmDialog
        visible={leaveConfirmOpen}
        title="放弃未保存的文件修改？"
        description={
          selectedFile
            ? `文件「${selectedFile.name}」有未保存修改，离开后这些改动将会丢失。`
            : '当前文件存在未保存修改，确定离开吗？'
        }
        confirmLabel="放弃并离开"
        cancelLabel="继续编辑"
        destructive
        onCancel={() => setLeaveConfirmOpen(false)}
        onConfirm={() => {
          setLeaveConfirmOpen(false);
          setEditorDirty(false);
          setSelectedFile(null);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
  topBarOuter: {
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  topBarRow: {
    height: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  iconBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleCol: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 4,
  },
  rightActions: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  debugBanner: {
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderTopWidth: StyleSheet.hairlineWidth * 2,
  },
  tabsWrap: {
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
});
