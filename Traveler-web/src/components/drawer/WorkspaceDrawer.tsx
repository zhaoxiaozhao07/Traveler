import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Code2,
  Eye,
  FileCode2,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  GitCommitHorizontal,
  Info,
  Loader2,
  Lock,
  RefreshCw,
  Save,
  Search,
  Settings2,
  Shield,
  Trash2,
  X,
} from 'lucide-react';
import {
  deleteCardFile,
  getCardState,
  listCardFiles,
  queryKeys,
  readCardFile,
  writeCardFile,
} from '@/api/endpoints';
import type { CardFileEntry, CardRecord } from '@/api/types';
import { MarkdownBlock } from '@/components/chat/MarkdownBlock';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { GitHistoryPanel } from '@/components/drawer/GitHistoryPanel';
import { StateReadOnlyPanel } from '@/components/drawer/StateReadOnlyPanel';
import { cn, formatFileSize } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

export interface WorkspaceDrawerProps {
  card: CardRecord;
}

const MAIN_WS_NAME = 'MainAgentWorkSpace';
const BACK_WS_NAME = 'BackAgentWorkSpace';
const STATE_DIR_NAME = 'State';
const STATE_CURRENT_PATH = 'State/current.json';
const CARD_YAML_NAME = 'card.yaml';

const PROTECTED_WORKSPACE_PATHS = new Set([
  'card.yaml',
  'state/current.json',
  'state/schema.json',
  'mainagentworkspace/identity.md',
  'mainagentworkspace/soul.md',
  'mainagentworkspace/agents.md',
]);

function isProtectedWorkspaceFile(filePath: string): boolean {
  return PROTECTED_WORKSPACE_PATHS.has(normalizeRelPath(filePath).toLowerCase());
}

/**
 * 规范化相对路径（统一正斜杠并去除前导斜杠）。
 */
function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 判断路径是否严格位于安全台前工作区（MainAgentWorkSpace）内。
 */
function isSafeMainPath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath);
  return (
    normalized === MAIN_WS_NAME || normalized.startsWith(`${MAIN_WS_NAME}/`)
  );
}

/**
 * 判断路径是否属于幕后导演工作区（BackAgentWorkSpace）。
 */
function isBackWorkspacePath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath);
  return (
    normalized === BACK_WS_NAME || normalized.startsWith(`${BACK_WS_NAME}/`)
  );
}

/**
 * 判断路径是否属于结构化状态目录（State）。
 */
function isStateDirPath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath);
  return (
    normalized === STATE_DIR_NAME || normalized.startsWith(`${STATE_DIR_NAME}/`)
  );
}

/**
 * 判断文件是否为严格只读的运行态快照文件 State/current.json。
 */
function isStateCurrentPath(filePath: string): boolean {
  return normalizeRelPath(filePath).toLowerCase() === STATE_CURRENT_PATH.toLowerCase();
}

/**
 * 判断文件是否为角色卡基础元数据文件 card.yaml。
 */
function isCardYamlPath(filePath: string): boolean {
  return normalizeRelPath(filePath).toLowerCase() === CARD_YAML_NAME;
}

/**
 * 判断文件名是否为 Markdown 文档。
 */
function isMarkdownFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith('.md') ||
    lower.endsWith('.markdown') ||
    lower.endsWith('.mdx')
  );
}

/**
 * 返回文件扩展名大写标签用于只读代码预览展示。
 */
function getFileFormatBadge(filePath: string): string {
  const dotIdx = filePath.lastIndexOf('.');
  if (dotIdx < 0 || dotIdx === filePath.length - 1) {
    return 'TEXT';
  }
  return filePath.slice(dotIdx + 1).toUpperCase();
}

/**
 * 排序目录项：目录在前、文件在后；根目录固定 Main -> Back -> State -> card.yaml 顺序。
 */
