import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Code2,
  Eye,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  Lock,
  RefreshCw,
  Save,
  Shield,
  X,
} from 'lucide-react';
import {
  listCardFiles,
  queryKeys,
  readCardFile,
  writeCardFile,
} from '@/api/endpoints';
import type { CardFileEntry, CardRecord } from '@/api/types';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { cn, formatFileSize } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

export interface WorkspaceDrawerProps {
  card: CardRecord;
}

const MAIN_WS_NAME = 'MainAgentWorkSpace';
const BACK_WS_NAME = 'BackAgentWorkSpace';

/**
 * 判断路径是否严格位于安全台前工作区（MainAgentWorkSpace）内。
 */
function isSafeMainPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return (
    normalized === MAIN_WS_NAME || normalized.startsWith(`${MAIN_WS_NAME}/`)
  );
}

/**
 * 判断路径是否属于幕后导演工作区（BackAgentWorkSpace）。
 */
function isBackWorkspacePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return (
    normalized === BACK_WS_NAME || normalized.startsWith(`${BACK_WS_NAME}/`)
  );
}

/**
 * 判断文件名是否为 Markdown 文档。
 */
function isMarkdownFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.mdx');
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
 * 排序目录项：目录在前、文件在后；根目录固定 Main -> Back -> card.yaml 顺序。
 */
