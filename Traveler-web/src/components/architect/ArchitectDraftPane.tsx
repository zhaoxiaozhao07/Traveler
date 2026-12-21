import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Edit3,
  Eye,
  FileCode2,
  FileText,
  FolderTree,
  GitCompareArrows,
  Loader2,
  Lock,
  MessageSquareQuote,
  PanelLeft,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Unlock,
} from 'lucide-react';
import {
  getArchitectFile,
  queryKeys,
  updateArchitectFile,
} from '@/api/endpoints';
import type {
  ArchitectDraftFileDetail,
  ArchitectDraftFileMeta,
  ArchitectGreetingItem,
  ArchitectSession,
  ArchitectStage,
  ArchitectWorldbookEntryView,
  DraftRef,
} from '@/api/types';
import { MarkdownBlock } from '@/components/chat/MarkdownBlock';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { cn } from '@/lib/utils';
import { useArchitectStreamStore } from '@/stores/useArchitectStreamStore';
import { ArchitectGreetingPanel } from './ArchitectGreetingPanel';
import { ArchitectWorldbookPanel } from './ArchitectWorldbookPanel';
import { TextDiffViewer } from './TextDiffViewer';
import {
  DRAFT_FILE_GROUPS,
  classifyDraftFileGroup,
  getDraftFileStatusBadge,
  getShortDraftPath,
  isMarkdownPath,
  isPendingAiSupplementedFile,
  isStateSchemaPath,
  type DraftFileGroupKey,
} from './architectUtils';

export type DraftRightTab = 'files' | 'worldbook';
export type DraftEditorMode = 'preview' | 'edit' | 'diff';
export const GREETINGS_VIRTUAL_PATH = '__greetings__';

export interface ArchitectDraftPaneProps {
  session: ArchitectSession;
  rightTab: DraftRightTab;
  selectedPath: string | null;
  isStreaming: boolean;
  isUpdatingSession: boolean;
  isCommitting: boolean;
  resetStateValues: boolean;
  stateEnabled: boolean;
  onChangeRightTab: (tab: DraftRightTab) => void;
  onSelectPath: (path: string | null) => void;
  onResetStateValuesChange: (checked: boolean) => void;
  onStateEnabledChange: (enabled: boolean) => void;
  onPatchGreetings: (payload: {
    greetings?: ArchitectGreetingItem[];
    selected_greeting: string | null;
    selected_greeting_index: number | null;
  }) => Promise<void>;
  onMoveStage: (nextStage: ArchitectStage) => void;
  onRequestCommit: () => void;
}

/**
 * 构建师右侧草稿审核与编辑区：
 * - 顶部支持「文件树视图」与阶段 3 专属「世界书解封勾选视图」双视图切换；
 * - 文件树按 card.yaml / State / MainAgentWorkSpace / BackAgentWorkSpace / 开场白分组，清晰展示状态徽标与锁保护；
 * - 右侧主编辑器支持「预览 / 编辑 / 红绿 Diff 对比」三态切换、一键标记已确认与锁定文件二次确认解锁；
 * - 底部固定审核操作栏：统计未确认 AI 补充文件数、阶段推进/回退及阶段 4 原子落盘按钮。
 */
