import React, { useEffect, useMemo, useState } from 'react';
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ChevronRight,
  FileCode2,
  FilePlus2,
  FileText,
  Folder,
  Home,
  Lock,
  Shield,
} from 'lucide-react-native';
import { listCardFiles, queryKeys, writeCardFile } from '@/api/endpoints';
import type { CardFileEntry } from '@/api/types';
import { LoadingSpinner, toast } from '@/components/common';
import {
  BottomSheetModal,
  EmptyState,
  FormField,
  PillBadge,
  PrimaryButton,
  SurfaceCard,
} from '@/components/ui';
import { formatFileSize } from '@/lib/utils';
import { useTheme } from '@/theme';
import { isStateCurrentPath } from './MarkdownCodeEditor';

const MAIN_WS_NAME = 'MainAgentWorkSpace';
const BACK_WS_NAME = 'BackAgentWorkSpace';
const STATE_DIR_NAME = 'State';
const CARD_YAML_NAME = 'card.yaml';

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function isSafeMainPath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath);
  return (
    normalized === MAIN_WS_NAME || normalized.startsWith(`${MAIN_WS_NAME}/`)
  );
}

function isDirectorAreaPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  return (
    norm === BACK_WS_NAME ||
    norm.startsWith(`${BACK_WS_NAME}/`) ||
    norm === STATE_DIR_NAME ||
    norm.startsWith(`${STATE_DIR_NAME}/`)
  );
}

function sortEntries(entries: CardFileEntry[], isRoot: boolean): CardFileEntry[] {
  const rootOrder: Record<string, number> = {
    [MAIN_WS_NAME]: 0,
    [BACK_WS_NAME]: 1,
    [STATE_DIR_NAME]: 2,
    [CARD_YAML_NAME]: 3,
  };
  return [...entries].sort((a, b) => {
    if (isRoot) {
      const ra = rootOrder[a.name] ?? 99;
      const rb = rootOrder[b.name] ?? 99;
      if (ra !== rb) {
        return ra - rb;
      }
    }
    if (a.type !== b.type) {
      return a.type === 'dir' ? -1 : 1;
    }
    return a.name.localeCompare(b.name, 'zh-CN');
  });
}

function isCodeFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith('.yaml') ||
    lower.endsWith('.yml') ||
    lower.endsWith('.json') ||
    lower.endsWith('.py') ||
    lower.endsWith('.sh')
  );
}

export interface VfsFileTreeTabProps {
  cardId: string;
  directorDebugMode: boolean;
  onOpenFile: (entry: CardFileEntry) => void;
}

/**
 * 防剧透角色工作区文件浏览器（VfsFileTreeTab）：
 * - 面包屑路径导航 + 目录/文件清单；
 * - 双重防剧透防线：普通模式后端与前端双重隐藏 BackAgentWorkSpace/ 与 State/，仅展示 MainAgentWorkSpace/；
 * - 开启导演调试视角后完整展示所有目录，对 read_only 文件（含 State/current.json 与共享 Skills/）清晰展示锁标。
 */