function sortEntries(entries: CardFileEntry[], isRoot: boolean): CardFileEntry[] {
  const rootOrder: Record<string, number> = {
    [MAIN_WS_NAME]: 0,
    [BACK_WS_NAME]: 1,
    'card.yaml': 2,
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
 * - 支持目录树按需懒展开加载与一键刷新；
 * - 严格执行防剧透隔离：非导演调试视角下根目录仅展示 MainAgentWorkSpace/，
 *   关闭导演视角时立即清除任何非安全路径文件内容，零剧透残留；
 * - 支持 Markdown 渲染预览与纯文本编辑双模式切换、脏标记、Ctrl/Cmd+S 快捷保存与 Git Commit 提示。
 */
export function WorkspaceDrawer({ card }: WorkspaceDrawerProps) {
  const queryClient = useQueryClient();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const setWorkspaceDrawerOpen = useUIStore((s) => s.setWorkspaceDrawerOpen);

  // 目录缓存（key 为 '.' 或相对目录路径）
  const [dirCache, setDirCache] = useState<Record<string, CardFileEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(
    () => new Set([MAIN_WS_NAME]),
  );
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [treeError, setTreeError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // 当前打开的文件与编辑器状态
  const [selectedEntry, setSelectedEntry] = useState<CardFileEntry | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [originalContent, setOriginalContent] = useState('');
  const [editorContent, setEditorContent] = useState('');
  const [viewMode, setViewMode] = useState<'preview' | 'edit'>('preview');
  const [saving, setSaving] = useState(false);

  // 未保存离开确认弹窗
  const [pendingLeaveAction, setPendingLeaveAction] = useState<
    (() => void) | null
  >(null);

  const isDirty = Boolean(
    selectedEntry &&
      !selectedEntry.read_only &&
      editorContent !== originalContent,
  );

  // 拉取单个目录内容
  const fetchDirectory = useCallback(
    async (dirPath: string) => {
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.add(dirPath);
        return next;
      });
      try {
        const entries = await listCardFiles(card.id, dirPath);
        setDirCache((prev) => ({
          ...prev,
          [dirPath]: sortEntries(entries, dirPath === '.'),
        }));
        setTreeError(null);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '加载目录失败';
        if (dirPath === '.') {
          setTreeError(msg);
        } else {
          toast.error(`加载目录 ${dirPath} 失败：${msg}`);
        }
      } finally {
        setLoadingDirs((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      }
    },
    [card.id],
  );

  // 切换角色卡时彻底重置树缓存与文件视图，并自动加载根目录 + MainAgentWorkSpace
  useEffect(() => {
    setDirCache({});
    setExpandedDirs(new Set([MAIN_WS_NAME]));
    setSelectedEntry(null);
    setOriginalContent('');
    setEditorContent('');
    setFileError(null);
    setTreeError(null);
    setPendingLeaveAction(null);

    let cancelled = false;
    const initLoad = async () => {
      setLoadingDirs(new Set(['.', MAIN_WS_NAME]));
      try {
        const rootEntries = await listCardFiles(card.id, '.');
        if (cancelled) {
          return;
        }
        const sortedRoot = sortEntries(rootEntries, true);
        const nextCache: Record<string, CardFileEntry[]> = {
          '.': sortedRoot,
        };
        const hasMain = sortedRoot.some(
          (e) => e.type === 'dir' && e.path === MAIN_WS_NAME,
        );
        if (hasMain) {
          try {
            const mainEntries = await listCardFiles(card.id, MAIN_WS_NAME);
            if (!cancelled) {
              nextCache[MAIN_WS_NAME] = sortEntries(mainEntries, false);
            }
          } catch {
            // 若 MainAgentWorkSpace 暂不存在或不可读，保留根目录展示
          }
        }
        if (!cancelled) {
          setDirCache(nextCache);
          setTreeError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setTreeError(
            err instanceof Error ? err.message : '无法加载角色工作区文件树',
          );
        }
      } finally {
        if (!cancelled) {
          setLoadingDirs(new Set());
        }
      }
    };

    void initLoad();
    return () => {
      cancelled = true;
    };
  }, [card.id]);

  // 严格防剧透隔离守卫：关闭导演调试视角时，立即清除任何非 MainAgentWorkSpace 的选中文件与展开目录
  useEffect(() => {
    if (directorDebugMode) {
      return;
    }

    setSelectedEntry((prev) => {
      if (prev && !isSafeMainPath(prev.path)) {
        setOriginalContent('');
        setEditorContent('');
        setFileError(null);
        setPendingLeaveAction(null);
        return null;
      }
      return prev;
    });

    setExpandedDirs((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const dir of prev) {
        if (isSafeMainPath(dir)) {
          next.add(dir);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [directorDebugMode]);

  // 根据导演调试视角过滤根目录条目
  const visibleRootEntries = useMemo(() => {
    const raw = dirCache['.'] ?? [];
    if (directorDebugMode) {
      return raw.filter(
        (entry) =>
          entry.path === MAIN_WS_NAME ||
          entry.path === BACK_WS_NAME ||
          entry.name === 'card.yaml',
      );
    }
    return raw.filter((entry) => entry.path === MAIN_WS_NAME);
  }, [dirCache, directorDebugMode]);

  // 点击目录节点切换展开/折叠并懒加载子目录
  const handleToggleDir = (entry: CardFileEntry) => {
    if (!directorDebugMode && !isSafeMainPath(entry.path)) {
      return;
    }
    const isExpanded = expandedDirs.has(entry.path);
    if (isExpanded) {
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        next.delete(entry.path);
        return next;
      });
      return;
    }

    setExpandedDirs((prev) => {
      const next = new Set(prev);
      next.add(entry.path);
      return next;
    });

    if (!(entry.path in dirCache)) {
      void fetchDirectory(entry.path);
    }
  };

  // 打开文件加载内容
  const openFileNow = useCallback(
    async (entry: CardFileEntry) => {
      if (!directorDebugMode && !isSafeMainPath(entry.path)) {
        return;
      }
      setSelectedEntry(entry);
      setLoadingFile(true);
      setFileError(null);
      setViewMode('preview');

      try {
        const res = await readCardFile(card.id, entry.path);
        setOriginalContent(res.content);
        setEditorContent(res.content);
      } catch (err) {
        setOriginalContent('');
        setEditorContent('');
        setFileError(err instanceof Error ? err.message : '读取文件内容失败');
      } finally {
        setLoadingFile(false);
      }
    },
    [card.id, directorDebugMode],
  );

  const handleSelectFile = (entry: CardFileEntry) => {
    if (selectedEntry?.path === entry.path) {
      return;
    }
    if (isDirty) {
      setPendingLeaveAction(() => () => {
        void openFileNow(entry);
      });
      return;
    }
    void openFileNow(entry);
  };

  const handleBackToTree = () => {
    if (isDirty) {
      setPendingLeaveAction(() => () => {
        setSelectedEntry(null);
        setOriginalContent('');
        setEditorContent('');
        setFileError(null);
      });
      return;
    }
    setSelectedEntry(null);
    setOriginalContent('');
    setEditorContent('');
    setFileError(null);
  };

  // 刷新目录树与当前文件
  const handleRefreshAll = async () => {
    setRefreshing(true);
    try {
      const targets = new Set<string>(['.']);
      for (const dir of expandedDirs) {
        if (directorDebugMode || isSafeMainPath(dir)) {
          targets.add(dir);
        }
      }
      await Promise.all(Array.from(targets).map((dir) => fetchDirectory(dir)));

      if (selectedEntry && !isDirty) {
        const res = await readCardFile(card.id, selectedEntry.path);
        setOriginalContent(res.content);
        setEditorContent(res.content);
        setFileError(null);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '刷新工作区失败');
    } finally {
      setRefreshing(false);
    }
  };

  // 保存文件内容
  const handleSaveFile = useCallback(async () => {
    if (!selectedEntry || selectedEntry.read_only || saving || !isDirty) {
      return;
    }
    setSaving(true);
    try {
      const res = await writeCardFile(card.id, selectedEntry.path, editorContent);
      setOriginalContent(editorContent);
      const shortCommit = res.commit ? res.commit.slice(0, 7) : 'HEAD';
      toast.success(`已保存并自动写入 Git 版本（${shortCommit}）`);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存文件失败');
    } finally {
      setSaving(false);
    }
  }, [card.id, editorContent, isDirty, queryClient, saving, selectedEntry]);

  // 监听编辑模式下的 Ctrl/Cmd + S 快捷保存
  useEffect(() => {
    if (!selectedEntry || viewMode !== 'edit' || selectedEntry.read_only) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSaveFile();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [handleSaveFile, selectedEntry, viewMode]);

  // 递归渲染目录树节点
  const renderTreeNodes = (entries: CardFileEntry[], depth: number) => {
    return entries.map((entry) => {
      // 双重防剧透防线
      if (!directorDebugMode && !isSafeMainPath(entry.path)) {
        return null;
      }

      const isDir = entry.type === 'dir';
      const isExpanded = expandedDirs.has(entry.path);
      const isDirLoading = loadingDirs.has(entry.path);
      const children = dirCache[entry.path] ?? [];
      const isBackRoot = depth === 0 && entry.path === BACK_WS_NAME;
      const isBackChild = isBackWorkspacePath(entry.path);
      const isSelected = selectedEntry?.path === entry.path;

      if (isDir) {
        return (
          <div key={entry.path}>
            <button
              type="button"
              onClick={() => handleToggleDir(entry)}
              style={{ paddingLeft: `${depth * 14 + 10}px` }}
              className={cn(
                'flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2.5 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]',
                isBackRoot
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
                    isBackChild
                      ? 'text-[var(--director-warn)]'
                      : 'text-[var(--accent)]',
                  )}
                />
              ) : (
                <Folder
                  className={cn(
                    'h-4 w-4 shrink-0',
                    isBackChild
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
                {isDirLoading && children.length === 0 ? (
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
                : isBackChild
                  ? 'text-[var(--director-warn)]/80'
                  : 'text-[var(--text-secondary)]',
            )}
          />
          <span className="min-w-0 flex-1 truncate">{entry.name}</span>
          {entry.read_only && (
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

  return (
    <div className="flex h-full flex-col bg-[var(--bg-surface)] text-[var(--text-primary)]">
      {/* 抽屉顶栏 */}
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          {selectedEntry ? (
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
              <FolderOpen className="h-4 w-4 shrink-0 text-[var(--accent)]" />
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold">工作区文件</div>
              </div>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            disabled={refreshing}
            aria-label="刷新目录树"
            title="刷新目录树"
            className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw
              className={cn('h-4 w-4', refreshing && 'animate-spin')}
            />
          </button>
          <button
            type="button"
            onClick={() => {
              if (isDirty) {
                setPendingLeaveAction(() => () => {
                  setSelectedEntry(null);
                  setWorkspaceDrawerOpen(false);
                });
              } else {
                setWorkspaceDrawerOpen(false);
              }
            }}
            aria-label="关闭工作区文件抽屉"
            title="关闭工作区文件抽屉"
            className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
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
              导演调试视角：已解锁 BackAgentWorkSpace 与 card.yaml（含剧透）
            </span>
          </>
        ) : (
          <>
            <Shield className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <span className="truncate">
              防剧透模式：仅展示 MainAgentWorkSpace 演员记忆与档案
            </span>
          </>
        )}
      </div>

      {/* 主内容区：目录树视图 <-> 文件阅读/编辑视图 */}
      {!selectedEntry ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2.5">
          {treeError ? (
            <div className="m-2 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 p-3 text-xs text-[var(--danger)]">
              <div className="font-medium">目录加载失败</div>
              <p className="mt-1 opacity-90">{treeError}</p>
            </div>
          ) : loadingDirs.has('.') && visibleRootEntries.length === 0 ? (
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
              {selectedEntry.read_only && (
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
                  disabled={selectedEntry.read_only}
                  title={
                    selectedEntry.read_only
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

              {/* 保存按钮 */}
              {!selectedEntry.read_only && (
                <button
                  type="button"
                  disabled={!isDirty || saving}
                  onClick={() => void handleSaveFile()}
                  title="保存更改并提交 Git 版本（Ctrl/Cmd + S）"
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-45 dark:text-[#131314]"
                >
                  {saving ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Save className="h-3 w-3" />
                  )}
                  保存
                </button>
              )}
            </div>
          </div>

          {/* 文件内容区域 */}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {loadingFile ? (
              <div className="flex h-40 items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
                <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                正在读取文件…
              </div>
            ) : fileError ? (
              <div className="m-4 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 p-3 text-xs text-[var(--danger)]">
                <div className="font-medium">文件读取失败</div>
                <p className="mt-1 opacity-90">{fileError}</p>
              </div>
            ) : viewMode === 'edit' && !selectedEntry.read_only ? (
              <div className="flex h-full flex-col">
                <textarea
                  value={editorContent}
                  onChange={(e) => setEditorContent(e.target.value)}
                  spellCheck={false}
                  aria-label={`编辑 ${selectedEntry.name}`}
                  className="min-h-0 flex-1 resize-none border-0 bg-[var(--bg-canvas)] p-3.5 font-mono text-xs leading-relaxed text-[var(--text-primary)] focus:outline-none"
                />
                <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
                  <span>支持快捷键 Ctrl/Cmd + S 快速保存</span>
                  <span className="font-mono">{editorContent.length} 字符</span>
                </div>
              </div>
            ) : isMarkdownFile(selectedEntry.path) ? (
              <div className="traveler-prose px-4 py-4 text-sm">
                {editorContent.trim() ? (
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm, remarkMath]}
                    rehypePlugins={[rehypeKatex]}
                    components={{
                      table: ({ children }) => (
                        <div className="table-scroll-wrapper">
                          <table>{children}</table>
                        </div>
                      ),
                      a: ({ href, children }) => (
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {children}
                        </a>
                      ),
                    }}
                  >
                    {editorContent}
                  </ReactMarkdown>
                ) : (
                  <div className="py-8 text-center text-xs text-[var(--text-secondary)]">
                    文件内容为空
                  </div>
                )}
              </div>
            ) : (
              <div className="p-3.5">
                <div className="mb-2 flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                  <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono">
                    {getFileFormatBadge(selectedEntry.path)}
                  </span>
                  <span>{formatFileSize(selectedEntry.size)}</span>
                </div>
                <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 font-mono text-xs leading-relaxed text-[var(--text-primary)]">
                  {editorContent || '（文件内容为空）'}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}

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
