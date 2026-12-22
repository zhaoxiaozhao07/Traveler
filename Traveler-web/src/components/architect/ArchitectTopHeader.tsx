import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  Cpu,
  Plus,
  Settings,
  Trash2,
  UserRound,
} from 'lucide-react';
import {
  getModelSlots,
  listModels,
  listProviders,
  queryKeys,
} from '@/api/endpoints';
import {
  GLOBAL_SCOPE_ID,
  type ArchitectSession,
  type ArchitectStage,
  type CardRecord,
  type ModelRecord,
  type ProviderSafeRecord,
} from '@/api/types';
import { cn, formatTokenCount } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { ArchitectAvatarPreview } from './ArchitectAvatarPreview';
import {
  ARCHITECT_MODE_META,
  ARCHITECT_STAGES,
  resolveSessionDisplayName,
} from './architectUtils';

export interface ArchitectTopHeaderProps {
  session: ArchitectSession;
  targetCard: CardRecord | null;
  avatarVersion: number;
  isUpdatingSession: boolean;
  isUploadingAvatar: boolean;
  isStreaming: boolean;
  onSelectStage: (stage: ArchitectStage) => void;
  onSelectModel: (modelId: string | null) => void;
  onChangePlayerName: (playerName: string | null) => void;
  onUploadAvatar: (file: File) => void;
  onOpenLauncher: () => void;
  onRequestDiscard: () => void;
}

/**
 * 构建师工作台顶部状态与阶段栏：
 * - 四阶段可交互 Stepper（1. 蓝图诊断 -> 2. 核心与状态 -> 3. 世界书分层 -> 4. 审核落盘）；
 * - 候选头像预览与手工替换、模型分组快切下拉（未配全局 architect 槽位时给出引导）、新建任务与放弃草稿。
 */
