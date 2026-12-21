import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Circle,
  Edit3,
  Eye,
  GitCompareArrows,
  Loader2,
  MessageSquareOff,
  MessageSquareQuote,
  Plus,
  Save,
  Sparkles,
} from 'lucide-react';
import type { ArchitectGreetingItem, ArchitectSession } from '@/api/types';
import { MarkdownBlock } from '@/components/chat/MarkdownBlock';
import { cn } from '@/lib/utils';
import { TextDiffViewer } from './TextDiffViewer';

export interface ArchitectGreetingPanelProps {
  session: ArchitectSession;
  isSaving: boolean;
  onPatchGreetings: (payload: {
    greetings?: ArchitectGreetingItem[];
    selected_greeting: string | null;
    selected_greeting_index: number | null;
  }) => Promise<void>;
}

type GreetingViewMode = 'preview' | 'edit' | 'diff';

/**
 * 构建师开场白专属管理面板：
 * - 展示全部候选开场白（主开场白 + 备用开场白），支持选择默认开场白或留空等待用户先开口；
 * - 支持查看「清洗后预览 / 手动编辑 / 清洗前后红绿 Diff 对比」；
 * - 支持新建自定义开场白。
 */
export function ArchitectGreetingPanel({
  session,
  isSaving,
  onPatchGreetings,
}: ArchitectGreetingPanelProps) {
  const greetings = session.greetings ?? [];

  const [activeIndex, setActiveIndex] = useState<number>(() => {
    if (
      session.selected_greeting_index !== null &&
      session.selected_greeting_index !== undefined &&
      greetings.some((g) => g.index === session.selected_greeting_index)
    ) {
      return session.selected_greeting_index;
    }
    return greetings[0]?.index ?? 0;
  });

  const [viewMode, setViewMode] = useState<GreetingViewMode>('preview');
  const [editBuffer, setEditBuffer] = useState<string>('');
  const [editDirty, setEditDirty] = useState<boolean>(false);
  const [editRevision, setEditRevision] = useState(session.revision);
  const stale = editDirty && editRevision !== session.revision;

  const activeItem = useMemo(
    () => greetings.find((item) => item.index === activeIndex) ?? greetings[0] ?? null,
    [activeIndex, greetings],
  );

  // 当切换条目或外部会话更新且未脏编辑时，同步本地编辑缓冲
  useEffect(() => {
    if (!activeItem) {
      setEditBuffer('');
      setEditDirty(false);
      return;
    }
    if (!editDirty) {
      setEditBuffer(activeItem.cleaned_text);
      setEditRevision(session.revision);
    }
  }, [activeItem, editDirty, session.revision]);

  // 当前活动项被删或变更时自动回落到第一项
  useEffect(() => {
    if (
      greetings.length > 0 &&
      !greetings.some((item) => item.index === activeIndex)
    ) {
      setActiveIndex(greetings[0].index);
      setEditDirty(false);
    }
  }, [activeIndex, greetings]);

  const isSelectedEmpty =
    session.selected_greeting === null &&
    session.selected_greeting_index === null;

  const handleSelectDefault = async (item: ArchitectGreetingItem) => {
    await onPatchGreetings({
      selected_greeting: item.cleaned_text,
      selected_greeting_index: item.index,
    });
  };

  const handleClearDefault = async () => {
    await onPatchGreetings({
      selected_greeting: null,
      selected_greeting_index: null,
    });
  };

  const handleSaveEdit = async () => {
    if (!activeItem) {
      return;
    }
    const nextGreetings = greetings.map((item) =>
      item.index === activeItem.index
        ? {
            ...item,
            cleaned_text: editBuffer,
            was_cleaned: item.raw_text !== editBuffer,
          }
        : item,
    );
    const isCurrentDefault = session.selected_greeting_index === activeItem.index;
    await onPatchGreetings({
      greetings: nextGreetings,
      selected_greeting: isCurrentDefault ? editBuffer : session.selected_greeting,
      selected_greeting_index: session.selected_greeting_index,
    });
    setEditDirty(false);
  };

  const handleAddGreeting = async () => {
    const nextIdx =
      greetings.length > 0
        ? Math.max(...greetings.map((g) => g.index)) + 1
        : 0;
    const newItem: ArchitectGreetingItem = {
      index: nextIdx,
      label: nextIdx === 0 ? '主开场白' : `备用开场白 #${nextIdx}`,
      raw_text: '',
      cleaned_text: '',
      was_cleaned: false,
      strip_notes: [],
    };
    const nextList = [...greetings, newItem];
    await onPatchGreetings({
      greetings: nextList,
      selected_greeting:
        session.selected_greeting_index === null
          ? newItem.cleaned_text
          : session.selected_greeting,
      selected_greeting_index:
        session.selected_greeting_index === null
          ? newItem.index
          : session.selected_greeting_index,
    });
    setActiveIndex(nextIdx);
    setEditBuffer('');
    setEditDirty(false);
    setViewMode('edit');
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-surface)]">
      {/* 顶部标题与默认开场白控制 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <MessageSquareQuote className="h-4 w-4 text-[var(--accent)]" />
          <div>
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              开场白管理（共 {greetings.length} 条）
            </div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              勾选一条作为新建角色卡的首轮默认开场白，或留空等待用户先开口。
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={isSaving}
            onClick={() => void handleClearDefault()}
            className={cn(
              'inline-flex items-center gap-1 rounded-xl border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50',
              isSelectedEmpty
                ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            )}
          >
            <MessageSquareOff className="h-3.5 w-3.5" />
            <span>留空不设默认</span>
          </button>

          <button
            type="button"
            disabled={isSaving}
            onClick={() => void handleAddGreeting()}
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新增开场白</span>
          </button>
        </div>
      </div>

      {greetings.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center text-xs text-[var(--text-secondary)]">
          <MessageSquareQuote className="h-7 w-7 opacity-45" />
          <p className="font-medium text-[var(--text-primary)]">暂无候选开场白</p>
          <p className="max-w-xs leading-relaxed">
            可让构建师在阶段 2 撰写并净化开场白，或点击右上角「新增开场白」手工编写。
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* 候选开场白列表条 */}
          <div className="flex shrink-0 gap-1.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2">
            {greetings.map((item) => {
              const isViewing = activeItem?.index === item.index;
              const isDefault = session.selected_greeting_index === item.index;

              return (
                <div
                  key={item.index}
                  className={cn(
                    'flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs transition-colors',
                    isViewing
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)]/40 text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                  )}
                >
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => void handleSelectDefault(item)}
                    title={isDefault ? '当前默认开场白' : '设为默认开场白'}
                    className="shrink-0 text-[var(--accent)] transition-opacity hover:opacity-80 disabled:opacity-50"
                  >
                    {isDefault ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-[var(--success)]" />
                    ) : (
                      <Circle className="h-3.5 w-3.5 text-[var(--text-secondary)]/60" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setActiveIndex(item.index);
                      setEditBuffer(item.cleaned_text);
                      setEditDirty(false);
                    }}
                    className="flex items-center gap-1.5 text-left font-medium"
                  >
                    <span>{item.label || `开场白 #${item.index + 1}`}</span>
                    {item.was_cleaned && (
                      <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                        已清洗
                      </span>
                    )}
                    {isDefault && (
                      <span className="rounded bg-[var(--success-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--success)]">
                        默认
                      </span>
                    )}
                  </button>
                </div>
              );
            })}
          </div>

          {/* 选中开场白操作栏 */}
          {activeItem && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2">
                <div className="flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-0.5">
                  {(
                    [
                      { key: 'preview', label: '清洗后预览', icon: Eye },
                      { key: 'edit', label: '手动编辑', icon: Edit3 },
                      { key: 'diff', label: '清洗前后 Diff', icon: GitCompareArrows },
                    ] as const
                  ).map((tab) => {
                    const Icon = tab.icon;
                    const active = viewMode === tab.key;
                    return (
                      <button
                        key={tab.key}
                        type="button"
                        onClick={() => setViewMode(tab.key)}
                        className={cn(
                          'inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors',
                          active
                            ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <Icon className="h-3 w-3" />
                        <span>{tab.label}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-1.5">
                  {session.selected_greeting_index !== activeItem.index && (
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() => void handleSelectDefault(activeItem)}
                      className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5 text-[var(--success)]" />
                      <span>设为默认开场白</span>
                    </button>
                  )}

                  {viewMode === 'edit' && (
                    <button
                      type="button"
                      disabled={isSaving || !editDirty || stale}
                      onClick={() => void handleSaveEdit()}
                      className="inline-flex items-center gap-1 rounded-xl bg-[var(--accent)] px-3 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 dark:text-[#131314]"
                    >
                      {isSaving ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Save className="h-3 w-3" />
                      )}
                      <span>{stale ? '版本已变，请复制后重新打开' : '保存修改'}</span>
                    </button>
                  )}
                </div>
              </div>

              {/* 清洗说明横幅 */}
              {activeItem.strip_notes && activeItem.strip_notes.length > 0 && (
                <div className="flex items-start gap-2 border-b border-[var(--border-subtle)] bg-sky-500/8 px-3.5 py-2 text-[11.5px] text-sky-800 dark:bg-sky-500/12 dark:text-sky-200">
                  <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <div className="min-w-0 leading-relaxed">
                    <span className="font-semibold">已清洗项：</span>
                    {activeItem.strip_notes.join('；')}
                  </div>
                </div>
              )}

              {/* 开场白正文展示 / 编辑 / 红绿 Diff */}
              <div className="min-h-0 flex-1 overflow-auto p-4">
                {viewMode === 'preview' && (
                  activeItem.cleaned_text.trim() ? (
                    <MarkdownBlock
                      content={activeItem.cleaned_text}
                      className="text-sm"
                    />
                  ) : (
                    <div className="py-10 text-center text-xs text-[var(--text-secondary)]">
                      该条开场白当前内容为空，可切换至「手动编辑」输入文本。
                    </div>
                  )
                )}

                {viewMode === 'edit' && (
                  <textarea
                    value={editBuffer}
                    onChange={(e) => {
                      setEditBuffer(e.target.value);
                      setEditDirty(true);
                    }}
                    placeholder="输入清洗后的干净开场白正文（严禁包含旧版 HTML / CSS 状态栏代码）…"
                    className="h-full min-h-[260px] w-full resize-none rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 font-mono text-[13px] leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                )}

                {viewMode === 'diff' && (
                  <TextDiffViewer
                    baseText={activeItem.raw_text}
                    nextText={editDirty ? editBuffer : activeItem.cleaned_text}
                    title={activeItem.label || `开场白 #${activeItem.index + 1}`}
                    baseLabel="原卡原文"
                    nextLabel="清洗后文本"
                  />
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
