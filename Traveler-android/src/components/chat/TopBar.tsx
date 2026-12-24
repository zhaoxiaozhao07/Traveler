import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';
import * as FileSystem from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import {
  AlertTriangle,
  Archive,
  BookOpen,
  Cpu,
  Download,
  Eye,
  FolderOpen,
  History,
  Menu,
  MoreVertical,
  Search,
  Settings,
} from 'lucide-react-native';
import {
  downloadCardBackupToFile,
  downloadCardTurnsToFile,
  getModelSlots,
  listModels,
  queryKeys,
} from '@/api/endpoints';
import { GLOBAL_SCOPE_ID, type CardRecord } from '@/api/types';
import { AuthImage, toast } from '@/components/common';
import { BottomSheetModal } from '@/components/ui';
import { saveDownloadedFileToUserStorage } from '@/lib/fileSave';
import { useUIStore } from '@/stores';
import { useTheme } from '@/theme';
import { getShortModelLabel } from './ModelQuickPickerSheet';
import { PlayerBriefSheet } from './PlayerBriefCard';
import { TurnSearchSheet } from './TurnSearchSheet';

export interface TopBarProps {
  activeCard: CardRecord | null;
  isBusy?: boolean;
  onOpenDrawer: () => void;
  onOpenWorkspace: () => void;
  onOpenModelPicker: () => void;
  onOpenCardSettings: () => void;
  onRequestRewindToZero: () => void;
}

/**
 * 主对话顶部沉浸状态栏：
 * - 左侧抽屉菜单钮 + 当前角色名与生效 main 模型小徽标（可点击快切模型）；
 * - 右侧导演调试视角开关 + 更多菜单（含回退第 0 轮重新开局） + 工作区入口按钮；
 * - 开启导演调试视角时在顶栏下沿展开 22dp 琥珀色警示提示条。
 */