export function VfsFileTreeTab({
  cardId,
  directorDebugMode,
  onOpenFile,
}: VfsFileTreeTabProps) {
  const { colors, radii, spacing } = useTheme();
  const queryClient = useQueryClient();

  // 普通模式直接默认进入 MainAgentWorkSpace 减少一次点击；调试模式默认在根目录
  const [currentPath, setCurrentPath] = useState<string>(() =>
    directorDebugMode ? '.' : MAIN_WS_NAME,
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [newFileContent, setNewFileContent] = useState('');

  const createFileMutation = useMutation({
    mutationFn: (params: { filePath: string; content: string }) =>
      writeCardFile(cardId, params.filePath, params.content),
    onSuccess: (res, vars) => {
      setCreateOpen(false);
      setNewFileName('');
      setNewFileContent('');
      void queryClient.invalidateQueries({ queryKey: ['cards', cardId, 'files'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cardGitLog(cardId, directorDebugMode) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(`已创建文件 ${res.path || vars.filePath}`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '创建文件失败');
    },
  });

  // 联动导演调试视角：
  // - 开启调试视角时自动切回根目录 `.`，使 BackAgentWorkSpace/ 与 State/ 立即可见；
  // - 关闭调试视角时强制回到安全台前工作区，并清理 debug 缓存防止剧透残留。
  useEffect(() => {
    if (directorDebugMode) {
      setCurrentPath('.');
      return;
    }
    if (currentPath !== '.' && !isSafeMainPath(currentPath)) {
      setCurrentPath(MAIN_WS_NAME);
    }
    queryClient.removeQueries({
      predicate: (query) => {
        const key = query.queryKey;
        if (!Array.isArray(key) || key[0] !== 'cards' || key[1] !== cardId) {
          return false;
        }
        const category = key[2];
        if (category === 'state') {
          return key[3] === 'debug';
        }
        if (key[4] === 'debug') {
          return true;
        }
        const targetPath = key[3];
        if (typeof targetPath !== 'string') {
          return false;
        }
        if (category === 'files') {
          return targetPath !== '.' && !isSafeMainPath(targetPath);
        }
        if (category === 'fileContent') {
          return !isSafeMainPath(targetPath);
        }
        return false;
      },
    });
  }, [cardId, directorDebugMode, queryClient]);

  // 切卡重置当前目录
  useEffect(() => {
    setCurrentPath(directorDebugMode ? '.' : MAIN_WS_NAME);
  }, [cardId]);

  const effectivePath =
    !directorDebugMode && currentPath !== '.' && !isSafeMainPath(currentPath)
      ? MAIN_WS_NAME
      : currentPath;

  const filesQuery = useQuery({
    queryKey: queryKeys.cardFiles(cardId, effectivePath, directorDebugMode),
    queryFn: async () =>
      sortEntries(
        await listCardFiles(cardId, effectivePath, directorDebugMode),
        effectivePath === '.',
      ),
    staleTime: 10_000,
  });

  // 双重防剧透前端过滤
  const visibleEntries = useMemo(() => {
    const raw = filesQuery.data ?? [];
    if (directorDebugMode) {
      if (effectivePath === '.') {
        return raw.filter(
          (entry) =>
            entry.path === MAIN_WS_NAME ||
            entry.path === BACK_WS_NAME ||
            entry.path === STATE_DIR_NAME ||
            entry.name === CARD_YAML_NAME,
        );
      }
      return raw;
    }
    return raw.filter((entry) => isSafeMainPath(entry.path));
  }, [directorDebugMode, effectivePath, filesQuery.data]);

  // 面包屑导航分段
  const breadcrumbs = useMemo(() => {
    const items: Array<{ label: string; path: string }> = [
      { label: directorDebugMode ? '工作区根目录' : '台前工作区', path: directorDebugMode ? '.' : MAIN_WS_NAME },
    ];

    if (effectivePath === '.' || (!directorDebugMode && effectivePath === MAIN_WS_NAME)) {
      return items;
    }

    const segs = normalizeRelPath(effectivePath).split('/').filter(Boolean);
    let acc = '';
    for (let i = 0; i < segs.length; i += 1) {
      acc = acc ? `${acc}/${segs[i]}` : segs[i];
      if (!directorDebugMode && acc === MAIN_WS_NAME) {
        continue;
      }
      items.push({ label: segs[i], path: acc });
    }
    return items;
  }, [directorDebugMode, effectivePath]);

  const handlePressEntry = (entry: CardFileEntry) => {
    if (!directorDebugMode && !isSafeMainPath(entry.path)) {
      return;
    }
    if (entry.type === 'dir') {
      setCurrentPath(entry.path);
      return;
    }
    onOpenFile(entry);
  };

  return (
    <View testID="workspace-files-tab" style={styles.root}>
      {/* 面包屑路径栏 */}
      <View
        style={[
          styles.breadcrumbBar,
          {
            backgroundColor: colors.card,
            borderBottomColor: colors.borderSubtle,
            paddingHorizontal: spacing.md,
          },
        ]}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.breadcrumbScroll}
        >
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <View key={crumb.path} style={styles.crumbItem}>
                {idx > 0 ? (
                  <ChevronRight size={13} color={colors.foregroundExtraMuted} />
                ) : null}
                <Pressable
                  disabled={isLast}
                  onPress={() => setCurrentPath(crumb.path)}
                  style={({ pressed }) => [
                    styles.crumbBtn,
                    {
                      borderRadius: radii.sm,
                      backgroundColor:
                        pressed && !isLast ? colors.surfaceActive : 'transparent',
                    },
                  ]}
                >
                  {idx === 0 ? (
                    <Home
                      size={13}
                      color={isLast ? colors.accent : colors.foregroundMuted}
                    />
                  ) : null}
                  <Text
                    style={{
                      fontSize: 12.5,
                      fontWeight: isLast ? '600' : '500',
                      color: isLast
                        ? colors.foreground
                        : colors.foregroundMuted,
                    }}
                  >
                    {crumb.label}
                  </Text>
                </Pressable>
              </View>
            );
          })}
        </ScrollView>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="新建文件"
          onPress={() => setCreateOpen(true)}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
            paddingHorizontal: 9,
            paddingVertical: 6,
            borderRadius: radii.md,
            backgroundColor: colors.accentSoft,
            marginLeft: 6,
          }}
        >
          <FilePlus2 size={13} color={colors.accent} />
          <Text style={{ fontSize: 12, fontWeight: '600', color: colors.accent }}>
            新建
          </Text>
        </Pressable>
      </View>

      <BottomSheetModal
        visible={createOpen}
        onClose={() => {
          if (!createFileMutation.isPending) {
            setCreateOpen(false);
          }
        }}
        title="新建工作区文件"
        subtitle={`目标目录：${effectivePath === '.' ? 'MainAgentWorkSpace/Worldbook' : effectivePath}`}
      >
        <View style={{ gap: 12 }}>
          <FormField
            label="文件名（建议 .md）"
            placeholder="例如：silver_tower.md"
            value={newFileName}
            onChangeText={setNewFileName}
          />
          <FormField
            label="初始内容"
            multiline
            numberOfLines={5}
            placeholder="# 标题"
            value={newFileContent}
            onChangeText={setNewFileContent}
          />
          <PrimaryButton
            label="创建文件"
            variant="accent"
            fullWidth
            disabled={!newFileName.trim()}
            loading={createFileMutation.isPending}
            onPress={() => {
              const targetDir =
                effectivePath === '.'
                  ? 'MainAgentWorkSpace/Worldbook'
                  : effectivePath;
              const cleaned = newFileName.trim().replace(/^\/+/, '');
              createFileMutation.mutate({
                filePath: `${targetDir}/${cleaned}`,
                content:
                  newFileContent || `# ${cleaned.replace(/\.md$/i, '')}\n`,
              });
            }}
          />
        </View>
      </BottomSheetModal>

      {/* 防剧透说明条（普通模式） */}
      {!directorDebugMode ? (
        <View
          style={[
            styles.safeBanner,
            {
              backgroundColor: colors.sidebar,
              borderBottomColor: colors.borderSubtle,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          <Shield size={12.5} color={colors.foregroundMuted} />
          <Text
            numberOfLines={1}
            style={{ fontSize: 11.5, color: colors.foregroundMuted, flex: 1 }}
          >
            防剧透保护中 · 仅展示台前角色工作区，幕后导演与状态目录已隐藏
          </Text>
        </View>
      ) : null}

      {/* 文件列表 */}
      {filesQuery.isLoading && visibleEntries.length === 0 ? (
        <LoadingSpinner fullScreen label="正在读取工作区目录..." />
      ) : filesQuery.isError ? (
        <View style={[styles.centerWrap, { padding: spacing.xl }]}>
          <SurfaceCard variant="danger" style={{ width: '100%' }}>
            <View style={styles.inlineRow}>
              <AlertCircle size={16} color={colors.danger} />
              <Text
                style={{ fontSize: 14, fontWeight: '600', color: colors.danger }}
              >
                目录加载失败
              </Text>
            </View>
            <Text
              style={{
                marginTop: 6,
                fontSize: 13,
                color: colors.foreground,
              }}
            >
              {filesQuery.error instanceof Error
                ? filesQuery.error.message
                : '请检查网络连接'}
            </Text>
            <View style={{ marginTop: spacing.md }}>
              <PrimaryButton
                label="重试"
                variant="secondary"
                size="sm"
                onPress={() => void filesQuery.refetch()}
              />
            </View>
          </SurfaceCard>
        </View>
      ) : (
        <ScrollView
          refreshControl={
            <RefreshControl
              refreshing={filesQuery.isRefetching}
              onRefresh={() => void filesQuery.refetch()}
              tintColor={colors.accent}
            />
          }
          contentContainerStyle={{
            padding: spacing.md,
            paddingBottom: spacing.xxxl,
            gap: 8,
          }}
          showsVerticalScrollIndicator={false}
        >
          {visibleEntries.length === 0 ? (
            <EmptyState
              icon={<Folder size={22} color={colors.foregroundMuted} />}
              title="当前目录为空"
              description="暂无可展示的文件或子目录"
            />
          ) : (
            visibleEntries.map((entry) => {
              const isDir = entry.type === 'dir';
              const isDirectorArea = isDirectorAreaPath(entry.path);
              const isEntryReadOnly = Boolean(
                entry.read_only || (!isDir && isStateCurrentPath(entry.path)),
              );
              const FileIcon = isCodeFile(entry.name) ? FileCode2 : FileText;

              return (
                <Pressable
                  key={entry.path}
                  testID={`workspace-file-item-${entry.path}`}
                  accessibilityRole="button"
                  accessibilityLabel={`${isDir ? '目录' : '文件'} ${entry.name}`}
                  onPress={() => handlePressEntry(entry)}
                  style={({ pressed }) => [
                    styles.entryRow,
                    {
                      backgroundColor: pressed
                        ? colors.surfaceActive
                        : colors.card,
                      borderColor: isDirectorArea
                        ? colors.directorWarn
                        : colors.border,
                      borderRadius: radii.card,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.entryIconBox,
                      {
                        backgroundColor: isDirectorArea
                          ? colors.warnSoft
                          : colors.sidebar,
                        borderRadius: radii.md,
                      },
                    ]}
                  >
                    {isDir ? (
                      <Folder
                        size={17}
                        color={
                          isDirectorArea ? colors.directorWarn : colors.accent
                        }
                      />
                    ) : (
                      <FileIcon
                        size={17}
                        color={
                          isDirectorArea
                            ? colors.directorWarn
                            : colors.foregroundMuted
                        }
                      />
                    )}
                  </View>

                  <View style={styles.entryInfo}>
                    <View style={styles.entryTitleRow}>
                      <Text
                        numberOfLines={1}
                        style={{
                          flexShrink: 1,
                          fontSize: 14.5,
                          fontWeight: isDir ? '600' : '500',
                          color: colors.foreground,
                        }}
                      >
                        {entry.name}
                      </Text>

                      {entry.path === BACK_WS_NAME ? (
                        <PillBadge label="导演区" tone="warn" />
                      ) : null}
                      {entry.path === STATE_DIR_NAME ? (
                        <PillBadge label="状态区" tone="warn" />
                      ) : null}
                      {isEntryReadOnly ? (
                        <PillBadge
                          label="只读"
                          tone="neutral"
                          icon={<Lock size={10} color={colors.foregroundMuted} />}
                        />
                      ) : null}
                    </View>

                    {!isDir ? (
                      <Text
                        style={{
                          marginTop: 2,
                          fontSize: 11.5,
                          color: colors.foregroundExtraMuted,
                          fontFamily: 'monospace',
                        }}
                      >
                        {formatFileSize(entry.size)}
                      </Text>
                    ) : null}
                  </View>

                  <ChevronRight size={16} color={colors.foregroundExtraMuted} />
                </Pressable>
              );
            })
          )}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  breadcrumbBar: {
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
    minHeight: 42,
    justifyContent: 'center',
  },
  breadcrumbScroll: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
    gap: 2,
  },
  crumbItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  crumbBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  safeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth * 2,
  },
  centerWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  entryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderWidth: StyleSheet.hairlineWidth * 2,
    minHeight: 54,
  },
  entryIconBox: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  entryInfo: {
    flex: 1,
    minWidth: 0,
  },
  entryTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
});
