import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  FileArchive,
  FileJson2,
  Image as ImageIcon,
  Layers,
  Loader2,
  Lock,
  Search,
  Sparkles,
  UploadCloud,
  UserRound,
  Wand2,
} from 'lucide-react';
import type {
  ArchitectMode,
  ArchitectSession,
  ArchitectStartSessionParams,
  CardRecord,
} from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { toast } from '@/components/common/Toast';
import { cn, formatFileSize, getInitials } from '@/lib/utils';
import { ARCHITECT_MODE_META, resolveSessionDisplayName } from './architectUtils';

export interface ArchitectLauncherProps {
  cards: CardRecord[];
  /** 若当前后台已有活跃草稿，允许用户随时一键返回继续编辑 */
  existingSession: ArchitectSession | null;
  /** 可选预设模式、改造目标卡与画廊预选导入文件 */
  initialMode?: ArchitectMode;
  initialCardId?: string;
  initialFile?: File | null;
  isStarting: boolean;
  onStart: (params: ArchitectStartSessionParams) => void;
  onReturnToActiveSession?: () => void;
}

const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const ALLOWED_EXT_RE = /\.(png|json|charx)$/i;

const IDEA_TEMPLATES: ReadonlyArray<{ title: string; text: string }> = [
  {
    title: '雨夜旧书店守夜人',
    text: '角色是一位在老城区巷尾经营旧书店的神秘店主，表面温润健谈、嗜茶如命，私下替异界旅人保管“遗失的记忆借条”。希望能追踪「信任度」「店内异象值」「当前话题线索」与「持有的借条清单」，前期日常温馨治愈，后期逐渐揭开旧书店与十年前失火案的隐秘联系。',
  },
  {
    title: '近未来轨交调度官',
    text: '架空赛博雨城背景，角色是地下环线夜班调度员，嘴硬心软、专业冷静，擅长用无线电引导滞留乘客。平时对话充满生活化的吐槽与关怀，幕后暗藏城轨核心 AI 觉醒的支线冲突。需要好感度、警戒度、当前站台位置和随身装备物品栏。',
  },
  {
    title: '星海观象台见习学者',
    text: '低魔奇幻学院设定，角色是住在钟楼顶层观象台的失眠占星学徒，有点天然呆但在星图推演上极其执着。希望支持日常学习陪伴、夜间心跳主动发消息，并有隐藏的“星蚀倒计时”幕后剧情变量。',
  },
];

/**
 * 角色卡构建师引导启动页：
 * 提供三种模式一键开启：导入酒馆角色卡、从零灵感建卡、二次改造现有角色卡。
 */