export function ArchitectDraftPane({
  session,
  rightTab,
  selectedPath,
  isStreaming,
  isUpdatingSession,
  isCommitting,
  resetStateValues,
  stateEnabled,
  onChangeRightTab,
  onSelectPath,
  onResetStateValuesChange,
  onStateEnabledChange,
  onPatchGreetings,
  onMoveStage,
  onRequestCommit,
}: ArchitectDraftPaneProps) {
  const queryClient = useQueryClient();
  const lastChangedPaths = useArchitectStreamStore((s) => s.lastChangedPaths);

  const [editorMode, setEditorMode] = useState<DraftEditorMode>('preview');
  const [editContent, setEditContent] = useState<string>('');
  const [editBase, setEditBase] = useState<DraftRef>(session);
  const [isDirty, setIsDirty] = useState<boolean>(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [treeCollapsed, setTreeCollapsed] = useState<boolean>(false);
  const [collapsedGroups, setCollapsedGroups] = useState<
    Partial<Record<DraftFileGroupKey, boolean>>
  >({});
  const [unlockConfirmPath, setUnlockConfirmPath] = useState<string | null>(null);
  const [pendingSelectPath, setPendingSelectPath] = useState<string | null>(null);
  const [togglingWorldbookPath, setTogglingWorldbookPath] = useState<string | null>(
    null,
  );

  /**
   * 切换选中的草稿文件或开场白面板前检查是否存在未保存正文改动。
   */
  const requestSelectPath = (nextPath: string | null) => {
    if (nextPath === selectedPath) {
      return;
    }
    if (isDirty) {
      setPendingSelectPath(nextPath ?? '');
      return;
    }
    onSelectPath(nextPath);
  };

  const files = session.files ?? [];
  const worldbookEntries = session.worldbook_entries ?? [];
  const greetingsCount = session.greetings?.length ?? 0;

  // 若未选中任何文件或选中路径已不在列表中，自动选中第一个优先展示项
  useEffect(() => {
    if (selectedPath === GREETINGS_VIRTUAL_PATH) {
      return;
    }
    if (selectedPath && files.some((f) => f.rel_path === selectedPath)) {
      return;
    }
    if (files.length > 0) {
      // 优先定位第一个待审 AI 补充文件，其次 SOUL.md 或首个文件
      const firstPending = files.find((f) => isPendingAiSupplementedFile(f));
      const soulFile = files.find((f) =>
        f.rel_path.toLowerCase().endsWith('mainagentworkspace/soul.md'),
      );
      onSelectPath((firstPending ?? soulFile ?? files[0]).rel_path);
    } else if (greetingsCount > 0) {
      onSelectPath(GREETINGS_VIRTUAL_PATH);
    } else {
      onSelectPath(null);
    }
  }, [files, greetingsCount, onSelectPath, selectedPath]);

  const isViewingGreetings = selectedPath === GREETINGS_VIRTUAL_PATH;
  const activeFileMeta: ArchitectDraftFileMeta | null = useMemo(() => {
    if (!selectedPath || isViewingGreetings) {
      return null;
    }
    return files.find((f) => f.rel_path === selectedPath) ?? null;
  }, [files, isViewingGreetings, selectedPath]);

  // 按分组整理文件列表
  const groupedFiles = useMemo(() => {
    const map: Record<DraftFileGroupKey, ArchitectDraftFileMeta[]> = {
      card_meta: [],
      state: [],
      main: [],
      back: [],
      other: [],
    };
    for (const file of files) {
      map[classifyDraftFileGroup(file.rel_path)].push(file);
    }
    for (const key of Object.keys(map) as DraftFileGroupKey[]) {
      map[key].sort((a, b) => a.rel_path.localeCompare(b.rel_path));
    }
    return map;
  }, [files]);

  // 统计尚未确认的 ai_supplemented 文件列表
  const pendingAiFiles = useMemo(
    () => files.filter((f) => isPendingAiSupplementedFile(f)),
    [files],
  );

  // 检测草稿中是否包含有效的 State/schema.json
  const hasStateSchemaFile = useMemo(
    () => files.some((f) => isStateSchemaPath(f.rel_path) && !f.is_deleted),
    [files],
  );

  // 检测改造模式下是否改动或新增了 State/schema.json
  const hasSchemaModifiedInRefactor = useMemo(() => {
    if (session.mode !== 'refactor') {
      return false;
    }
    return files.some(
      (f) =>
        isStateSchemaPath(f.rel_path) &&
        !f.is_deleted &&
        (f.source_type !== 'existing' || f.is_modified_from_base),
    );
  }, [files, session.mode]);

  // 拉取当前选中草稿文件全文与 base_content
  const {
    data: fileDetail,
    isLoading: isLoadingFile,
    error: fileLoadError,
  } = useQuery({
    queryKey: queryKeys.architectFile(selectedPath ?? '__none__', session),
    queryFn: () => getArchitectFile(selectedPath!, session),
    enabled:
      rightTab === 'files' && Boolean(selectedPath) && !isViewingGreetings,
    staleTime: 10_000,
  });

  // 切换文件或远端刷新（且当前无未保存修改）时同步编辑缓冲
  useEffect(() => {
    setSaveError(null);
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

  // 切换选中文件时重置编辑脏态，并在改造模式改动文件默认切到合适视图
  useEffect(() => {
    setIsDirty(false);
    setSaveError(null);
    if (!activeFileMeta) {
      return;
    }
    if (activeFileMeta.is_locked && editorMode === 'edit') {
      setEditorMode('preview');
    }
  }, [activeFileMeta?.rel_path, activeFileMeta?.is_locked]);

  const applyFileUpdateCache = (
    relPath: string,
    res: Awaited<ReturnType<typeof updateArchitectFile>>,
  ) => {
    const detail: ArchitectDraftFileDetail | null = res.file
      ? res.file
      : res.rel_path
        ? (res as ArchitectDraftFileDetail)
        : null;
    if (detail) {
      queryClient.setQueryData(queryKeys.architectFile(relPath, res.session), detail);
    } else {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectFile(relPath),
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

  const saveFileMutation = useMutation({
    mutationFn: ({
      relPath,
      content,
    }: {
      relPath: string;
      content: string;
    }) =>
      updateArchitectFile(relPath, {
        content,
        review_status: 'approved',
      }, editBase),
    onSuccess: (res, vars) => {
      applyFileUpdateCache(vars.relPath, res);
      setIsDirty(false);
      setSaveError(null);
      toast.success(`已保存 ${getShortDraftPath(vars.relPath)}（构建师下一轮将自动感知你的手动修改）`);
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
      relPath,
      nextStatus,
    }: {
      relPath: string;
      nextStatus: 'approved' | 'pending';
    }) => updateArchitectFile(relPath, { review_status: nextStatus }, session),
    onSuccess: (res, vars) => {
      applyFileUpdateCache(vars.relPath, res);
      toast.success(
        vars.nextStatus === 'approved' ? '已标记为确认' : '已取消确认标记',
      );
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '更新审核状态失败');
    },
  });

  const unlockMutation = useMutation({
    mutationFn: (relPath: string) =>
      updateArchitectFile(relPath, {
        is_locked: false,
        unlock_confirm: true,
      }, session),
    onSuccess: (res, relPath) => {
      applyFileUpdateCache(relPath, res);
      setUnlockConfirmPath(null);
      toast.success(`已解锁 ${relPath}，现在可编辑或由构建师调整`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '解锁文件失败');
    },
  });

  const toggleDeleteMutation = useMutation({
    mutationFn: ({
      relPath,
      isDeleted,
    }: {
      relPath: string;
      isDeleted: boolean;
    }) => updateArchitectFile(relPath, { is_deleted: isDeleted }, session),
    onSuccess: (res, vars) => {
      applyFileUpdateCache(vars.relPath, res);
      toast.success(vars.isDeleted ? '已标记该文件为待删除' : '已恢复该文件');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '更新文件删除标记失败');
    },
  });

  const handleToggleWorldbookUnlock = async (
    entry: ArchitectWorldbookEntryView,
    unlock: boolean,
  ) => {
    setTogglingWorldbookPath(entry.back_path);
    try {
      const res = await updateArchitectFile(entry.back_path, {
        worldbook_unlock_to_main: unlock,
      }, session);
      applyFileUpdateCache(entry.back_path, res);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.architectFilesPrefix,
      });
      toast.success(
        unlock
          ? `已将「${entry.title || entry.slug}」初始解封至台前世界书`
          : `已将「${entry.title || entry.slug}」收归仅幕后隐藏`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换世界书分层失败');
    } finally {
      setTogglingWorldbookPath(null);
    }
  };

  const handleJumpNextPendingAi = () => {
    if (pendingAiFiles.length === 0) {
      return;
    }
    onChangeRightTab('files');
    const curIdx = pendingAiFiles.findIndex((f) => f.rel_path === selectedPath);
    const nextFile =
      curIdx >= 0
        ? pendingAiFiles[(curIdx + 1) % pendingAiFiles.length]
        : pendingAiFiles[0];
    if (nextFile) {
      requestSelectPath(nextFile.rel_path);
    }
  };

  const effectiveDraftContent = isDirty
    ? editContent
    : fileDetail?.draft_content ?? '';
  const hasBaseContent =
    fileDetail?.base_content !== null && fileDetail?.base_content !== undefined;
  const isLocked = Boolean(fileDetail?.is_locked ?? activeFileMeta?.is_locked);
  const isDeleted = Boolean(fileDetail?.is_deleted ?? activeFileMeta?.is_deleted);
  const reviewStatus =
    fileDetail?.review_status ?? activeFileMeta?.review_status ?? 'pending';
  const sourceType =
    fileDetail?.source_type ?? activeFileMeta?.source_type ?? 'existing';
  const fileSummary = fileDetail?.summary ?? activeFileMeta?.summary ?? '';
  const currentBadge = getDraftFileStatusBadge(
    sourceType,
    reviewStatus,
    isDeleted,
  );

  const recentChangedSet = useMemo(
    () => new Set(lastChangedPaths),
    [lastChangedPaths],
  );

  const activeChangedFilesCount = useMemo(
    () =>
      files.filter(
        (f) => f.source_type !== 'existing' || f.is_deleted || f.is_modified_from_base,
      ).length,
    [files],
  );

  return (
    <section
      aria-label="草稿审核与编辑区"
      className="flex h-full min-h-0 flex-col bg-[var(--bg-surface)]"
    >
      {/* 顶部双视图切换栏（文件树视图 / 世界书解封勾选视图） */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1.5">
        <div className="flex items-center gap-1">
          {rightTab === 'files' && (
            <button
              type="button"
              onClick={() => setTreeCollapsed((prev) => !prev)}
              title={treeCollapsed ? '展开草稿文件树' : '收起草稿文件树'}
              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <PanelLeft className="h-3.5 w-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => onChangeRightTab('files')}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1 text-xs font-medium transition-colors',
              rightTab === 'files'
                ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs ring-1 ring-[var(--border-subtle)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            )}
          >
            <FolderTree className="h-3.5 w-3.5" />
            <span>文件树视图</span>
            <span className="rounded-full bg-[var(--bg-surface-subtle)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--text-secondary)]">
              {files.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onChangeRightTab('worldbook')}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1 text-xs font-medium transition-colors',
              rightTab === 'worldbook'
                ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs ring-1 ring-[var(--border-subtle)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            )}
          >
            <BookOpen className="h-3.5 w-3.5" />
            <span>世界书解封视图</span>
            <span
              className={cn(
                'rounded-full px-1.5 py-0.2 font-mono text-[10px]',
                session.stage === 3 && rightTab !== 'worldbook'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
              )}
            >
              {worldbookEntries.length}
            </span>
          </button>
        </div>

        {/* 快捷直达开场白 */}
        {rightTab === 'files' && (
          <button
            type="button"
            onClick={() => requestSelectPath(GREETINGS_VIRTUAL_PATH)}
            className={cn(
              'inline-flex items-center gap-1 rounded-xl border px-2 py-1 text-[11px] font-medium transition-colors',
              isViewingGreetings
                ? 'border-[var(--accent)]/45 bg-[var(--accent-soft)]/50 text-[var(--accent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            )}
          >
            <MessageSquareQuote className="h-3 w-3" />
            <span>开场白 ({greetingsCount})</span>
          </button>
        )}
      </div>

      {/* 中间主体区 */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {rightTab === 'worldbook' ? (
          <ArchitectWorldbookPanel
            entries={worldbookEntries}
            togglingPath={togglingWorldbookPath}
            onToggleUnlockToMain={(entry, unlock) =>
              void handleToggleWorldbookUnlock(entry, unlock)
            }
            onOpenEntryFile={(relPath) => {
              onChangeRightTab('files');
              setIsDirty(false);
              onSelectPath(relPath);
              setEditorMode('preview');
            }}
          />
        ) : (
          <div className="flex h-full min-h-0">
            {/* 左侧文件树栏 */}
            {!treeCollapsed && (
              <aside className="flex h-full w-[210px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-card)] sm:w-[228px]">
                <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-2">
                  {/* 开场白专属入口 */}
                  <button
                    type="button"
                    onClick={() => requestSelectPath(GREETINGS_VIRTUAL_PATH)}
                    className={cn(
                      'flex w-full items-center justify-between gap-1.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium transition-colors',
                      isViewingGreetings
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <MessageSquareQuote className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">开场白管理</span>
                    </span>
                    <span className="shrink-0 rounded-full bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      {greetingsCount}
                    </span>
                  </button>

                  {/* 分组文件列表 */}
                  {DRAFT_FILE_GROUPS.map((group) => {
                    const groupItems = groupedFiles[group.key];
                    if (groupItems.length === 0) {
                      return null;
                    }
                    const isGroupCollapsed = Boolean(collapsedGroups[group.key]);

                    return (
                      <div key={group.key} className="space-y-0.5">
                        <button
                          type="button"
                          onClick={() =>
                            setCollapsedGroups((prev) => ({
                              ...prev,
                              [group.key]: !prev[group.key],
                            }))
                          }
                          className="flex w-full items-center justify-between rounded-lg px-2 py-1 text-[11px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/60"
                        >
                          <span className="flex min-w-0 items-center gap-1">
                            {isGroupCollapsed ? (
                              <ChevronRight className="h-3 w-3 shrink-0" />
                            ) : (
                              <ChevronDown className="h-3 w-3 shrink-0" />
                            )}
                            <span className="truncate">{group.label}</span>
                          </span>
                          <span className="font-mono text-[10px] opacity-75">
                            {groupItems.length}
                          </span>
                        </button>

                        {!isGroupCollapsed && (
                          <ul className="space-y-0.5 pl-1">
                            {groupItems.map((file) => {
                              const isSelected = selectedPath === file.rel_path;
                              const badge = getDraftFileStatusBadge(
                                file.source_type,
                                file.review_status,
                                file.is_deleted,
                              );
                              const shortName = getShortDraftPath(file.rel_path);
                              const wasRecentlyUpdated = recentChangedSet.has(
                                file.rel_path,
                              );

                              return (
                                <li key={file.rel_path}>
                                  <button
                                    type="button"
                                    onClick={() => requestSelectPath(file.rel_path)}
                                    title={file.rel_path}
                                    className={cn(
                                      'group flex w-full flex-col gap-1 rounded-xl px-2 py-1.5 text-left transition-colors',
                                      isSelected
                                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                                      wasRecentlyUpdated && !isSelected && 'animate-state-flash',
                                    )}
                                  >
                                    <div className="flex items-center gap-1.5">
                                      {isMarkdownPath(file.rel_path) ? (
                                        <FileText className="h-3.5 w-3.5 shrink-0 opacity-75" />
                                      ) : (
                                        <FileCode2 className="h-3.5 w-3.5 shrink-0 opacity-75" />
                                      )}
                                      <span
                                        className={cn(
                                          'min-w-0 flex-1 truncate font-mono text-[11.5px] font-medium',
                                          file.is_deleted && 'line-through opacity-60',
                                        )}
                                      >
                                        {shortName}
                                      </span>
                                      {file.is_locked && (
                                        <Lock
                                          aria-label="已锁定保护"
                                          className="h-3 w-3 shrink-0 text-[var(--warning)]"
                                        />
                                      )}
                                    </div>

                                    <div className="flex items-center justify-between gap-1 pl-5">
                                      <span
                                        className={cn(
                                          'inline-flex items-center rounded-md px-1.5 py-0.2 text-[9.5px] font-medium leading-tight',
                                          badge.className,
                                        )}
                                      >
                                        {badge.label}
                                      </span>
                                      <span className="font-mono text-[9.5px] text-[var(--text-secondary)]/80">
                                        {file.char_count}字
                                      </span>
                                    </div>
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    );
                  })}

                  {files.length === 0 && (
                    <div className="px-2 py-6 text-center text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      尚无虚拟草稿文件，请在左侧开启阶段 2 生成。
                    </div>
                  )}
                </div>
              </aside>
            )}

            {/* 右侧主审核编辑器 / 开场白管理面板 */}
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
              {isViewingGreetings ? (
                <ArchitectGreetingPanel
                  session={session}
                  isSaving={isUpdatingSession}
                  onPatchGreetings={onPatchGreetings}
                />
              ) : !activeFileMeta ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--text-secondary)]">
                  <FolderTree className="h-7 w-7 opacity-45" />
                  <p className="font-medium text-[var(--text-primary)]">
                    在左侧文件树选择一份草稿文件以预览、编辑或对比差异
                  </p>
                  <p className="max-w-xs leading-relaxed">
                    构建师每次写入或修改草稿时，右侧文件列表与正文会自动实时同步。
                  </p>
                </div>
              ) : (
                <>
                  {/* 文件顶栏：路径 + 徽标 + 三态切换 + 审核确认与保存 */}
                  <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3.5 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="truncate font-mono text-xs font-semibold text-[var(--text-primary)]">
                          {activeFileMeta.rel_path}
                        </span>
                        <span
                          className={cn(
                            'rounded-full px-2 py-0.5 text-[10px] font-medium',
                            currentBadge.className,
                          )}
                        >
                          {currentBadge.label}
                        </span>
                        {isLocked && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-[var(--warning)]/40 bg-[var(--warning-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                            <Lock className="h-2.5 w-2.5" />
                            已锁定保护
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {/* 标记为已确认 / 已确认切换 */}
                        {!isDeleted && (
                          <button
                            type="button"
                            disabled={approveMutation.isPending}
                            onClick={() =>
                              approveMutation.mutate({
                                relPath: activeFileMeta.rel_path,
                                nextStatus:
                                  reviewStatus === 'approved'
                                    ? 'pending'
                                    : 'approved',
                              })
                            }
                            className={cn(
                              'inline-flex items-center gap-1 rounded-xl border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50',
                              reviewStatus === 'approved'
                                ? 'border-[var(--success)]/40 bg-[var(--success-bg)] text-[var(--success)]'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--success)]/45 hover:bg-[var(--success-bg)]/50 hover:text-[var(--success)]',
                            )}
                          >
                            {approveMutation.isPending ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Check className="h-3 w-3" />
                            )}
                            <span>
                              {reviewStatus === 'approved'
                                ? '已确认'
                                : '标记为已确认'}
                            </span>
                          </button>
                        )}

                        {/* 删除 / 恢复待删标记（仅非锁定文件） */}
                        {!isLocked && (
                          <button
                            type="button"
                            disabled={toggleDeleteMutation.isPending}
                            onClick={() =>
                              toggleDeleteMutation.mutate({
                                relPath: activeFileMeta.rel_path,
                                isDeleted: !isDeleted,
                              })
                            }
                            title={
                              isDeleted
                                ? '撤销删除标记，恢复该草稿文件'
                                : '将此文件标记为落盘时删除'
                            }
                            className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--danger)]/40 hover:bg-[var(--danger-bg)]/50 hover:text-[var(--danger)] disabled:opacity-50"
                          >
                            {isDeleted ? (
                              <>
                                <RotateCcw className="h-3 w-3" />
                                <span>恢复</span>
                              </>
                            ) : (
                              <>
                                <Trash2 className="h-3 w-3" />
                                <span className="hidden xl:inline">删</span>
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    </div>

                    {/* 三态模式切换（预览 / 编辑 / 红绿 Diff）与保存按钮 */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
                        {(
                          [
                            { key: 'preview' as const, label: '预览', icon: Eye },
                            {
                              key: 'edit' as const,
                              label: isDirty ? '编辑 *' : '编辑',
                              icon: Edit3,
                            },
                            {
                              key: 'diff' as const,
                              label: '红绿 Diff',
                              icon: GitCompareArrows,
                            },
                          ] as const
                        ).map((tab) => {
                          const Icon = tab.icon;
                          const active = editorMode === tab.key;
                          const disabled =
                            tab.key === 'edit' && (isLocked || isDeleted);
                          return (
                            <button
                              key={tab.key}
                              type="button"
                              disabled={disabled}
                              onClick={() => setEditorMode(tab.key)}
                              title={
                                disabled
                                  ? isLocked
                                    ? '该文件处于锁定保护状态，请先点击下方「解锁编辑」'
                                    : '待删除文件不可编辑，请先恢复'
                                  : undefined
                              }
                              className={cn(
                                'inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                                active
                                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                              )}
                            >
                              <Icon className="h-3 w-3" />
                              <span>{tab.label}</span>
                            </button>
                          );
                        })}
                      </div>

                      {editorMode === 'edit' && !isLocked && !isDeleted && (
                        <div className="flex items-center gap-1.5">
                          {isDirty && (
                            <button
                              type="button"
                              onClick={() => {
                                setEditContent(fileDetail?.draft_content ?? '');
                                setIsDirty(false);
                                setSaveError(null);
                              }}
                              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              撤销修改
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={!isDirty || saveFileMutation.isPending}
                            onClick={() =>
                              saveFileMutation.mutate({
                                relPath: activeFileMeta.rel_path,
                                content: editContent,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-xl bg-[var(--accent)] px-3 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 dark:text-[#131314]"
                          >
                            {saveFileMutation.isPending ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Save className="h-3 w-3" />
                            )}
                            <span>保存草稿</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 锁定保护横幅 */}
                  {isLocked && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--warning)]/35 bg-[var(--warning-bg)]/70 px-3.5 py-2 text-xs text-[var(--warning)]">
                      <div className="flex items-center gap-2">
                        <Lock className="h-3.5 w-3.5 shrink-0" />
                        <span>
                          已锁定保护：二次改造默认禁止改动历史记忆文件，防止破坏长期对话记忆。
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setUnlockConfirmPath(activeFileMeta.rel_path)
                        }
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--warning)]/50 bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                      >
                        <Unlock className="h-3 w-3 text-[var(--warning)]" />
                        <span>解锁编辑</span>
                      </button>
                    </div>
                  )}

                  {/* AI 补充说明 / 摘要横幅 */}
                  {fileSummary && (
                    <div className="flex items-start gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-card)] px-3.5 py-2 text-[11.5px] text-[var(--text-secondary)]">
                      <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                      <span className="leading-relaxed">{fileSummary}</span>
                    </div>
                  )}

                  {/* 前置 VFS 安全扫描 / Schema 校验报错提示 */}
                  {saveError && (
                    <div className="flex items-start gap-2 border-b border-[var(--danger)]/35 bg-[var(--danger-bg)]/75 px-3.5 py-2 text-xs text-[var(--danger)]">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span className="leading-relaxed">{saveError}</span>
                    </div>
                  )}

                  {/* 文件内容区 */}
                  <div className="min-h-0 flex-1 overflow-auto p-3.5 sm:p-4">
                    {isLoadingFile ? (
                      <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--text-secondary)]">
                        <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                        <span>正在读取草稿文件内容…</span>
                      </div>
                    ) : fileLoadError ? (
                      <div className="rounded-xl border border-[var(--danger)]/35 bg-[var(--danger-bg)]/50 p-4 text-xs text-[var(--danger)]">
                        加载文件失败：
                        {fileLoadError instanceof Error
                          ? fileLoadError.message
                          : '未知错误'}
                      </div>
                    ) : editorMode === 'preview' ? (
                      isMarkdownPath(activeFileMeta.rel_path) ? (
                        effectiveDraftContent.trim() ? (
                          <MarkdownBlock
                            content={effectiveDraftContent}
                            className="text-sm"
                          />
                        ) : (
                          <div className="py-10 text-center text-xs text-[var(--text-secondary)]">
                            文件内容为空
                          </div>
                        )
                      ) : (
                        <pre className="overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-words">
                          {effectiveDraftContent || '（文件内容为空）'}
                        </pre>
                      )
                    ) : editorMode === 'edit' ? (
                      <textarea
                        value={editContent}
                        onChange={(e) => {
                          setEditContent(e.target.value);
                          setIsDirty(true);
                          if (saveError) {
                            setSaveError(null);
                          }
                        }}
                        onKeyDown={(e) => {
                          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                            e.preventDefault();
                            if (isDirty && !saveFileMutation.isPending) {
                              saveFileMutation.mutate({
                                relPath: activeFileMeta.rel_path,
                                content: editContent,
                              });
                            }
                          }
                        }}
                        spellCheck={false}
                        className="h-full min-h-[300px] w-full resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    ) : (
                      <TextDiffViewer
                        baseText={hasBaseContent ? fileDetail?.base_content : ''}
                        nextText={isDeleted ? '' : effectiveDraftContent}
                        title={activeFileMeta.rel_path}
                        baseLabel={hasBaseContent ? '原有基准' : '新建空白'}
                        nextLabel={isDeleted ? '标记删除' : '当前草稿'}
                      />
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 底部固定审核与阶段推进 / 落盘操作栏 */}
      <div className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3.5 py-2.5">
        {session.stage === 4 && session.audit && (session.audit.errors.length + session.audit.warnings.length > 0) && (
          <details className="max-h-40 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs">
            <summary className="cursor-pointer font-medium">落盘检查 · {session.audit.errors.length} 项待修复 · {session.audit.warnings.length} 项建议</summary>
            {session.audit.errors.map((item, i) => <p key={i} className="mt-2 whitespace-pre-wrap break-words text-[var(--danger)]">{item}</p>)}
            {session.audit.warnings.map((item, i) => <p key={i} className="mt-2 break-words text-[var(--text-secondary)]">{item}</p>)}
          </details>
        )}
        {/* 阶段 4 状态追踪落盘选项 */}
        {session.stage === 4 && (hasStateSchemaFile || hasSchemaModifiedInRefactor) && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-primary)]">
            {hasStateSchemaFile && (
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={stateEnabled}
                  onChange={(e) => onStateEnabledChange(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                />
                <span>落盘后启用状态追踪（StateAgent）</span>
              </label>
            )}
            {hasSchemaModifiedInRefactor && (
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={resetStateValues}
                  onChange={(e) => onResetStateValuesChange(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                />
                <span>重置已有状态数值</span>
                <span className="text-[11px] text-[var(--text-secondary)]">
                  （默认不勾选，保留已聊出的进度值）
                </span>
              </label>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* 左侧审核统计 */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {pendingAiFiles.length > 0 ? (
              <button
                type="button"
                onClick={handleJumpNextPendingAi}
                title="点击快速定位到下一个待审核的 AI 补充文件"
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--warning)]/45 bg-[var(--warning-bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--warning)] transition-opacity hover:opacity-90"
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {pendingAiFiles.length} 项 AI 补充待审（点击定位）
                </span>
              </button>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--success)]" />
                <span>
                  所有 AI 补充项均已确认 · 共 {activeChangedFilesCount} 处草稿变更
                </span>
              </span>
            )}
          </div>

          {/* 右侧阶段控制 / 最终落盘按钮 */}
          <div className="flex items-center gap-2">
            {session.stage > 1 && (
              <button
                type="button"
                disabled={isStreaming || isUpdatingSession || isCommitting}
                onClick={() =>
                  onMoveStage((session.stage - 1) as ArchitectStage)
                }
                className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>上一阶段</span>
              </button>
            )}

            {session.stage < 4 ? (
              <button
                type="button"
                disabled={isStreaming || isUpdatingSession}
                onClick={() =>
                  onMoveStage((session.stage + 1) as ArchitectStage)
                }
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
              >
                {isUpdatingSession ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : null}
                <span>确认并进入阶段 {session.stage + 1}</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                disabled={isStreaming || isDirty || isCommitting || isUpdatingSession || files.length === 0 ||
                  (session.mode !== 'refactor' && Boolean(session.audit?.errors.length))}
                onClick={onRequestCommit}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-white shadow-xs transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
              >
                {isCommitting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                )}
                <span>
                  {session.mode === 'refactor'
                    ? '应用更新到角色卡'
                    : '正式创建角色卡'}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 锁定文件二次确认解锁弹窗 */}
      <ConfirmDialog
        open={Boolean(unlockConfirmPath)}
        onOpenChange={(open) => {
          if (!open) {
            setUnlockConfirmPath(null);
          }
        }}
        variant="danger"
        title="确认解锁受保护的记忆文件？"
        description={
          unlockConfirmPath
            ? `文件「${unlockConfirmPath}」默认处于锁定保护状态以防止历史对话记忆受损。解锁后，你和构建师均可修改该文件。确定要解锁吗？`
            : undefined
        }
        confirmText="确认解锁"
        cancelText="保持锁定"
        loading={unlockMutation.isPending}
        onConfirm={() => {
          if (unlockConfirmPath) {
            unlockMutation.mutate(unlockConfirmPath);
          }
        }}
      />

      {/* 切换草稿文件存在未保存修改时的防丢稿确认弹窗 */}
      <ConfirmDialog
        open={pendingSelectPath !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingSelectPath(null);
          }
        }}
        variant="danger"
        title="当前文件存在未保存的修改"
        description="切换至其他草稿文件将丢失当前编辑器中的未保存改动，确定放弃并切换吗？"
        confirmText="放弃修改并切换"
        cancelText="继续编辑"
        onConfirm={() => {
          const target = pendingSelectPath || null;
          setPendingSelectPath(null);
          setIsDirty(false);
          setSaveError(null);
          onSelectPath(target);
        }}
      />
    </section>
  );
}
