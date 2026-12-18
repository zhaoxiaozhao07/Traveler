import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  ChevronDown,
  ChevronUp,
  EyeOff,
  PanelRightOpen,
  Sparkles,
} from 'lucide-react';
import { getCardState, queryKeys } from '@/api/endpoints';
import type { CardRecord, StateField, StatePatchRecord } from '@/api/types';
import {
  computeGaugePercent,
  formatNumericValue,
  formatStatePatch,
  formatStateScalar,
  resolveFieldValue,
  resolveNumericFieldValue,
  resolveTagsFieldValue,
  type FormattedPatchInfo,
} from '@/lib/stateFormat';
import { cn } from '@/lib/utils';
import { useStateHighlightStore } from '@/stores/useStateHighlightStore';
import { useUIStore } from '@/stores/useUIStore';

export interface StateBarProps {
  /** 当前活跃角色卡 */
  card: CardRecord;
  className?: string;
}

interface PopoverAnchor {
  field: StateField;
  rawValue: unknown;
  patch: FormattedPatchInfo | null;
  isLiveHighlight: boolean;
  top: number;
  left: number;
}

const POPOVER_MAX_WIDTH = 280;

function getDeltaBadgeToneClass(tone: FormattedPatchInfo['tone'], hidden: boolean): string {
  if (hidden) {
    return 'bg-[var(--director-warn-bg)] text-[var(--director-warn)] border-[color-mix(in_srgb,var(--director-warn)_38%,transparent)]';
  }
  if (tone === 'positive') {
    return 'bg-[var(--success-bg)] text-[var(--success)] border-[color-mix(in_srgb,var(--success)_30%,transparent)]';
  }
  if (tone === 'negative') {
    return 'bg-[var(--danger-bg)] text-[var(--danger)] border-[color-mix(in_srgb,var(--danger)_30%,transparent)]';
  }
  return 'bg-[var(--accent-soft)] text-[var(--accent)] border-[color-mix(in_srgb,var(--accent)_30%,transparent)]';
}

/**
 * 顶部可折叠轻状态条（StateBar）：
 * - 位于 TopBar 下方、消息列表上方；
 * - 仅当卡片开启状态追踪、存在合法 State/schema.json 且包含可见 pinned 字段时渲染；
 * - 紧凑展示 gauge / number / text / tags 四类置顶字段，调试视角下以琥珀色微标呈现隐藏字段；
 * - 收到 state_updated 后触发 3.5 秒高亮动效与变动角标，支持悬停/点击浮层查看变动原因；
 * - 提供快捷按钮一键打开右侧抽屉的只读「状态」页签。
 */