function sortEntries(
  entries: CardFileEntry[],
  isRoot: boolean,
): CardFileEntry[] {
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

function getFileIcon(entry: CardFileEntry) {
  const lower = entry.name.toLowerCase();
  if (
    lower.endsWith('.yaml') ||
    lower.endsWith('.yml') ||
    lower.endsWith('.json') ||
    lower.endsWith('.py') ||
    lower.endsWith('.sh')
  ) {
    return FileCode2;
  }
  return FileText;
}

/**
 * 右侧工作区文件抽屉：
 * - 全面接入 TanStack Query（对齐 queryKeys.cardFiles 与 queryKeys.cardFileContent），
 *   自动响应 WS、Sync、Rewind 与 Dream 的实时缓存失效与刷新；
 * - 严格执行防剧透隔离：非导演调试视角下根目录仅展示 MainAgentWorkSpace/，
 *   关闭导演视角时立即清除任何非安全路径的选中态、编辑器草稿与目录/内容 Query 缓存；
 * - 实时同步编辑脏状态到 useUIStore.workspaceDirty，与 TopBar/Sidebar 联动防护未保存退出；
 * - Markdown 预览模式复用 MarkdownBlock 获得 Shiki 双主题代码高亮与一键复制能力；
 * - 查看或编辑 card.yaml 时展示静态元数据提示并支持一键跳转单卡设置抽屉。
 */
export function WorkspaceDrawer({ card }: WorkspaceDrawerProps) {
  const queryClient = useQueryClient();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const workspaceDrawerTab = useUIStore((s) => s.workspaceDrawerTab);
  const setWorkspaceDrawerTab = useUIStore((s) => s.setWorkspaceDrawerTab);
  const setWorkspaceDrawerOpen = useUIStore((s) => s.setWorkspaceDrawerOpen);
  const openCardSettings = useUIStore((s) => s.openCardSettings);

  // 已展开的目录集合（默认展开 MainAgentWorkSpace）
  const [expandedDirs, setExpandedDirs] = useState<string[]>([MAIN_WS_NAME]);
  // 当前打开的文件条目
  const [selectedEntry, setSelectedEntry] = useState<CardFileEntry | null>(
    null,
  );
  // 文件阅读/编辑模式
  const [viewMode, setViewMode] = useState<'preview' | 'edit'>('preview');
  // 当前打开文件的本地草稿内容（仅在编辑态变更，未编辑时与服务端内容对齐）
  const [draftContent, setDraftContent] = useState<string>('');
  // 记录草稿对应的服务端基准内容，用于准确判定 isDirty 与防止后台 refetch 覆盖未保存修改
  const [baselineContent, setBaselineContent] = useState<string>('');
  // 记录当前草稿绑定的文件标识（cardId + path），确保切换文件/卡片时零串台
  const [syncedFileKey, setSyncedFileKey] = useState<string | null>(null);
  // 未保存离开确认弹窗回调
  const [pendingLeaveAction, setPendingLeaveAction] = useState<
    (() => void) | null
  >(null);
  // 手动全量刷新态
  const [refreshing, setRefreshing] = useState(false);
  // 目录树文件名快速过滤词
  const [fileSearch, setFileSearch] = useState('');
  // 新建文件弹窗状态
  const [createFileOpen, setCreateFileOpen] = useState(false);
  const [newFileDir, setNewFileDir] = useState('MainAgentWorkSpace/Worldbook');
  const [newFileName, setNewFileName] = useState('');
  const [newFileContent, setNewFileContent] = useState('');
  // 删除当前文件二次确认状态
  const [deleteFileConfirmOpen, setDeleteFileConfirmOpen] = useState(false);

  // 打开文件请求序号，防止快速连点或防剧透关闭时产生异步竞态
  const openSeqRef = useRef(0);

  // 当前文件是否可进入编辑态（后端只读文件与 State/current.json 始终保持只读）
  const isSelectedStateCurrent = Boolean(
    selectedEntry && isStateCurrentPath(selectedEntry.path),
  );
  const isSelectedReadOnly = Boolean(
    selectedEntry?.read_only || isSelectedStateCurrent,
  );
  const currentFileKey = selectedEntry
    ? `${card.id}::${selectedEntry.path}`
    : null;

  // 0. 角色卡结构化状态 Query（用于决定是否展示「状态」只读页签及联动导演视角）
  const stateQuery = useQuery({
    queryKey: queryKeys.cardState(card.id, directorDebugMode),
    queryFn: () => getCardState(card.id, directorDebugMode),
    staleTime: 10_000,
  });

  const hasStateSchema = Boolean(stateQuery.data?.has_schema);
  const activeTab =
    workspaceDrawerTab === 'state' && !hasStateSchema
      ? 'files'
      : workspaceDrawerTab;

  // 若切换卡片后该卡无有效 State/schema.json，则自动回退到文件页签
  useEffect(() => {
    if (stateQuery.isSuccess && !stateQuery.data.has_schema && workspaceDrawerTab === 'state') {
      setWorkspaceDrawerTab('files');
    }
  }, [
    setWorkspaceDrawerTab,
    stateQuery.data?.has_schema,
    stateQuery.isSuccess,
    workspaceDrawerTab,
  ]);

  // 1. 根目录列表 Query（携带 debug 维度确保切换导演视角即时重拉 State 目录）
  const rootFilesQuery = useQuery({
    queryKey: queryKeys.cardFiles(card.id, '.', directorDebugMode),
    queryFn: async () =>
      sortEntries(await listCardFiles(card.id, '.', directorDebugMode), true),
    staleTime: 10_000,
  });

  // 根据导演调试视角过滤根目录条目
  const visibleRootEntries = useMemo(() => {
    const raw = rootFilesQuery.data ?? [];
    if (directorDebugMode) {
      return raw.filter(
        (entry) =>
          entry.path === MAIN_WS_NAME ||
          entry.path === BACK_WS_NAME ||
          entry.path === STATE_DIR_NAME ||
          entry.name === CARD_YAML_NAME,
      );
    }
    return raw.filter((entry) => entry.path === MAIN_WS_NAME);
  }, [rootFilesQuery.data, directorDebugMode]);

  // 过滤后当前允许查询的展开目录列表（严格过滤非安全路径）
  const activeExpandedDirs = useMemo(() => {
    const rootHasMain = (rootFilesQuery.data ?? []).some(
      (entry) => entry.type === 'dir' && entry.path === MAIN_WS_NAME,
    );
    return expandedDirs.filter((dir) => {
      if (!directorDebugMode && !isSafeMainPath(dir)) {
        return false;
      }
      // 根目录已返回且不存在 MainAgentWorkSpace 时跳过无意义请求
      if (dir === MAIN_WS_NAME && rootFilesQuery.isSuccess && !rootHasMain) {
        return false;
      }
      return true;
    });
  }, [
    directorDebugMode,
    expandedDirs,
    rootFilesQuery.data,
    rootFilesQuery.isSuccess,
  ]);

  // 2. 已展开子目录并发 Query（携带 debug 维度确保 State 目录权限准确）
  const expandedDirQueries = useQueries({
    queries: activeExpandedDirs.map((dirPath) => ({
      queryKey: queryKeys.cardFiles(card.id, dirPath, directorDebugMode),
      queryFn: async () =>
        sortEntries(
          await listCardFiles(card.id, dirPath, directorDebugMode),
          false,
        ),
      staleTime: 10_000,
    })),
  });

  // 聚合目录缓存、加载态与错误态，便于递归目录树渲染
  const dirStateMap = useMemo(() => {
    const map: Record<
      string,
      {
        entries: CardFileEntry[];
        isLoading: boolean;
        error: string | null;
      }
    > = {};
    activeExpandedDirs.forEach((dirPath, idx) => {
      const q = expandedDirQueries[idx];
      map[dirPath] = {
        entries: q?.data ?? [],
        isLoading: Boolean(q?.isLoading),
        error:
          q?.error instanceof Error
            ? q.error.message
            : q?.error
              ? '加载目录失败'
              : null,
      };
    });
    return map;
  }, [activeExpandedDirs, expandedDirQueries]);

  // 判定当前选中文件是否在当前视角允许访问
  const isSelectedAllowed = Boolean(
    selectedEntry &&
      (directorDebugMode || isSafeMainPath(selectedEntry.path)),
  );

  // 3. 当前选中文件内容 Query（对齐 ['cards', cardId, 'fileContent', filePath, debugMode]）
  const fileContentQuery = useQuery({
    queryKey: queryKeys.cardFileContent(
      card.id,
      selectedEntry?.path ?? '__none__',
      directorDebugMode,
    ),
    queryFn: () => {
      if (!selectedEntry) {
        throw new Error('未选择文件');
      }
      return readCardFile(card.id, selectedEntry.path, directorDebugMode);
    },
    enabled: Boolean(selectedEntry && isSelectedAllowed),
    staleTime: 5_000,
  });

  // 脏标记：仅当文件已同步完成且非只读，且草稿与基准不一致时为 true
  const isDirty = Boolean(
    selectedEntry &&
      !isSelectedReadOnly &&
      syncedFileKey === currentFileKey &&
      draftContent !== baselineContent,
  );

  // 用 ref 追踪最新 isDirty，避免后台 refetch 同步 effect 依赖冲突
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  // 实时同步编辑器脏状态到全局 UI Store，组件卸载时重置为 false
  useEffect(() => {
    useUIStore.getState().setWorkspaceDirty(isDirty);
  }, [isDirty]);

  useEffect(() => {
    return () => {
      useUIStore.getState().setWorkspaceDirty(false);
    };
  }, []);

  // 切换角色卡时彻底重置局部视图态与编辑草稿
  useEffect(() => {
    openSeqRef.current += 1;
    setExpandedDirs([MAIN_WS_NAME]);
    setSelectedEntry(null);
    setViewMode('preview');
    setDraftContent('');
    setBaselineContent('');
    setSyncedFileKey(null);
    setPendingLeaveAction(null);
    setFileSearch('');
    useUIStore.getState().setWorkspaceDirty(false);
  }, [card.id]);

  // 将文件内容 Query 结果安全同步到编辑器草稿：
  // - 切换至新文件时直接同步；
  // - 同一文件在后台发生 invalidation/refetch 时，仅当用户未编辑（!isDirty）才静默更新内容，防止覆盖草稿。
  useEffect(() => {
    if (!selectedEntry || !isSelectedAllowed || !currentFileKey) {
      return;
    }
    if (!fileContentQuery.isSuccess || !fileContentQuery.data) {
      return;
    }
    // 校验返回路径与当前选中文件严格一致，杜绝跨路径串台
    if (
      normalizeRelPath(fileContentQuery.data.path) !==
      normalizeRelPath(selectedEntry.path)
    ) {
      return;
    }

    const latestContent = fileContentQuery.data.content;
    if (syncedFileKey !== currentFileKey) {
      setBaselineContent(latestContent);
      setDraftContent(latestContent);
      setSyncedFileKey(currentFileKey);
      return;
    }

    if (!isDirtyRef.current && latestContent !== baselineContent) {
      setBaselineContent(latestContent);
      setDraftContent(latestContent);
    }
  }, [
    baselineContent,
    currentFileKey,
    fileContentQuery.data,
    fileContentQuery.isSuccess,
    isSelectedAllowed,
    selectedEntry,
    syncedFileKey,
  ]);

  // 严格防剧透隔离守卫：关闭导演调试视角时，拆离全部 state 更新并清除 BackAgentWorkSpace 与 card.yaml 的 Query 缓存
  useEffect(() => {
    if (directorDebugMode) {
      return;
    }

    const shouldClearSelected =
      selectedEntry !== null && !isSafeMainPath(selectedEntry.path);

    if (shouldClearSelected) {
      openSeqRef.current += 1;
      setSelectedEntry(null);
      setViewMode('preview');
      setDraftContent('');
      setBaselineContent('');
      setSyncedFileKey(null);
      setPendingLeaveAction(null);
      useUIStore.getState().setWorkspaceDirty(false);
    }

    setExpandedDirs((prev) => {
      const next = prev.filter((dir) => isSafeMainPath(dir));
      return next.length === prev.length ? prev : next;
    });

    // 从 TanStack Query 缓存中彻底清除非安全路径（BackAgentWorkSpace、State 与 card.yaml）与 debug 分支缓存，防止剧透残留
    queryClient.removeQueries({
      predicate: (query) => {
        const key = query.queryKey;
        if (!Array.isArray(key) || key[0] !== 'cards') {
          return false;
        }
        const category = key[2];
        if (category === 'state') {
          return key[3] === 'debug';
        }
        const targetPath = key[3];
        const modeTag = key[4];
        if (modeTag === 'debug') {
          return true;
        }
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
  }, [directorDebugMode, queryClient, selectedEntry]);

  // 保存文件 Mutation
  const saveFileMutation = useMutation({
    mutationFn: async (params: {
      cardId: string;
      filePath: string;
      content: string;
    }) => writeCardFile(params.cardId, params.filePath, params.content),
    onSuccess: (res, variables) => {
      // 仅当用户仍停留在同一文件时更新基准内容，避免并发切换误清脏标记
      if (
        selectedEntry &&
        card.id === variables.cardId &&
        selectedEntry.path === variables.filePath
      ) {
        setBaselineContent(variables.content);
      }

      // 同步回写内容缓存并触发关联查询失效
      queryClient.setQueryData(
        queryKeys.cardFileContent(
          variables.cardId,
          variables.filePath,
          directorDebugMode,
        ),
        {
          card_id: variables.cardId,
          path: variables.filePath,
          content: variables.content,
        },
      );
      void queryClient.invalidateQueries({
        queryKey: ['cards', variables.cardId, 'files'],
      });
      if (isStateDirPath(variables.filePath)) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.cardStatePrefix(variables.cardId),
        });
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });

      const shortCommit = res.commit ? res.commit.slice(0, 7) : 'HEAD';
      toast.success(`已保存并自动写入 Git 版本（${shortCommit}）`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存文件失败');
    },
  });

  // 新建文件 Mutation
  const createFileMutation = useMutation({
    mutationFn: async (params: { filePath: string; content: string }) =>
      writeCardFile(card.id, params.filePath, params.content),
    onSuccess: (res, variables) => {
      setCreateFileOpen(false);
      setNewFileName('');
      setNewFileContent('');
      void queryClient.invalidateQueries({ queryKey: ['cards', card.id, 'files'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cardGitLog(card.id, directorDebugMode) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(`已创建文件 ${res.path || variables.filePath}`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '创建文件失败');
    },
  });

  // 删除文件 Mutation
  const deleteFileMutation = useMutation({
    mutationFn: (filePath: string) => deleteCardFile(card.id, filePath),
    onSuccess: (res) => {
      setDeleteFileConfirmOpen(false);
      clearSelectedFile();
      void queryClient.invalidateQueries({ queryKey: ['cards', card.id, 'files'] });
      void queryClient.invalidateQueries({ queryKey: ['cards', card.id, 'fileContent'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cardGitLog(card.id, directorDebugMode) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(`已删除文件 ${res.path}`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除文件失败');
    },
  });

  // 清空当前选中文件并返回目录树
  const clearSelectedFile = useCallback(() => {
    openSeqRef.current += 1;
    setSelectedEntry(null);
    setViewMode('preview');
    setDraftContent('');
    setBaselineContent('');
    setSyncedFileKey(null);
    useUIStore.getState().setWorkspaceDirty(false);
  }, []);

  // 打开文件（使用递增请求序号隔离并发竞态，数据完全由 TanStack Query 管理）
  const openFileNow = useCallback(
    (entry: CardFileEntry) => {
      if (!directorDebugMode && !isSafeMainPath(entry.path)) {
        return;
      }
      const seq = ++openSeqRef.current;
      const targetKey = `${card.id}::${entry.path}`;

      setSelectedEntry(entry);
      setViewMode('preview');

      // 若 Query 缓存中已有该文件内容则立即首帧回填，同时后台按 staleTime 自动校验新鲜度
      const cached = queryClient.getQueryData<{
        card_id: string;
        path: string;
        content: string;
      }>(queryKeys.cardFileContent(card.id, entry.path, directorDebugMode));

      if (seq !== openSeqRef.current) {
        return;
      }

      if (cached && normalizeRelPath(cached.path) === normalizeRelPath(entry.path)) {
        setBaselineContent(cached.content);
        setDraftContent(cached.content);
        setSyncedFileKey(targetKey);
      } else {
        setBaselineContent('');
        setDraftContent('');
        setSyncedFileKey(null);
      }
      useUIStore.getState().setWorkspaceDirty(false);
    },
    [card.id, directorDebugMode, queryClient],
  );

  // 点击目录节点切换展开/折叠
  const handleToggleDir = (entry: CardFileEntry) => {
    if (!directorDebugMode && !isSafeMainPath(entry.path)) {
      return;
    }
    setExpandedDirs((prev) =>
      prev.includes(entry.path)
        ? prev.filter((item) => item !== entry.path)
        : [...prev, entry.path],
    );
  };

  // 点击文件条目（存在未保存修改时弹二次确认）
  const handleSelectFile = (entry: CardFileEntry) => {
    if (selectedEntry?.path === entry.path) {
      return;
    }
    if (isDirty) {
      setPendingLeaveAction(() => () => {
        openFileNow(entry);
      });
      return;
    }
    openFileNow(entry);
  };

  // 返回目录树
  const handleBackToTree = () => {
    if (isDirty) {
      setPendingLeaveAction(() => () => {
        clearSelectedFile();
      });
      return;
    }
    clearSelectedFile();
  };

  // 手动刷新当前卡片的状态快照、目录树与文件内容缓存
  const handleRefreshAll = async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.cardStatePrefix(card.id),
        }),
        queryClient.invalidateQueries({
          queryKey: ['cards', card.id, 'files'],
        }),
        selectedEntry && !isDirty
          ? queryClient.invalidateQueries({
              queryKey: queryKeys.cardFileContent(
                card.id,
                selectedEntry.path,
                directorDebugMode,
              ),
            })
          : Promise.resolve(),
      ]);
      if (activeTab === 'files' && selectedEntry && isDirty) {
        toast.info('目录树已刷新；当前文件含未保存草稿，已保留本地编辑内容');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '刷新工作区失败');
    } finally {
      setRefreshing(false);
    }
  };

  // 保存文件内容
  const handleSaveFile = useCallback(() => {
    if (
      !selectedEntry ||
      isSelectedReadOnly ||
      saveFileMutation.isPending ||
      !isDirty
    ) {
      return;
    }
    saveFileMutation.mutate({
      cardId: card.id,
      filePath: selectedEntry.path,
      content: draftContent,
    });
  }, [
    card.id,
    draftContent,
    isDirty,
    isSelectedReadOnly,
    saveFileMutation,
    selectedEntry,
  ]);

  // 监听编辑模式下的 Ctrl/Cmd + S 快捷保存
  useEffect(() => {
    if (!selectedEntry || viewMode !== 'edit' || isSelectedReadOnly) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        handleSaveFile();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [handleSaveFile, isSelectedReadOnly, selectedEntry, viewMode]);

  // 递归渲染目录树节点（支持按关键词过滤文件名）
  const normalizedFileSearch = fileSearch.trim().toLowerCase();

  const renderTreeNodes = (entries: CardFileEntry[], depth: number) => {
    return entries.map((entry) => {
      // 双重防剧透防线
      if (!directorDebugMode && !isSafeMainPath(entry.path)) {
        return null;
      }

      const isDir = entry.type === 'dir';
      if (
        !isDir &&
        normalizedFileSearch &&
        !entry.name.toLowerCase().includes(normalizedFileSearch) &&
        !entry.path.toLowerCase().includes(normalizedFileSearch)
      ) {
        return null;
      }
      const isExpanded = activeExpandedDirs.includes(entry.path);
      const dirState = dirStateMap[entry.path];
      const isDirLoading = Boolean(dirState?.isLoading);
      const dirError = dirState?.error ?? null;
      const children = dirState?.entries ?? [];
      const isBackRoot = depth === 0 && entry.path === BACK_WS_NAME;
      const isStateRoot = depth === 0 && entry.path === STATE_DIR_NAME;
      const isDirectorArea =
        isBackWorkspacePath(entry.path) || isStateDirPath(entry.path);
      const isSelected = selectedEntry?.path === entry.path;
      const isEntryReadOnly = Boolean(
        entry.read_only || (!isDir && isStateCurrentPath(entry.path)),
      );

      if (isDir) {
        return (
          <div key={entry.path}>
            <button
              type="button"
              onClick={() => handleToggleDir(entry)}
              style={{ paddingLeft: `${depth * 14 + 10}px` }}
              className={cn(
                'flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2.5 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]',
                isBackRoot || isStateRoot
                  ? 'text-[var(--director-warn)]'
                  : 'text-[var(--text-primary)]',
              )}
            >
              {isDirLoading ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--text-secondary)]" />
              ) : isExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
              )}

              {isExpanded ? (
                <FolderOpen
                  className={cn(
                    'h-4 w-4 shrink-0',
                    isDirectorArea
                      ? 'text-[var(--director-warn)]'
                      : 'text-[var(--accent)]',
                  )}
                />
              ) : (
                <Folder
                  className={cn(
                    'h-4 w-4 shrink-0',
                    isDirectorArea
                      ? 'text-[var(--director-warn)]'
                      : 'text-[var(--accent)]',
                  )}
                />
              )}

              <span className="min-w-0 flex-1 truncate font-medium">
                {entry.name}
              </span>

              {isBackRoot && (
                <span className="shrink-0 rounded-full bg-[var(--director-warn-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--director-warn)]">
                  导演区
                </span>
              )}

              {isStateRoot && (
                <span className="shrink-0 rounded-full bg-[var(--director-warn-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--director-warn)]">
                  状态区
                </span>
              )}

              {entry.read_only && (
                <span
                  title="只读目录"
                  className="shrink-0 text-[var(--text-secondary)]"
                >
                  <Lock className="h-3 w-3" />
                </span>
              )}
            </button>

            {isExpanded && (
              <div>
                {dirError ? (
                  <div
                    style={{ paddingLeft: `${(depth + 1) * 14 + 26}px` }}
                    className="py-1.5 pr-2 text-[11px] text-[var(--danger)]"
                  >
                    加载失败：{dirError}
                  </div>
                ) : isDirLoading && children.length === 0 ? (
                  <div
                    style={{ paddingLeft: `${(depth + 1) * 14 + 26}px` }}
                    className="py-1.5 text-[11px] text-[var(--text-secondary)]"
                  >
                    正在加载…
                  </div>
                ) : children.length === 0 ? (
                  <div
                    style={{ paddingLeft: `${(depth + 1) * 14 + 26}px` }}
                    className="py-1.5 text-[11px] italic text-[var(--text-secondary)]/70"
                  >
                    空目录
                  </div>
                ) : (
                  renderTreeNodes(children, depth + 1)
                )}
              </div>
            )}
          </div>
        );
      }

      const FileIcon = getFileIcon(entry);

      return (
        <button
          key={entry.path}
          type="button"
          onClick={() => handleSelectFile(entry)}
          style={{ paddingLeft: `${depth * 14 + 26}px` }}
          className={cn(
            'group flex w-full items-center gap-2 rounded-lg py-1.5 pr-2.5 text-left text-xs transition-colors',
            isSelected
              ? 'bg-[var(--accent-soft)]/70 font-medium text-[var(--accent)]'
              : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
          )}
        >
          <FileIcon
            className={cn(
              'h-3.5 w-3.5 shrink-0',
              isSelected
                ? 'text-[var(--accent)]'
                : isDirectorArea
                  ? 'text-[var(--director-warn)]/80'
                  : 'text-[var(--text-secondary)]',
            )}
          />
          <span className="min-w-0 flex-1 truncate">{entry.name}</span>
          {isEntryReadOnly && (
            <span
              title="只读文件"
              className="shrink-0 rounded bg-[var(--bg-surface-subtle)] px-1 py-0.5 text-[10px] text-[var(--text-secondary)]"
            >
              只读
            </span>
          )}
          <span className="shrink-0 font-mono text-[10px] text-[var(--text-secondary)]/75">
            {formatFileSize(entry.size)}
          </span>
        </button>
      );
    });
  };

  const rootErrorMessage =
    rootFilesQuery.error instanceof Error
      ? rootFilesQuery.error.message
      : rootFilesQuery.error
        ? '无法加载角色工作区文件树'
        : null;

  const fileErrorMessage =
    fileContentQuery.error instanceof Error
      ? fileContentQuery.error.message
      : fileContentQuery.error
        ? '读取文件内容失败'
        : null;

  const isLoadingFileContent =
    Boolean(selectedEntry && isSelectedAllowed) &&
    fileContentQuery.isLoading &&
    syncedFileKey !== currentFileKey;

  const displayedContent =
    syncedFileKey === currentFileKey
      ? draftContent
      : (fileContentQuery.data?.content ?? '');

  const isViewingCardYaml = Boolean(
    selectedEntry && isCardYamlPath(selectedEntry.path),
  );

  const stateErrorMessage =
    stateQuery.error instanceof Error
      ? stateQuery.error.message
      : stateQuery.error
        ? '无法加载角色状态快照'
        : null;

  const isRefreshingVisual =
    refreshing ||
    stateQuery.isFetching ||
    rootFilesQuery.isFetching ||
    fileContentQuery.isFetching;

  return (
    <div className="flex h-full flex-col bg-[var(--bg-surface)] text-[var(--text-primary)]">
      {/* 抽屉顶栏 */}
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          {activeTab === 'files' && selectedEntry ? (
            <button
              type="button"
              onClick={handleBackToTree}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              目录树
            </button>
          ) : (
            <>
              {activeTab === 'state' ? (
                <Activity className="h-4 w-4 shrink-0 text-[var(--accent)]" />
              ) : activeTab === 'git' ? (
                <GitCommitHorizontal className="h-4 w-4 shrink-0 text-[var(--accent)]" />
              ) : (
                <FolderOpen className="h-4 w-4 shrink-0 text-[var(--accent)]" />
              )}
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold">
                  {activeTab === 'state'
                    ? '角色状态'
                    : activeTab === 'git'
                      ? '版本历史'
                      : '工作区文件'}
                </div>
              </div>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            disabled={isRefreshingVisual}
            aria-label={activeTab === 'state' ? '刷新状态快照' : '刷新目录树'}
            title={activeTab === 'state' ? '刷新状态快照' : '刷新目录树'}
            className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw
              className={cn('h-4 w-4', isRefreshingVisual && 'animate-spin')}
            />
          </button>
          <button
            type="button"
            onClick={() => {
              if (isDirty) {
                setPendingLeaveAction(() => () => {
                  clearSelectedFile();
                  setWorkspaceDrawerOpen(false);
                });
              } else {
                setWorkspaceDrawerOpen(false);
              }
            }}
            aria-label="关闭工作区抽屉"
            title="关闭工作区抽屉"
            className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* 顶部分段页签切换：状态（若有 Schema）/ 文件 / 历史（Git） */}
      <div
        role="tablist"
        aria-label="工作区抽屉页签"
        className="flex shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1.5"
      >
        {hasStateSchema && (
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'state'}
            onClick={() => setWorkspaceDrawerTab('state')}
            className={cn(
              'inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors',
              activeTab === 'state'
                ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-2xs ring-1 ring-[var(--border-subtle)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            )}
          >
            <Activity className="h-3.5 w-3.5" />
            <span>状态</span>
          </button>
        )}
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'files'}
          onClick={() => setWorkspaceDrawerTab('files')}
          className={cn(
            'inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors',
            activeTab === 'files'
              ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-2xs ring-1 ring-[var(--border-subtle)]'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <FolderOpen className="h-3.5 w-3.5" />
          <span>文件</span>
          {isDirty && (
            <span
              className="h-1.5 w-1.5 rounded-full bg-[var(--warning)]"
              aria-label="存在未保存文件修改"
            />
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'git'}
          onClick={() => setWorkspaceDrawerTab('git')}
          className={cn(
            'inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors',
            activeTab === 'git'
              ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-2xs ring-1 ring-[var(--border-subtle)]'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <GitCommitHorizontal className="h-3.5 w-3.5" />
          <span>历史</span>
        </button>
      </div>

      {/* 防剧透视角状态横幅 */}
      <div
        className={cn(
          'flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)]/80 px-3.5 py-2 text-[11px]',
          directorDebugMode
            ? 'bg-[var(--director-warn-bg)]/70 text-[var(--director-warn)]'
            : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
        )}
      >
        {directorDebugMode ? (
          <>
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {activeTab === 'state'
                ? '导演调试视角：已展示全部隐藏状态字段与仅导演可见指标（含剧透）'
                : '导演调试视角：已解锁 BackAgentWorkSpace、State 与 card.yaml（含剧透）'}
            </span>
          </>
        ) : (
          <>
            <Shield className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <span className="truncate">
              {activeTab === 'state'
                ? '防剧透模式：隐藏状态字段已自动过滤，严格只读展示'
                : '防剧透模式：仅展示 MainAgentWorkSpace 演员记忆与档案'}
            </span>
          </>
        )}
      </div>

      {/* 主内容区：状态页签 / Git 历史页签 / 目录树与文件阅读编辑视图 */}
      {activeTab === 'state' ? (
        <StateReadOnlyPanel
          card={card}
          stateData={stateQuery.data}
          isLoading={stateQuery.isLoading}
          errorMessage={stateErrorMessage}
          onRetry={() => void stateQuery.refetch()}
        />
      ) : activeTab === 'git' ? (
        <GitHistoryPanel cardId={card.id} />
      ) : !selectedEntry ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* 文件快速过滤框 + 新建文件入口 */}
          <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)]/70 px-3 py-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
              <input
                type="text"
                value={fileSearch}
                onChange={(e) => setFileSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && fileSearch) {
                    e.preventDefault();
                    setFileSearch('');
                  }
                }}
                placeholder="筛选已展开目录中的文件名…"
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] py-1 pl-8 pr-7 text-xs text-[var(--text-primary)] outline-none transition-colors placeholder:text-[var(--text-secondary)]/70 focus:border-[var(--accent)]"
              />
              {fileSearch && (
                <button
                  type="button"
                  onClick={() => setFileSearch('')}
                  aria-label="清空文件筛选"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => setCreateFileOpen(true)}
              title="新建工作区文件（世界书条目/记忆笔记）"
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              <FilePlus2 className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>新建</span>
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2.5 pb-[calc(0.625rem+env(safe-area-inset-bottom))]">
          {rootErrorMessage ? (
            <div className="m-2 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 p-3 text-xs text-[var(--danger)]">
              <div className="font-medium">目录加载失败</div>
              <p className="mt-1 opacity-90">{rootErrorMessage}</p>
            </div>
          ) : rootFilesQuery.isLoading && visibleRootEntries.length === 0 ? (
            <div className="space-y-2 p-2">
              {[1, 2, 3, 4].map((i) => (
                <div
                  key={i}
                  className="h-7 animate-pulse rounded-lg bg-[var(--bg-surface-subtle)]"
                />
              ))}
            </div>
          ) : visibleRootEntries.length === 0 ? (
            <div className="flex h-48 flex-col items-center justify-center px-4 text-center text-xs text-[var(--text-secondary)]">
              <Folder className="mb-2 h-7 w-7 opacity-50" />
              <p>当前工作区暂无可展示文件</p>
            </div>
          ) : (
            <div className="space-y-0.5">
              {renderTreeNodes(visibleRootEntries, 0)}
            </div>
          )}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* 文件路径信息与预览/编辑切换工具栏 */}
          <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/70 px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div
                className="min-w-0 flex-1 truncate font-mono text-[11px] font-medium text-[var(--text-primary)]"
                title={selectedEntry.path}
              >
                {selectedEntry.path}
              </div>
              {isSelectedReadOnly && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                  <Lock className="h-2.5 w-2.5" />
                  只读
                </span>
              )}
              {isDirty && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--warning-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--warning)]" />
                  未保存
                </span>
              )}
            </div>

            <div className="flex items-center justify-between gap-2">
              {/* 模式分段切换 */}
              <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
                <button
                  type="button"
                  onClick={() => setViewMode('preview')}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors',
                    viewMode === 'preview'
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <Eye className="h-3 w-3" />
                  渲染预览
                </button>
                <button
                  type="button"
                  disabled={isSelectedReadOnly}
                  title={
                    isSelectedStateCurrent
                      ? 'State/current.json 运行态快照严格只读，不支持手动编辑'
                      : isSelectedReadOnly
                        ? '只读文件（如共享技能）不允许在线编辑'
                        : '切换至纯文本编辑模式'
                  }
                  onClick={() => setViewMode('edit')}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45',
                    viewMode === 'edit'
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <Code2 className="h-3 w-3" />
                  纯文本编辑
                </button>
              </div>

              {/* 保存与删除按钮 */}
              {!isSelectedReadOnly && (
                <div className="flex items-center gap-1.5">
                  {selectedEntry && !isProtectedWorkspaceFile(selectedEntry.path) && (
                    <button
                      type="button"
                      onClick={() => setDeleteFileConfirmOpen(true)}
                      title="删除此工作区文件"
                      aria-label="删除此文件"
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--danger)]/35 bg-[var(--danger-bg)]/45 px-2 py-1 text-[11px] font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger-bg)]"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>删除</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!isDirty || saveFileMutation.isPending}
                    onClick={handleSaveFile}
                    title="保存更改并提交 Git 版本（Ctrl/Cmd + S）"
                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-45 dark:text-[#131314]"
                  >
                    {saveFileMutation.isPending ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Save className="h-3 w-3" />
                    )}
                    保存
                  </button>
                </div>
              )}
            </div>

            {/* State/current.json 运行态只读提示 */}
            {isSelectedStateCurrent && (
              <div className="flex items-start gap-2 rounded-lg border border-[color-mix(in_srgb,var(--director-warn)_35%,var(--border-subtle))] bg-[var(--director-warn-bg)]/50 px-2.5 py-2 text-[11px] leading-relaxed text-[var(--director-warn)]">
                <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <span className="font-medium">运行态快照严格只读：</span>
                  State/current.json 每轮由 StateAgent 自动结算并受隐式 Git 跟踪，不支持通过文件编辑器手动修改。
                </div>
              </div>
            )}

            {/* card.yaml 静态元数据专项提示 */}
            {isViewingCardYaml && (
              <div className="flex items-start gap-2 rounded-lg border border-[color-mix(in_srgb,var(--warning)_35%,var(--border-subtle))] bg-[var(--warning-bg)]/60 px-2.5 py-2 text-[11px] leading-relaxed text-[var(--warning)]">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div>
                    <span className="font-medium">基础静态元数据：</span>
                    card.yaml 仅存放角色名称、描述等初始元数据；运行参数、模型槽位、做梦与触发策略请前往「单卡设置抽屉」修改，以免与数据库配置不同步。
                  </div>
                  <button
                    type="button"
                    onClick={() => openCardSettings(card.id)}
                    className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-current/30 bg-[var(--bg-surface)]/80 px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-surface)]"
                  >
                    <Settings2 className="h-3 w-3" />
                    打开单卡设置抽屉
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 文件内容区域 */}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {isLoadingFileContent ? (
              <div className="flex h-40 items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
                <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                正在读取文件…
              </div>
            ) : fileErrorMessage ? (
              <div className="m-4 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 p-3 text-xs text-[var(--danger)]">
                <div className="font-medium">文件读取失败</div>
                <p className="mt-1 opacity-90">{fileErrorMessage}</p>
              </div>
            ) : viewMode === 'edit' && !isSelectedReadOnly ? (
              <div className="flex h-full flex-col">
                <textarea
                  value={displayedContent}
                  onChange={(e) => {
                    if (syncedFileKey !== currentFileKey && currentFileKey) {
                      setSyncedFileKey(currentFileKey);
                    }
                    setDraftContent(e.target.value);
                  }}
                  spellCheck={false}
                  aria-label={`编辑 ${selectedEntry.name}`}
                  className="min-h-0 flex-1 resize-none border-0 bg-[var(--bg-canvas)] p-3.5 font-mono text-xs leading-relaxed text-[var(--text-primary)] focus:outline-none"
                />
                <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3.5 pt-1.5 pb-[calc(0.375rem+env(safe-area-inset-bottom))] text-[11px] text-[var(--text-secondary)]">
                  <span>支持快捷键 Ctrl/Cmd + S 快速保存</span>
                  <span className="font-mono">
                    {displayedContent.length} 字符
                  </span>
                </div>
              </div>
            ) : isMarkdownFile(selectedEntry.path) ? (
              <div
                onDoubleClick={() => {
                  if (!isSelectedReadOnly) {
                    setViewMode('edit');
                  }
                }}
                title={!isSelectedReadOnly ? '双击进入纯文本编辑模式' : undefined}
                className="px-4 py-4 pb-[calc(1rem+env(safe-area-inset-bottom))]"
              >
                {displayedContent.trim() ? (
                  <MarkdownBlock
                    content={displayedContent}
                    className="text-sm"
                  />
                ) : (
                  <div className="py-8 text-center text-xs text-[var(--text-secondary)]">
                    文件内容为空
                  </div>
                )}
              </div>
            ) : (
              <div
                onDoubleClick={() => {
                  if (!isSelectedReadOnly) {
                    setViewMode('edit');
                  }
                }}
                title={!isSelectedReadOnly ? '双击进入纯文本编辑模式' : undefined}
                className="p-3.5 pb-[calc(0.875rem+env(safe-area-inset-bottom))]"
              >
                <div className="mb-2 flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                  <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono">
                    {getFileFormatBadge(selectedEntry.path)}
                  </span>
                  <span>{formatFileSize(selectedEntry.size)}</span>
                </div>
                <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 font-mono text-xs leading-relaxed text-[var(--text-primary)]">
                  {displayedContent || '（文件内容为空）'}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 新建工作区文件弹窗 */}
      <Dialog.Root
        open={createFileOpen}
        onOpenChange={(open) => {
          if (!open && !createFileMutation.isPending) {
            setCreateFileOpen(false);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[1px]" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-[71] max-h-[88dvh] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto overscroll-contain rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-floating)] focus:outline-none">
            <div className="flex items-center justify-between gap-2">
              <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)]">
                新建工作区文件
              </Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="关闭"
                  className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </Dialog.Close>
            </div>

            <div className="mt-3.5 space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  目标目录
                </label>
                <select
                  value={newFileDir}
                  onChange={(e) => setNewFileDir(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                >
                  <option value="MainAgentWorkSpace/Worldbook">
                    MainAgentWorkSpace/Worldbook（公开世界书）
                  </option>
                  <option value="MainAgentWorkSpace/Memories">
                    MainAgentWorkSpace/Memories（演员记忆）
                  </option>
                  {directorDebugMode && (
                    <>
                      <option value="BackAgentWorkSpace/Worldbook">
                        BackAgentWorkSpace/Worldbook（导演隐藏世界书）
                      </option>
                      <option value="BackAgentWorkSpace/Memories">
                        BackAgentWorkSpace/Memories（导演记忆）
                      </option>
                    </>
                  )}
                </select>
              </div>

              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  文件名（建议 .md 结尾）
                </label>
                <input
                  type="text"
                  value={newFileName}
                  onChange={(e) => setNewFileName(e.target.value)}
                  placeholder="例如：silver_bell_tower.md"
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>

              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  初始内容
                </label>
                <textarea
                  rows={5}
                  value={newFileContent}
                  onChange={(e) => setNewFileContent(e.target.value)}
                  placeholder="# 条目标题&#10;在此编写设定或记忆正文…"
                  className="w-full resize-y rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-2.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={createFileMutation.isPending}
                  className="rounded-xl border border-[var(--border-subtle)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  取消
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={!newFileName.trim() || createFileMutation.isPending}
                onClick={() => {
                  const cleanedName = newFileName.trim().replace(/^\/+/, '');
                  const safeDir =
                    !directorDebugMode && !isSafeMainPath(newFileDir)
                      ? 'MainAgentWorkSpace/Worldbook'
                      : newFileDir;
                  createFileMutation.mutate({
                    filePath: `${safeDir}/${cleanedName}`,
                    content: newFileContent || `# ${cleanedName.replace(/\.md$/i, '')}\n`,
                  });
                }}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white disabled:opacity-50 dark:text-[#131314]"
              >
                {createFileMutation.isPending && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                )}
                <span>创建文件</span>
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 删除工作区文件二次确认 */}
      <ConfirmDialog
        open={deleteFileConfirmOpen && Boolean(selectedEntry)}
        onOpenChange={(open) => {
          if (!open && !deleteFileMutation.isPending) {
            setDeleteFileConfirmOpen(false);
          }
        }}
        variant="danger"
        title="确认删除工作区文件？"
        description={
          selectedEntry
            ? `确认删除「${selectedEntry.path}」吗？删除操作会写入 Git 历史并同步移除 FTS5 全文索引。`
            : undefined
        }
        confirmText="确认删除"
        cancelText="取消"
        loading={deleteFileMutation.isPending}
        onConfirm={() => {
          if (selectedEntry) {
            deleteFileMutation.mutate(selectedEntry.path);
          }
        }}
      />

      {/* 未保存更改放弃确认 */}
      <ConfirmDialog
        open={Boolean(pendingLeaveAction)}
        onOpenChange={(open) => {
          if (!open) {
            setPendingLeaveAction(null);
          }
        }}
        variant="danger"
        title="存在未保存的修改"
        description="当前文件有尚未保存的改动，离开将丢失这些编辑内容。确定放弃更改吗？"
        confirmText="放弃修改"
        cancelText="继续编辑"
        onConfirm={() => {
          const action = pendingLeaveAction;
          setPendingLeaveAction(null);
          action?.();
        }}
      />
    </div>
  );
}