export function TopBar({
  activeCard,
  isBusy = false,
  onOpenDrawer,
  onOpenWorkspace,
  onOpenModelPicker,
  onOpenCardSettings,
  onRequestRewindToZero,
}: TopBarProps) {
  const insets = useSafeAreaInsets();
  const { colors, radii, spacing } = useTheme();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const toggleDirectorDebugMode = useUIStore((s) => s.toggleDirectorDebugMode);

  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [briefSheetOpen, setBriefSheetOpen] = useState(false);
  const [searchSheetOpen, setSearchSheetOpen] = useState(false);
  const [exportingKind, setExportingKind] = useState<
    null | 'markdown' | 'json' | 'zip'
  >(null);
  const activeBrief = activeCard?.player_brief?.trim() || '';

  const handleExportTurns = async (format: 'markdown' | 'json') => {
    if (!activeCard || exportingKind) {
      return;
    }
    setExportingKind(format);
    try {
      const safeName = (activeCard.name || activeCard.id).replace(
        /[\\/:*?"<>|]/g,
        '_',
      );
      const ext = format === 'markdown' ? 'md' : 'json';
      const fileName = `${safeName}-turns.${ext}`;
      const baseDir =
        FileSystem.cacheDirectory ?? FileSystem.documentDirectory ?? '';
      const localUri = `${baseDir}${fileName}`;
      await downloadCardTurnsToFile(activeCard.id, localUri, {
        format,
        includeThinking: false,
      });
      const msg = await saveDownloadedFileToUserStorage({
        localUri,
        fileName,
        mimeType:
          format === 'markdown' ? 'text/markdown' : 'application/json',
      });
      toast.success(msg);
      setMoreMenuOpen(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出对话失败');
    } finally {
      setExportingKind(null);
    }
  };

  const handleExportCardZip = async () => {
    if (!activeCard || exportingKind) {
      return;
    }
    setExportingKind('zip');
    try {
      const safeName = (activeCard.name || activeCard.id).replace(
        /[\\/:*?"<>|]/g,
        '_',
      );
      const fileName = `${safeName}-card-backup.zip`;
      const baseDir =
        FileSystem.cacheDirectory ?? FileSystem.documentDirectory ?? '';
      const localUri = `${baseDir}${fileName}`;
      await downloadCardBackupToFile(activeCard.id, localUri);
      const msg = await saveDownloadedFileToUserStorage({
        localUri,
        fileName,
        mimeType: 'application/zip',
      });
      toast.success(msg);
      setMoreMenuOpen(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出单卡整包失败');
    } finally {
      setExportingKind(null);
    }
  };

  const { data: models = [] } = useQuery({
    queryKey: queryKeys.models(),
    queryFn: () => listModels(),
    enabled: Boolean(activeCard),
    staleTime: 30_000,
  });

  const { data: globalSlots = [] } = useQuery({
    queryKey: queryKeys.modelSlots(GLOBAL_SCOPE_ID),
    queryFn: () => getModelSlots(GLOBAL_SCOPE_ID),
    enabled: Boolean(activeCard),
    staleTime: 30_000,
  });

  const { data: cardSlots = [] } = useQuery({
    queryKey: queryKeys.modelSlots(activeCard?.id ?? '__none__'),
    queryFn: () => getModelSlots(activeCard!.id),
    enabled: Boolean(activeCard),
    staleTime: 15_000,
  });

  const effectiveMainModel = useMemo(() => {
    const cardMain = cardSlots.find((s) => s.slot_name === 'main');
    if (cardMain?.model_id) {
      return {
        label: getShortModelLabel(cardMain.model_id, models),
        isOverride: true,
      };
    }
    const globalMain = globalSlots.find((s) => s.slot_name === 'main');
    if (globalMain?.model_id) {
      return {
        label: getShortModelLabel(globalMain.model_id, models),
        isOverride: false,
      };
    }
    return null;
  }, [cardSlots, globalSlots, models]);

  const handleToggleDebug = () => {
    void Haptics.selectionAsync().catch(() => {});
    toggleDirectorDebugMode();
  };

  return (
    <View
      style={[
        styles.wrapper,
        {
          paddingTop: insets.top,
          backgroundColor: colors.background,
          borderBottomColor: colors.border,
        },
      ]}
    >
      <View style={[styles.barRow, { paddingHorizontal: spacing.sm }]}>
        {/* 左侧：抽屉菜单按钮 */}
        <Pressable
          testID="drawer-menu-btn"
          accessibilityRole="button"
          accessibilityLabel="打开左侧导航抽屉"
          hitSlop={{ top: 2, bottom: 2, left: 2, right: 2 }}
          onPress={onOpenDrawer}
          style={({ pressed }) => [
            styles.iconBtn,
            {
              borderRadius: radii.md,
              backgroundColor: pressed ? colors.surfaceActive : 'transparent',
            },
          ]}
        >
          <Menu size={21} color={colors.foreground} />
        </Pressable>

        {/* 中间：角色圆形头像 + 角色名 + 生效 main 模型小徽标 */}
        <View style={styles.identityRow}>
          {activeCard ? (
            <AuthImage
              mediaId={activeCard.avatar_media_id}
              fallbackText={activeCard.name}
              borderRadius={18}
              style={[
                styles.headerAvatar,
                { borderColor: colors.border },
              ]}
            />
          ) : null}

          <View style={styles.titleColumn}>
            <Text
              numberOfLines={1}
              style={{
                fontSize: 16,
                lineHeight: 20,
                fontWeight: '700',
                color: colors.foreground,
                letterSpacing: 0.1,
              }}
            >
              {activeCard ? activeCard.name : 'Traveler'}
            </Text>

            {activeCard ? (
              <Pressable
                testID="topbar-model-badge"
                accessibilityRole="button"
                accessibilityLabel="快捷切换主对话模型"
                onPress={onOpenModelPicker}
                hitSlop={{ top: 4, bottom: 6, left: 4, right: 8 }}
                style={({ pressed }) => [
                  styles.modelBadge,
                  {
                    backgroundColor: effectiveMainModel?.isOverride
                      ? colors.accentSoft
                      : colors.sidebar,
                    borderColor: effectiveMainModel?.isOverride
                      ? colors.accent
                      : colors.borderSubtle,
                    borderRadius: radii.pill,
                    opacity: pressed ? 0.78 : 1,
                  },
                ]}
              >
                <Cpu size={10} color={colors.accent} />
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 10.5,
                    fontWeight: '600',
                    color: effectiveMainModel?.isOverride
                      ? colors.accent
                      : colors.foregroundMuted,
                    maxWidth: 136,
                  }}
                >
                  {effectiveMainModel ? effectiveMainModel.label : '未配置主模型'}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        {/* 右侧操作区 */}
        {activeCard ? (
          <View style={styles.rightActions}>
            {/* 前情背景快捷按钮（仅当存在 player_brief 时展示） */}
            {activeBrief ? (
              <Pressable
                testID="chat-player-brief-btn"
                accessibilityRole="button"
                accessibilityLabel="查看前情背景"
                hitSlop={{ top: 2, bottom: 2, left: 2, right: 2 }}
                onPress={() => setBriefSheetOpen(true)}
                style={({ pressed }) => [
                  styles.iconBtn,
                  {
                    borderRadius: radii.md,
                    backgroundColor: pressed ? colors.surfaceActive : 'transparent',
                  },
                ]}
              >
                <BookOpen size={19} color={colors.accent} />
              </Pressable>
            ) : null}

            {/* 导演调试视角开关 */}
            <Pressable
              testID="chat-debug-toggle-btn"
              accessibilityRole="switch"
              accessibilityState={{ checked: directorDebugMode }}
              accessibilityLabel={
                directorDebugMode ? '关闭导演调试视角' : '开启导演调试视角'
              }
              hitSlop={{ top: 2, bottom: 2, left: 2, right: 2 }}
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

            {/* 工作区按钮 */}
            <Pressable
              testID="chat-workspace-btn"
              accessibilityRole="button"
              accessibilityLabel="打开角色工作区"
              hitSlop={{ top: 2, bottom: 2, left: 2, right: 2 }}
              onPress={onOpenWorkspace}
              style={({ pressed }) => [
                styles.iconBtn,
                {
                  borderRadius: radii.md,
                  backgroundColor: pressed ? colors.surfaceActive : 'transparent',
                },
              ]}
            >
              <FolderOpen size={19} color={colors.foreground} />
            </Pressable>

            {/* 更多操作菜单按钮 */}
            <Pressable
              testID="chat-more-btn"
              accessibilityRole="button"
              accessibilityLabel="更多对话操作"
              hitSlop={{ top: 2, bottom: 2, left: 2, right: 2 }}
              onPress={() => setMoreMenuOpen(true)}
              style={({ pressed }) => [
                styles.iconBtn,
                {
                  borderRadius: radii.md,
                  backgroundColor: pressed ? colors.surfaceActive : 'transparent',
                },
              ]}
            >
              <MoreVertical size={19} color={colors.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}
      </View>

      {/* 导演调试视角开启时展开的 22dp 极细琥珀色状态提示条 */}
      {directorDebugMode && activeCard ? (
        <View
          testID="chat-debug-banner"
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

      {/* 顶栏随时唤起的前情背景抽屉 */}
      {activeCard && activeBrief ? (
        <PlayerBriefSheet
          visible={briefSheetOpen}
          onClose={() => setBriefSheetOpen(false)}
          cardName={activeCard.name}
          brief={activeBrief}
        />
      ) : null}

      {/* 历史对话搜索抽屉 */}
      {activeCard ? (
        <TurnSearchSheet
          visible={searchSheetOpen}
          onClose={() => setSearchSheetOpen(false)}
          cardId={activeCard.id}
          cardName={activeCard.name}
        />
      ) : null}

      {/* 更多菜单底部抽屉 */}
      <BottomSheetModal
        testID="chat-more-sheet"
        visible={moreMenuOpen}
        onClose={() => setMoreMenuOpen(false)}
        title={activeCard ? activeCard.name : '对话选项'}
        subtitle="角色对话与快捷管理操作"
      >
        <View style={{ gap: 10 }}>
          <Pressable
            testID="chat-more-search-turns"
            onPress={() => {
              setMoreMenuOpen(false);
              setSearchSheetOpen(true);
            }}
            style={({ pressed }) => [
              styles.menuItem,
              {
                backgroundColor: pressed ? colors.surfaceActive : colors.card,
                borderColor: colors.border,
                borderRadius: radii.card,
              },
            ]}
          >
            <Search size={17} color={colors.accent} />
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 14.5,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                搜索历史对话
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: colors.foregroundMuted,
                  marginTop: 2,
                }}
              >
                按关键词检索本卡全部历史对话轮次
              </Text>
            </View>
          </Pressable>

          <Pressable
            testID="chat-more-card-settings"
            onPress={() => {
              setMoreMenuOpen(false);
              onOpenCardSettings();
            }}
            style={({ pressed }) => [
              styles.menuItem,
              {
                backgroundColor: pressed ? colors.surfaceActive : colors.card,
                borderColor: colors.border,
                borderRadius: radii.card,
              },
            ]}
          >
            <Settings size={17} color={colors.foreground} />
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 14.5,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                单卡设置
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: colors.foregroundMuted,
                  marginTop: 2,
                }}
              >
                修改名称头像、模型覆写、导演触发频率、主动心跳与做梦压缩策略
              </Text>
            </View>
          </Pressable>

          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Pressable
              testID="chat-more-export-md"
              disabled={Boolean(exportingKind)}
              onPress={() => void handleExportTurns('markdown')}
              style={({ pressed }) => [
                styles.menuItem,
                {
                  flex: 1,
                  backgroundColor: pressed ? colors.surfaceActive : colors.card,
                  borderColor: colors.border,
                  borderRadius: radii.card,
                  opacity: exportingKind ? 0.55 : 1,
                },
              ]}
            >
              <Download size={16} color={colors.foreground} />
              <View style={{ flex: 1 }}>
                <Text
                  style={{
                    fontSize: 13.5,
                    fontWeight: '600',
                    color: colors.foreground,
                  }}
                >
                  {exportingKind === 'markdown' ? '导出中...' : '导出 MD'}
                </Text>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                  Markdown 对话记录
                </Text>
              </View>
            </Pressable>

            <Pressable
              testID="chat-more-export-json"
              disabled={Boolean(exportingKind)}
              onPress={() => void handleExportTurns('json')}
              style={({ pressed }) => [
                styles.menuItem,
                {
                  flex: 1,
                  backgroundColor: pressed ? colors.surfaceActive : colors.card,
                  borderColor: colors.border,
                  borderRadius: radii.card,
                  opacity: exportingKind ? 0.55 : 1,
                },
              ]}
            >
              <Download size={16} color={colors.foreground} />
              <View style={{ flex: 1 }}>
                <Text
                  style={{
                    fontSize: 13.5,
                    fontWeight: '600',
                    color: colors.foreground,
                  }}
                >
                  {exportingKind === 'json' ? '导出中...' : '导出 JSON'}
                </Text>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                  结构化对话数据
                </Text>
              </View>
            </Pressable>
          </View>

          <Pressable
            testID="chat-more-export-card-zip"
            disabled={Boolean(exportingKind)}
            onPress={() => void handleExportCardZip()}
            style={({ pressed }) => [
              styles.menuItem,
              {
                backgroundColor: pressed ? colors.surfaceActive : colors.card,
                borderColor: colors.border,
                borderRadius: radii.card,
                opacity: exportingKind ? 0.55 : 1,
              },
            ]}
          >
            <Archive size={17} color={colors.accent} />
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 14.5,
                  fontWeight: '600',
                  color: colors.foreground,
                }}
              >
                {exportingKind === 'zip'
                  ? '正在打包单卡备份...'
                  : '导出角色卡整包（.zip）'}
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: colors.foregroundMuted,
                  marginTop: 2,
                }}
              >
                打包工作区设定、记忆、Git 历史、全部对话与配图资产
              </Text>
            </View>
          </Pressable>

          <Pressable
            testID="chat-more-rewind-zero"
            disabled={isBusy}
            onPress={() => {
              setMoreMenuOpen(false);
              onRequestRewindToZero();
            }}
            style={({ pressed }) => [
              styles.menuItem,
              {
                backgroundColor: pressed
                  ? colors.surfaceActive
                  : colors.dangerSoft,
                borderColor: colors.danger,
                borderRadius: radii.card,
                opacity: isBusy ? 0.5 : 1,
              },
            ]}
          >
            <History size={17} color={colors.danger} />
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 14.5,
                  fontWeight: '600',
                  color: colors.danger,
                }}
              >
                回退至第 0 轮重新开局
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: colors.foregroundMuted,
                  marginTop: 2,
                }}
              >
                清空全部历史对话并将工作区回档至初始状态（自动保留默认开场白）
              </Text>
            </View>
          </Pressable>
        </View>
      </BottomSheetModal>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  barRow: {
    height: 58,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  iconBtn: {
    width: 42,
    height: 42,
    alignItems: 'center',
    justifyContent: 'center',
  },
  identityRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
  },
  headerAvatar: {
    width: 34,
    height: 34,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
  titleColumn: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'center',
  },
  modelBadge: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 1.5,
    marginTop: 2.5,
    borderWidth: StyleSheet.hairlineWidth * 2,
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
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 13,
    borderWidth: StyleSheet.hairlineWidth * 2,
  },
});