export function StateBar({ card, className }: StateBarProps) {
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const openWorkspaceDrawerTab = useUIStore((s) => s.openWorkspaceDrawerTab);
  const highlightRecord = useStateHighlightStore((s) => s.byCard[card.id]);

  const [collapsed, setCollapsed] = useState(false);
  const [pinnedFieldKey, setPinnedFieldKey] = useState<string | null>(null);
  const [hoveredFieldKey, setHoveredFieldKey] = useState<string | null>(null);
  const [popoverCoords, setPopoverCoords] = useState<{ top: number; left: number } | null>(
    null,
  );

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const capsuleRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const hoverCloseTimerRef = useRef<number | null>(null);

  const stateEnabledByCard = card.state_config?.enabled !== false;

  const { data: stateData } = useQuery({
    queryKey: queryKeys.cardState(card.id, directorDebugMode),
    queryFn: () => getCardState(card.id, directorDebugMode),
    enabled: stateEnabledByCard,
    staleTime: 10_000,
  });

  // 切换卡片或切换折叠状态时清理已打开的浮层
  useEffect(() => {
    setPinnedFieldKey(null);
    setHoveredFieldKey(null);
    setPopoverCoords(null);
  }, [card.id, collapsed, directorDebugMode]);

  useEffect(() => {
    return () => {
      if (hoverCloseTimerRef.current !== null) {
        window.clearTimeout(hoverCloseTimerRef.current);
      }
    };
  }, []);

  // 提取当前视角下可见的置顶字段（非调试视角前端兜底过滤 hidden）
  const pinnedFields = useMemo<StateField[]>(() => {
    if (!stateEnabledByCard || !stateData?.enabled || !stateData.has_schema || !stateData.schema) {
      return [];
    }
    return stateData.schema.fields.filter((field) => {
      if (!field.pinned) {
        return false;
      }
      if (!directorDebugMode && field.hidden) {
        return false;
      }
      return true;
    });
  }, [directorDebugMode, stateData, stateEnabledByCard]);

  // 建立最近一轮持久化 patch 索引（便于随时查看最近变动原因）
  const lastPatchByKey = useMemo(() => {
    const map = new Map<string, StatePatchRecord>();
    const rawPatches = stateData?.current?.last_patches ?? [];
    for (const patch of rawPatches) {
      if (!patch || !patch.key) {
        continue;
      }
      if (!directorDebugMode && patch.hidden) {
        continue;
      }
      map.set(patch.key, patch);
    }
    return map;
  }, [directorDebugMode, stateData?.current?.last_patches]);

  // 解析某字段当前是否处于 3.5s 实时变动高亮窗口内
  const getActiveHighlightPatch = useCallback(
    (field: StateField): StatePatchRecord | null => {
      if (!highlightRecord) {
        return null;
      }
      const liveItem = highlightRecord.byKey[field.key];
      if (liveItem) {
        return liveItem.patch;
      }
      // 导演调试视角下，隐藏字段变动不会直接放进 WS 公开 payload，借助刚重拉的 last_patches 同步高亮
      if (directorDebugMode && field.hidden && highlightRecord.hasHiddenChanges) {
        const persisted = lastPatchByKey.get(field.key);
        if (persisted) {
          const sameTurn =
            highlightRecord.turnIndex === null ||
            stateData?.current?.last_turn_index === highlightRecord.turnIndex;
          if (sameTurn) {
            return persisted;
          }
        }
      }
      return null;
    },
    [directorDebugMode, highlightRecord, lastPatchByKey, stateData?.current?.last_turn_index],
  );

  // 折叠态中需要顺带提示的实时变动微标列表
  const liveChangeBadges = useMemo(() => {
    const items: FormattedPatchInfo[] = [];
    for (const field of pinnedFields) {
      const patch = getActiveHighlightPatch(field);
      if (patch) {
        items.push(formatStatePatch(patch, field.label));
      }
    }
    return items;
  }, [getActiveHighlightPatch, pinnedFields]);

  const activePopoverKey = pinnedFieldKey ?? hoveredFieldKey;

  const computeAnchorCoords = useCallback((el: HTMLButtonElement | null) => {
    if (!el || typeof window === 'undefined') {
      return null;
    }
    const rect = el.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const clampedLeft = Math.max(
      12,
      Math.min(rect.left, viewportWidth - POPOVER_MAX_WIDTH - 12),
    );
    const top = rect.bottom + 6;
    return { top, left: clampedLeft };
  }, []);

  // 点击外部或按 ESC 关闭已固定的原因浮层
  useEffect(() => {
    if (!pinnedFieldKey) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      if (popoverRef.current?.contains(target)) {
        return;
      }
      const triggerEl = capsuleRefs.current[pinnedFieldKey];
      if (triggerEl?.contains(target)) {
        return;
      }
      setPinnedFieldKey(null);
      setHoveredFieldKey(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPinnedFieldKey(null);
        setHoveredFieldKey(null);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [pinnedFieldKey]);

  // 窗口尺寸变化时同步浮层坐标
  useEffect(() => {
    if (!activePopoverKey) {
      return;
    }
    const updatePosition = () => {
      const coords = computeAnchorCoords(capsuleRefs.current[activePopoverKey] ?? null);
      if (coords) {
        setPopoverCoords(coords);
      }
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => {
      window.removeEventListener('resize', updatePosition);
    };
  }, [activePopoverKey, computeAnchorCoords]);

  const cancelHoverClose = () => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  };

  const scheduleHoverClose = () => {
    cancelHoverClose();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setHoveredFieldKey(null);
    }, 120);
  };

  const handleCapsuleMouseEnter = (fieldKey: string) => {
    cancelHoverClose();
    if (pinnedFieldKey && pinnedFieldKey !== fieldKey) {
      return;
    }
    setHoveredFieldKey(fieldKey);
    const coords = computeAnchorCoords(capsuleRefs.current[fieldKey] ?? null);
    if (coords) {
      setPopoverCoords(coords);
    }
  };

  const handleCapsuleClick = (
    fieldKey: string,
    event: ReactMouseEvent<HTMLButtonElement>,
  ) => {
    event.stopPropagation();
    cancelHoverClose();
    if (pinnedFieldKey === fieldKey) {
      setPinnedFieldKey(null);
      setHoveredFieldKey(null);
      return;
    }
    setPinnedFieldKey(fieldKey);
    const coords = computeAnchorCoords(capsuleRefs.current[fieldKey] ?? null);
    if (coords) {
      setPopoverCoords(coords);
    }
  };

  // 构建当前需要渲染的浮层数据
  const activePopover = useMemo<PopoverAnchor | null>(() => {
    if (!activePopoverKey || !popoverCoords) {
      return null;
    }
    const field = pinnedFields.find((item) => item.key === activePopoverKey);
    if (!field) {
      return null;
    }
    const activePatch = getActiveHighlightPatch(field);
    const fallbackPatch = lastPatchByKey.get(field.key) ?? null;
    const chosenPatch = activePatch ?? fallbackPatch;
    const formattedPatch = chosenPatch
      ? formatStatePatch(chosenPatch, field.label)
      : null;

    return {
      field,
      rawValue: resolveFieldValue(field, stateData?.current?.values),
      patch: formattedPatch,
      isLiveHighlight: Boolean(activePatch),
      top: popoverCoords.top,
      left: popoverCoords.left,
    };
  }, [
    activePopoverKey,
    getActiveHighlightPatch,
    lastPatchByKey,
    pinnedFields,
    popoverCoords,
    stateData?.current?.values,
  ]);

  if (pinnedFields.length === 0) {
    return null;
  }

  const values = stateData?.current?.values;
  const totalVisibleFieldCount = (stateData?.schema?.fields ?? []).filter(
    (f) => directorDebugMode || !f.hidden,
  ).length;

  return (
    <div
      aria-label="角色当前状态条"
      className={cn(
        'shrink-0 border-b border-[var(--border-subtle)]/75 bg-[var(--bg-surface-subtle)]/70 backdrop-blur-xs',
        className,
      )}
    >
      <div className="mx-auto w-full max-w-[820px] px-4 sm:px-6">
        {collapsed ? (
          /* 折叠态：单行极薄提示条 */
          <div className="flex min-h-[34px] items-center justify-between gap-2 py-1">
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={() => setCollapsed(false)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Activity className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>状态栏（{pinnedFields.length} 项置顶）</span>
                <ChevronDown className="h-3.5 w-3.5" />
              </button>

              {liveChangeBadges.length > 0 && (
                <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
                  {liveChangeBadges.slice(0, 3).map((item) => (
                    <span
                      key={item.key}
                      className={cn(
                        'animate-badge-pop inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium',
                        getDeltaBadgeToneClass(item.tone, item.hidden),
                      )}
                    >
                      <span className="max-w-[64px] truncate">{item.label}</span>
                      <span className="font-mono">{item.deltaText}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => openWorkspaceDrawerTab('state')}
              title="在右侧抽屉查看完整状态面板"
              className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent)]"
            >
              <PanelRightOpen className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">全部状态</span>
            </button>
          </div>
        ) : (
          /* 展开态：紧凑胶囊区 + 快捷工具钮 */
          <div className="flex items-start justify-between gap-2 py-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              {pinnedFields.map((field) => {
                const isHidden = Boolean(field.hidden);
                const activePatch = getActiveHighlightPatch(field);
                const lastPatch = lastPatchByKey.get(field.key) ?? null;
                const formattedActivePatch = activePatch
                  ? formatStatePatch(activePatch, field.label)
                  : null;
                const isHighlighted = Boolean(formattedActivePatch);
                const isPopoverOpen = activePopoverKey === field.key;

                const capsuleBaseClass = cn(
                  'group relative inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-xl border px-2.5 py-1 text-left transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40',
                  isHidden
                    ? 'border-[color-mix(in_srgb,var(--director-warn)_42%,var(--border-subtle))] bg-[color-mix(in_srgb,var(--director-warn-bg)_45%,var(--bg-surface))]'
                    : isHighlighted
                      ? 'border-[color-mix(in_srgb,var(--accent)_55%,var(--border-subtle))] bg-[var(--bg-surface)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[color-mix(in_srgb,var(--accent)_35%,var(--border-subtle))] hover:bg-[var(--bg-hover)]/40',
                  isHighlighted && 'animate-state-flash',
                  isPopoverOpen &&
                    'ring-1 ring-[color-mix(in_srgb,var(--accent)_40%,transparent)]',
                );

                if (field.type === 'gauge') {
                  const numVal = resolveNumericFieldValue(field, values);
                  const minVal = field.min ?? 0;
                  const maxVal = field.max ?? 100;
                  const percent = computeGaugePercent(numVal, minVal, maxVal);

                  return (
                    <button
                      key={field.key}
                      ref={(el) => {
                        capsuleRefs.current[field.key] = el;
                      }}
                      type="button"
                      onMouseEnter={() => handleCapsuleMouseEnter(field.key)}
                      onMouseLeave={scheduleHoverClose}
                      onClick={(e) => handleCapsuleClick(field.key, e)}
                      aria-expanded={isPopoverOpen}
                      className={cn(capsuleBaseClass, 'flex-col items-stretch gap-1 py-1.5')}
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px] leading-none">
                        <span className="inline-flex items-center gap-1 font-medium text-[var(--text-secondary)]">
                          <span>{field.label}</span>
                          {isHidden && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-[var(--director-warn-bg)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--director-warn)]">
                              <EyeOff className="h-2.5 w-2.5" />
                              隐藏
                            </span>
                          )}
                        </span>
                        <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                          <span>
                            {formatNumericValue(numVal)}
                            <span className="font-normal text-[var(--text-secondary)]">
                              /{formatNumericValue(maxVal)}
                            </span>
                          </span>
                          {formattedActivePatch && (
                            <span
                              className={cn(
                                'animate-badge-pop inline-flex items-center rounded-full border px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none',
                                getDeltaBadgeToneClass(
                                  formattedActivePatch.tone,
                                  formattedActivePatch.hidden,
                                ),
                              )}
                            >
                              {formattedActivePatch.deltaText}
                            </span>
                          )}
                        </span>
                      </div>
                      <div className="h-1 w-full min-w-[92px] overflow-hidden rounded-full bg-[var(--bg-surface-subtle)]">
                        <div
                          className={cn(
                            'h-full rounded-full transition-[width] duration-500 ease-out',
                            isHidden ? 'bg-[var(--director-warn)]' : 'bg-[var(--accent)]',
                          )}
                          style={{ width: `${percent}%` }}
                        />
                      </div>
                    </button>
                  );
                }

                if (field.type === 'number') {
                  const numVal = resolveNumericFieldValue(field, values);
                  return (
                    <button
                      key={field.key}
                      ref={(el) => {
                        capsuleRefs.current[field.key] = el;
                      }}
                      type="button"
                      onMouseEnter={() => handleCapsuleMouseEnter(field.key)}
                      onMouseLeave={scheduleHoverClose}
                      onClick={(e) => handleCapsuleClick(field.key, e)}
                      aria-expanded={isPopoverOpen}
                      className={capsuleBaseClass}
                    >
                      <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                        {field.label}
                      </span>
                      {isHidden && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-[var(--director-warn-bg)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--director-warn)]">
                          <EyeOff className="h-2.5 w-2.5" />
                          隐藏
                        </span>
                      )}
                      <span className="font-mono text-xs font-semibold text-[var(--text-primary)]">
                        {formatNumericValue(numVal)}
                      </span>
                      {formattedActivePatch && (
                        <span
                          className={cn(
                            'animate-badge-pop inline-flex items-center rounded-full border px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none',
                            getDeltaBadgeToneClass(
                              formattedActivePatch.tone,
                              formattedActivePatch.hidden,
                            ),
                          )}
                        >
                          {formattedActivePatch.deltaText}
                        </span>
                      )}
                    </button>
                  );
                }

                if (field.type === 'tags') {
                  const tags = resolveTagsFieldValue(field, values);
                  const visibleTags = tags.slice(0, 3);
                  const hiddenCount = Math.max(0, tags.length - visibleTags.length);

                  return (
                    <button
                      key={field.key}
                      ref={(el) => {
                        capsuleRefs.current[field.key] = el;
                      }}
                      type="button"
                      onMouseEnter={() => handleCapsuleMouseEnter(field.key)}
                      onMouseLeave={scheduleHoverClose}
                      onClick={(e) => handleCapsuleClick(field.key, e)}
                      aria-expanded={isPopoverOpen}
                      className={capsuleBaseClass}
                    >
                      <span className="shrink-0 text-[11px] font-medium text-[var(--text-secondary)]">
                        {field.label}
                      </span>
                      {isHidden && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[var(--director-warn-bg)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--director-warn)]">
                          <EyeOff className="h-2.5 w-2.5" />
                          隐藏
                        </span>
                      )}
                      {visibleTags.length === 0 ? (
                        <span className="text-[11px] text-[var(--text-secondary)]/70">
                          无
                        </span>
                      ) : (
                        <span className="flex flex-wrap items-center gap-1">
                          {visibleTags.map((tag) => (
                            <span
                              key={tag}
                              className="max-w-[96px] truncate rounded-md bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)]"
                            >
                              {tag}
                            </span>
                          ))}
                          {hiddenCount > 0 && (
                            <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                              +{hiddenCount}
                            </span>
                          )}
                        </span>
                      )}
                      {formattedActivePatch && (
                        <span
                          className={cn(
                            'animate-badge-pop inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-[10px] font-semibold leading-none',
                            getDeltaBadgeToneClass(
                              formattedActivePatch.tone,
                              formattedActivePatch.hidden,
                            ),
                          )}
                        >
                          {formattedActivePatch.deltaText}
                        </span>
                      )}
                    </button>
                  );
                }

                // text 字段
                const textVal = formatStateScalar(resolveFieldValue(field, values));
                return (
                  <button
                    key={field.key}
                    ref={(el) => {
                      capsuleRefs.current[field.key] = el;
                    }}
                    type="button"
                    onMouseEnter={() => handleCapsuleMouseEnter(field.key)}
                    onMouseLeave={scheduleHoverClose}
                    onClick={(e) => handleCapsuleClick(field.key, e)}
                    aria-expanded={isPopoverOpen}
                    className={capsuleBaseClass}
                  >
                    <span className="shrink-0 text-[11px] font-medium text-[var(--text-secondary)]">
                      {field.label}
                    </span>
                    {isHidden && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[var(--director-warn-bg)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--director-warn)]">
                        <EyeOff className="h-2.5 w-2.5" />
                        隐藏
                      </span>
                    )}
                    <span className="max-w-[150px] truncate text-xs font-medium text-[var(--text-primary)]">
                      {textVal}
                    </span>
                    {formattedActivePatch ? (
                      <span
                        className={cn(
                          'animate-badge-pop inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-[10px] font-semibold leading-none',
                          getDeltaBadgeToneClass(
                            formattedActivePatch.tone,
                            formattedActivePatch.hidden,
                          ),
                        )}
                      >
                        已更新
                      </span>
                    ) : lastPatch?.reason ? (
                      <Sparkles className="h-2.5 w-2.5 shrink-0 text-[var(--text-secondary)]/55" />
                    ) : null}
                  </button>
                );
              })}
            </div>

            {/* 右侧快捷操作区：全部状态 + 折叠状态条 */}
            <div className="flex shrink-0 items-center gap-1 pt-0.5">
              <button
                type="button"
                onClick={() => openWorkspaceDrawerTab('state')}
                title={`打开右侧状态面板（共 ${totalVisibleFieldCount} 项状态）`}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent)]"
              >
                <PanelRightOpen className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">全部状态</span>
              </button>
              <button
                type="button"
                onClick={() => setCollapsed(true)}
                aria-label="折叠状态条"
                title="折叠状态条"
                className="rounded-lg p-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ChevronUp className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 悬停 / 点击详情 Popover（Portal 渲染避免被父级容器裁切） */}
      {activePopover &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={`${activePopover.field.label} 状态详情`}
            onMouseEnter={cancelHoverClose}
            onMouseLeave={scheduleHoverClose}
            style={{
              top: `${activePopover.top}px`,
              left: `${activePopover.left}px`,
              maxWidth: `${POPOVER_MAX_WIDTH}px`,
            }}
            className="fixed z-50 w-max min-w-[210px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs shadow-[var(--shadow-floating)]"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-semibold text-[var(--text-primary)]">
                  {activePopover.field.label}
                </span>
                {activePopover.field.hidden && (
                  <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[var(--director-warn-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--director-warn)]">
                    <EyeOff className="h-2.5 w-2.5" />
                    隐藏
                  </span>
                )}
              </div>
              {activePopover.patch && (
                <span
                  className={cn(
                    'inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 font-mono text-[10px] font-semibold',
                    getDeltaBadgeToneClass(
                      activePopover.patch.tone,
                      activePopover.patch.hidden,
                    ),
                  )}
                >
                  {activePopover.patch.deltaText}
                </span>
              )}
            </div>

            <div className="mt-1.5 break-words text-[11.5px] leading-relaxed text-[var(--text-primary)]">
              <span className="text-[var(--text-secondary)]">当前值：</span>
              {activePopover.field.type === 'gauge' ? (
                <span className="font-mono font-medium">
                  {formatNumericValue(
                    resolveNumericFieldValue(activePopover.field, values),
                  )}{' '}
                  / {formatNumericValue(activePopover.field.max ?? 100)}
                  {activePopover.field.min !== null &&
                  activePopover.field.min !== undefined &&
                  activePopover.field.min !== 0
                    ? `（下限 ${formatNumericValue(activePopover.field.min)}）`
                    : ''}
                </span>
              ) : (
                <span className="font-medium">
                  {formatStateScalar(activePopover.rawValue)}
                </span>
              )}
            </div>

            {activePopover.patch && (
              <div className="mt-2 rounded-lg border border-[var(--border-subtle)]/80 bg-[var(--bg-surface-subtle)] p-2">
                <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-secondary)]">
                  <span>
                    {activePopover.isLiveHighlight ? '刚刚变动' : '最近变动'}
                  </span>
                  {activePopover.patch.transitionText && (
                    <span className="font-mono text-[var(--text-primary)]">
                      {activePopover.patch.transitionText}
                    </span>
                  )}
                </div>
                {activePopover.patch.reason ? (
                  <p className="mt-1 break-words text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                    {activePopover.patch.reason}
                  </p>
                ) : (
                  <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                    无附加变动说明
                  </p>
                )}
              </div>
            )}

            {directorDebugMode && activePopover.field.visible_to_main === false && (
              <div className="mt-2 text-[10.5px] text-[var(--director-warn)]">
                仅导演可见（不注入主演员上下文）
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