export function ArchitectLauncher({
  cards,
  existingSession,
  initialMode = 'import_st',
  initialCardId,
  initialFile = null,
  isStarting,
  onStart,
  onReturnToActiveSession,
}: ArchitectLauncherProps) {
  const [mode, setMode] = useState<ArchitectMode>(initialMode);
  const [selectedFile, setSelectedFile] = useState<File | null>(initialFile);
  const [isDragging, setIsDragging] = useState(false);
  const [ideaText, setIdeaText] = useState('');
  const [playerName, setPlayerName] = useState('');
  const [selectedCardId, setSelectedCardId] = useState<string>(
    initialCardId ?? cards[0]?.id ?? '',
  );
  const [cardSearch, setCardSearch] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (initialFile) {
      setMode('import_st');
      setSelectedFile(initialFile);
    }
  }, [initialFile]);

  const filteredCards = useMemo(() => {
    const q = cardSearch.trim().toLowerCase();
    if (!q) {
      return cards;
    }
    return cards.filter(
      (c) =>
        c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q),
    );
  }, [cards, cardSearch]);

  const validateAndAcceptFile = (file: File | undefined | null) => {
    if (!file) {
      return;
    }
    if (!ALLOWED_EXT_RE.test(file.name)) {
      toast.error('仅支持导入 .png、.json 或 .charx 格式的酒馆角色卡 / 世界书文件');
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      toast.error('上传文件超过 30MB 体积限制，请检查文件大小后重试');
      return;
    }
    setSelectedFile(file);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    const dropped = e.dataTransfer.files?.[0];
    validateAndAcceptFile(dropped);
  };

  const handleSubmit = () => {
    if (isStarting) {
      return;
    }
    const cleanedPlayerName = playerName.trim() || undefined;
    if (mode === 'import_st') {
      if (!selectedFile) {
        toast.warning('请先拖入或选择一个酒馆角色卡文件（.png / .json / .charx）');
        return;
      }
      onStart({
        mode: 'import_st',
        file: selectedFile,
        player_name: cleanedPlayerName,
      });
      return;
    }

    if (mode === 'from_scratch') {
      const trimmed = ideaText.trim();
      if (!trimmed) {
        toast.warning('请输入一段角色或世界观灵感描述，方便构建师与你共创蓝图');
        return;
      }
      onStart({
        mode: 'from_scratch',
        initial_idea: trimmed,
        player_name: cleanedPlayerName,
      });
      return;
    }

    if (!selectedCardId) {
      toast.warning('请先选择一张需要二次改造的现有角色卡');
      return;
    }
    onStart({
      mode: 'refactor',
      card_id: selectedCardId,
      player_name: cleanedPlayerName,
    });
  };

  const existingCardName = existingSession?.target_card_id
    ? cards.find((c) => c.id === existingSession.target_card_id)?.name
    : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-[var(--bg-canvas)]">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-6 sm:px-6 sm:py-8">
        {/* 若已有进行中草稿，顶部提供返回继续条 */}
        {existingSession && onReturnToActiveSession && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--warning)]/35 bg-[var(--warning-bg)]/65 px-4 py-3 text-xs">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--warning)] animate-pulse" />
              <div className="min-w-0">
                <div className="font-semibold text-[var(--text-primary)]">
                  当前存在活跃草稿：{resolveSessionDisplayName(existingSession, existingCardName)}
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  阶段 {existingSession.stage} / 4 ·{' '}
                  {ARCHITECT_MODE_META[existingSession.mode].shortLabel} · 开启新任务前会弹出确认提示
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={onReturnToActiveSession}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回当前草稿
            </button>
          </div>
        )}

        {/* 页面标题区 */}
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1 text-[11px] font-medium text-[var(--accent)]">
            <Wand2 className="h-3.5 w-3.5" />
            <span>四阶段虚拟草稿沙盒 · 原子落盘零污染</span>
          </div>
          <h2 className="text-xl font-semibold tracking-tight text-[var(--text-primary)] sm:text-2xl">
            角色卡构建师工作台
          </h2>
          <p className="max-w-2xl text-sm leading-relaxed text-[var(--text-secondary)]">
            所有解析、改写与世界书分层均在 SQLite 虚拟草稿箱内完成，支持随时刷新续写、红绿 Diff 审核与手动微调；最终确认前不会污染磁盘角色卡目录。
          </p>
        </div>

        {/* 三模式选择卡片 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {(
            [
              {
                key: 'import_st' as const,
                icon: UploadCloud,
                tag: 'PNG / JSON / CharX',
              },
              {
                key: 'from_scratch' as const,
                icon: Sparkles,
                tag: '四阶段共创',
              },
              {
                key: 'refactor' as const,
                icon: Layers,
                tag: '无损 Diff 增量',
              },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const meta = ARCHITECT_MODE_META[item.key];
            const isSelected = mode === item.key;

            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setMode(item.key)}
                className={cn(
                  'flex flex-col items-start gap-2 rounded-2xl border p-4 text-left transition-all',
                  isSelected
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]/30 ring-1 ring-[var(--accent)]/35'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--accent)]/40 hover:bg-[var(--bg-surface-subtle)]',
                )}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span
                    className={cn(
                      'flex h-9 w-9 items-center justify-center rounded-xl transition-colors',
                      isSelected
                        ? 'bg-[var(--accent)] text-white dark:text-[#131314]'
                        : 'bg-[var(--bg-surface-subtle)] text-[var(--accent)]',
                    )}
                  >
                    <Icon className="h-4.5 w-4.5" />
                  </span>
                  <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                    {item.tag}
                  </span>
                </div>
                <div className="space-y-1">
                  <div className="text-sm font-semibold text-[var(--text-primary)]">
                    {meta.label}
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                    {meta.description}
                  </p>
                </div>
              </button>
            );
          })}
        </div>

        {/* 模式专属配置面板 */}
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-xs">
          {mode === 'import_st' && (
            <div className="space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  上传酒馆角色卡或世界书文件
                </h3>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  兼容 SillyTavern V1 / V2 / V3 PNG、Character Card JSON、独立 Lorebook JSON 以及 .charx 压缩包（单文件上限 30MB）。
                </p>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept=".png,.json,.charx,image/png,application/json"
                onChange={(e) => {
                  validateAndAcceptFile(e.target.files?.[0]);
                  e.target.value = '';
                }}
                className="hidden"
              />

              <div
                role="button"
                tabIndex={0}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                className={cn(
                  'flex cursor-pointer flex-col items-center justify-center gap-2.5 rounded-2xl border-2 border-dashed px-6 py-9 text-center transition-colors',
                  isDragging
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35'
                    : selectedFile
                      ? 'border-[var(--success)]/50 bg-[var(--success-bg)]/35'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] hover:border-[var(--accent)]/50 hover:bg-[var(--bg-hover)]/45',
                )}
              >
                {selectedFile ? (
                  <>
                    <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--success-bg)] text-[var(--success)]">
                      {selectedFile.name.toLowerCase().endsWith('.png') ? (
                        <ImageIcon className="h-5 w-5" />
                      ) : selectedFile.name.toLowerCase().endsWith('.charx') ? (
                        <FileArchive className="h-5 w-5" />
                      ) : (
                        <FileJson2 className="h-5 w-5" />
                      )}
                    </div>
                    <div className="space-y-0.5">
                      <div className="text-sm font-semibold text-[var(--text-primary)]">
                        {selectedFile.name}
                      </div>
                      <div className="text-xs text-[var(--text-secondary)]">
                        {formatFileSize(selectedFile.size)} · 点击或重新拖入可替换文件
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)]">
                      <UploadCloud className="h-5 w-5" />
                    </div>
                    <div className="space-y-0.5">
                      <div className="text-sm font-medium text-[var(--text-primary)]">
                        拖拽角色卡文件到此处，或点击浏览本地文件
                      </div>
                      <div className="text-xs text-[var(--text-secondary)]">
                        支持 .png（tEXt / zTXt / iTXt）、.json 与 .charx
                      </div>
                    </div>
                  </>
                )}
              </div>

              {/* 确定性解析特性说明 */}
              <div className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-3">
                {[
                  {
                    title: '正则与旧状态栏清洗',
                    desc: '自动剥离 regex_scripts、tavern_helper 与开场白残留 HTML 状态栏，并提取状态线索。',
                  },
                  {
                    title: '世界书 1:1 零损耗预转写',
                    desc: 'Python 确定性直转为带 YAML Frontmatter 的 Markdown，不截断原文，支持批量路由分层。',
                  },
                  {
                    title: '前置威胁扫描与头像提取',
                    desc: '自动提取 PNG / CharX 内嵌主头像，并在草稿写入阶段前置拦截越狱指令与隐形注释。',
                  },
                ].map((feature) => (
                  <div
                    key={feature.title}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3"
                  >
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
                      <span>{feature.title}</span>
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      {feature.desc}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {mode === 'from_scratch' && (
            <div className="space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  描述你的角色与世界观灵感
                </h3>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  无需按固定格式书写，自由描述性格、背景、互动氛围、隐藏暗线或希望追踪的状态数值，构建师将通过 4 阶段与你共创落地。
                </p>
              </div>

              <textarea
                value={ideaText}
                onChange={(e) => setIdeaText(e.target.value)}
                rows={5}
                placeholder="例如：我想创建一个居住在雨季港城旧钟楼里的修表匠角色，表面克制礼貌、喜欢用机械术语比喻情绪，实际守护着一座能回溯 24 小时的古董座钟……"
                className="w-full resize-y rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-3.5 text-sm leading-relaxed text-[var(--text-primary)] outline-none transition-colors placeholder:text-[var(--text-secondary)]/70 focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
              />

              <div className="space-y-2">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                  快速填充灵感示例：
                </div>
                <div className="flex flex-wrap gap-2">
                  {IDEA_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.title}
                      type="button"
                      onClick={() => setIdeaText(tpl.text)}
                      className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--accent)]/45 hover:bg-[var(--bg-hover)]"
                    >
                      {tpl.title}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {mode === 'refactor' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    选择要改造的现有角色卡
                  </h3>
                  <p className="mt-1 text-xs text-[var(--text-secondary)]">
                    载入后自动锁定 <span className="font-mono">Memories/*</span> 防止误改历史记忆；修改状态模板时默认非破坏性保留已有进度值。
                  </p>
                </div>

                {cards.length > 0 && (
                  <div className="relative w-full sm:w-56">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
                    <input
                      type="text"
                      value={cardSearch}
                      onChange={(e) => setCardSearch(e.target.value)}
                      placeholder="搜索角色名称或标识…"
                      className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] py-1.5 pl-8 pr-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                )}
              </div>

              {cards.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] py-10 text-center text-xs text-[var(--text-secondary)]">
                  <UserRound className="mb-2 h-6 w-6 opacity-50" />
                  <p>当前工作区还没有已有角色卡，请先使用「导入酒馆角色卡」或「从零灵感建卡」。</p>
                </div>
              ) : filteredCards.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-8 text-center text-xs text-[var(--text-secondary)]">
                  未找到匹配「{cardSearch}」的角色卡
                </div>
              ) : (
                <div className="grid max-h-[280px] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
                  {filteredCards.map((card) => {
                    const isSelected = selectedCardId === card.id;
                    return (
                      <button
                        key={card.id}
                        type="button"
                        onClick={() => setSelectedCardId(card.id)}
                        className={cn(
                          'flex items-center gap-3 rounded-xl border p-3 text-left transition-all',
                          isSelected
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35 ring-1 ring-[var(--accent)]/30'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-card)] hover:bg-[var(--bg-hover)]/60',
                        )}
                      >
                        {card.avatar_media_id ? (
                          <AuthImage
                            mediaId={card.avatar_media_id}
                            alt={card.name}
                            compact
                            className="h-9 w-9 shrink-0 rounded-full border border-[var(--border-subtle)]"
                          />
                        ) : (
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-xs font-semibold text-[var(--accent)]">
                            {getInitials(card.name)}
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {card.name}
                          </div>
                          <div className="truncate font-mono text-[11px] text-[var(--text-secondary)]">
                            {card.id}
                          </div>
                        </div>
                        {isSelected && (
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                <span>
                  二次改造支持乐观锁冲突检测：若改造期间后台发生了新对话或做梦写文件，应用前会自动提示冲突文件清单。
                </span>
              </div>
            </div>
          )}

          {/* {{user}} 玩家姓名配置 */}
          <div className="mt-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="architect-launcher-player-name"
                className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]"
              >
                <UserRound className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>玩家姓名（替换 {'{{user}}'} / &lt;user&gt;）</span>
              </label>
              <span className="text-[11px] text-[var(--text-secondary)]">
                选填 · 后续可在角色卡设置随时修改
              </span>
            </div>
            <input
              id="architect-launcher-player-name"
              type="text"
              value={playerName}
              onChange={(e) => setPlayerName(e.target.value)}
              placeholder="例如：沈清河（留空则沿用原卡设定或默认「用户」）"
              maxLength={64}
              className="mt-2 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none transition-colors placeholder:text-[var(--text-secondary)]/70 focus:border-[var(--accent)]"
            />
          </div>

          {/* 底部开启按钮 */}
          <div className="mt-5 flex items-center justify-end border-t border-[var(--border-subtle)] pt-4">
            <button
              type="button"
              onClick={handleSubmit}
              disabled={
                isStarting ||
                (mode === 'import_st' && !selectedFile) ||
                (mode === 'from_scratch' && !ideaText.trim()) ||
                (mode === 'refactor' && !selectedCardId)
              }
              className="inline-flex items-center gap-2 rounded-xl bg-[var(--accent)] px-5 py-2.5 text-sm font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
            >
              {isStarting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>正在初始化虚拟草稿…</span>
                </>
              ) : (
                <>
                  <span>
                    {mode === 'import_st'
                      ? '解析并进入工作台'
                      : mode === 'from_scratch'
                        ? '开启四阶段建卡'
                        : '载入并开始改造'}
                  </span>
                  <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