export function ArchitectTopHeader({
  session,
  targetCard,
  avatarVersion,
  isUpdatingSession,
  isUploadingAvatar,
  isStreaming,
  onSelectStage,
  onSelectModel,
  onChangePlayerName,
  onUploadAvatar,
  onOpenLauncher,
  onRequestDiscard,
}: ArchitectTopHeaderProps) {
  const openGlobalSettings = useUIStore((s) => s.openGlobalSettings);
  const [playerNameDraft, setPlayerNameDraft] = useState(session.player_name ?? '');

  useEffect(() => {
    setPlayerNameDraft(session.player_name ?? '');
  }, [session.id, session.player_name]);

  const commitPlayerName = () => {
    const trimmed = playerNameDraft.trim();
    const current = (session.player_name ?? '').trim();
    if (trimmed !== current) {
      onChangePlayerName(trimmed || null);
    }
  };

  const { data: providers = [] } = useQuery({
    queryKey: queryKeys.providers,
    queryFn: listProviders,
    staleTime: 30_000,
  });

  const { data: models = [] } = useQuery({
    queryKey: queryKeys.models(),
    queryFn: () => listModels(),
    staleTime: 30_000,
  });

  const { data: globalSlots = [] } = useQuery({
    queryKey: queryKeys.modelSlots(GLOBAL_SCOPE_ID),
    queryFn: () => getModelSlots(GLOBAL_SCOPE_ID),
    staleTime: 20_000,
  });

  const providerMap = useMemo(() => {
    const map = new Map<string, ProviderSafeRecord>();
    for (const p of providers) {
      map.set(p.id, p);
    }
    return map;
  }, [providers]);

  const groupedModels = useMemo(() => {
    const map = new Map<
      string,
      { providerId: string; label: string; enabled: boolean; items: ModelRecord[] }
    >();
    for (const model of models) {
      const provider = providerMap.get(model.provider_id);
      const enabled = provider ? provider.enabled : true;
      const baseLabel = provider ? provider.display_name : model.provider_id;
      const existing = map.get(model.provider_id);
      if (existing) {
        existing.items.push(model);
      } else {
        map.set(model.provider_id, {
          providerId: model.provider_id,
          label: enabled ? baseLabel : `${baseLabel}（已停用）`,
          enabled,
          items: [model],
        });
      }
    }
    return Array.from(map.values());
  }, [models, providerMap]);

  const globalArchitectSlot = useMemo(
    () => globalSlots.find((slot) => slot.slot_name === 'architect') ?? null,
    [globalSlots],
  );

  const globalArchitectModelId = globalArchitectSlot?.model_id || null;
  const hasEffectiveModel = Boolean(session.model_id || globalArchitectModelId);

  const displayName = resolveSessionDisplayName(session, targetCard?.name);
  const modeMeta = ARCHITECT_MODE_META[session.mode];

  return (
    <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      {/* 第一行：角色草稿标识 + 头像替换 + 模型快切 + 操作按钮 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-3 py-2 sm:px-4">
        {/* 左侧：头像与草稿身份 */}
        <div className="flex min-w-0 items-center gap-2.5">
          <ArchitectAvatarPreview
            hasAvatar={session.has_avatar}
            avatarVersion={`${session.updated_at}-${avatarVersion}`}
            fallbackMediaId={targetCard?.avatar_media_id}
            displayName={displayName}
            uploading={isUploadingAvatar}
            onUploadFile={onUploadAvatar}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                {displayName}
              </span>
              <span className="shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                {modeMeta.shortLabel}
              </span>
              {session.status === 'committed' && !session.has_dirty_changes && (
                <span className="hidden shrink-0 rounded-full bg-[var(--success-bg)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--success)] sm:inline-flex">
                  已落盘
                </span>
              )}
              {session.has_dirty_changes && (
                <span className="hidden shrink-0 rounded-full bg-[var(--warning-bg)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--warning)] sm:inline-flex">
                  未落盘改动
                </span>
              )}
            </div>
          </div>
        </div>

        {/* 右侧：{{user}} 玩家姓名 + 模型快切下拉 + 新建 + 放弃草稿 */}
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          {/* {{user}} 玩家姓名快速编辑 */}
          <div
            title="角色卡中的 {{user}} 玩家姓名（回车或失焦自动同步至 card.yaml）"
            className="flex items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-1 focus-within:border-[var(--accent)]"
          >
            <UserRound className="mr-1.5 h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
            <span className="mr-1 hidden font-mono text-[10.5px] text-[var(--text-secondary)] sm:inline">
              {'{{user}}'}
            </span>
            <input
              type="text"
              aria-label="构建师 {{user}} 玩家姓名"
              value={playerNameDraft}
              disabled={isUpdatingSession || isStreaming}
              onChange={(e) => setPlayerNameDraft(e.target.value)}
              onBlur={commitPlayerName}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.currentTarget.blur();
                }
              }}
              placeholder="玩家姓名"
              maxLength={64}
              className="w-24 bg-transparent text-xs font-medium text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)]/65 disabled:opacity-60 sm:w-28"
            />
          </div>

          {/* 构建师模型快切 */}
          <div className="flex items-center gap-1.5">
            <div
              className={cn(
                'relative flex items-center rounded-xl border bg-[var(--bg-surface-subtle)] transition-colors',
                hasEffectiveModel
                  ? 'border-[var(--border-subtle)] focus-within:border-[var(--accent)]'
                  : 'border-[var(--warning)]/60 bg-[var(--warning-bg)]/45',
              )}
            >
              <Cpu
                className={cn(
                  'pointer-events-none ml-2.5 h-3.5 w-3.5 shrink-0',
                  hasEffectiveModel ? 'text-[var(--accent)]' : 'text-[var(--warning)]',
                )}
              />
              <select
                aria-label="选择角色卡构建师模型"
                value={session.model_id ?? ''}
                disabled={isUpdatingSession || isStreaming}
                onChange={(e) => {
                  const val = e.target.value.trim();
                  onSelectModel(val ? val : null);
                }}
                className="max-w-[180px] cursor-pointer truncate bg-transparent py-1.5 pl-1.5 pr-2.5 text-xs font-medium text-[var(--text-primary)] outline-none disabled:cursor-not-allowed disabled:opacity-60 sm:max-w-[230px]"
              >
                <option value="">
                  {globalArchitectModelId
                    ? `跟随全局槽位（${globalArchitectModelId}）`
                    : '未选模型（全局 architect 槽位为空）'}
                </option>
                {groupedModels.map((group) => (
                  <optgroup key={group.providerId} label={group.label}>
                    {group.items.map((model) => (
                      <option
                        key={model.id}
                        value={model.id}
                        disabled={!group.enabled}
                      >
                        {model.model_name}（{formatTokenCount(model.context_window)}
                        {model.supports_reasoning ? ' · 推理' : ''}）
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </div>

            {!hasEffectiveModel && (
              <button
                type="button"
                onClick={() => openGlobalSettings('slots')}
                title="尚未配置全局 architect 槽位且当前未指定模型，点击前往全局模型槽位设置"
                className="inline-flex items-center gap-1 rounded-xl border border-[var(--warning)]/45 bg-[var(--warning-bg)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--warning)] transition-opacity hover:opacity-90"
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden lg:inline">去配槽位</span>
                <Settings className="h-3 w-3 lg:hidden" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={onOpenLauncher}
            disabled={isStreaming}
            title="新建其他角色卡或切换改造目标"
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">新任务</span>
          </button>

          <button
            type="button"
            onClick={onRequestDiscard}
            disabled={isStreaming}
            title="放弃并清空当前未落盘草稿"
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--danger)]/40 hover:bg-[var(--danger-bg)] hover:text-[var(--danger)] disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">放弃草稿</span>
          </button>
        </div>
      </div>

      {/* 第二行：四阶段 Stepper 导航 */}
      <div className="flex items-center gap-1 overflow-x-auto border-t border-[var(--border-subtle)]/70 bg-[var(--bg-surface-subtle)]/70 px-3 py-1.5 sm:px-4">
        {ARCHITECT_STAGES.map((item, idx) => {
          const isCurrent = session.stage === item.stage;
          const isPassed = session.stage > item.stage;
          return (
            <div key={item.stage} className="flex shrink-0 items-center">
              <button
                type="button"
                disabled={isUpdatingSession || isStreaming}
                onClick={() => {
                  if (session.stage !== item.stage) {
                    onSelectStage(item.stage);
                  }
                }}
                title={item.description}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-all disabled:cursor-not-allowed disabled:opacity-60',
                  isCurrent
                    ? 'bg-[var(--accent)] text-white shadow-xs dark:text-[#131314]'
                    : isPassed
                      ? 'bg-[var(--accent-soft)]/60 text-[var(--accent)] hover:bg-[var(--accent-soft)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                <span
                  className={cn(
                    'flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-semibold',
                    isCurrent
                      ? 'bg-white/20 text-white dark:bg-black/20 dark:text-[#131314]'
                      : isPassed
                        ? 'bg-[var(--accent)]/15 text-[var(--accent)]'
                        : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] ring-1 ring-[var(--border-subtle)]',
                  )}
                >
                  {isPassed ? <Check className="h-2.5 w-2.5" /> : item.stage}
                </span>
                <span>{item.title}</span>
              </button>

              {idx < ARCHITECT_STAGES.length - 1 && (
                <div
                  aria-hidden="true"
                  className={cn(
                    'mx-1.5 h-px w-4 shrink-0 sm:w-6',
                    session.stage > item.stage
                      ? 'bg-[var(--accent)]/50'
                      : 'bg-[var(--border-subtle)]',
                  )}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
