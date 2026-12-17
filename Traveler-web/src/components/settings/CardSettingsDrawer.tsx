import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import * as Switch from '@radix-ui/react-switch';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Film,
  HeartPulse,
  Layers,
  Loader2,
  MoonStar,
  Play,
  Plus,
  Save,
  Sparkles,
  X,
} from 'lucide-react';
import {
  getRuntimeSettings,
  patchCardConfig,
  queryKeys,
  triggerCompact,
  triggerDream,
} from '@/api/endpoints';
import type {
  CardRecord,
  CompactTriggerResponse,
  DreamRunResponse,
} from '@/api/types';
import { AuthImage } from '@/components/common/AuthImage';
import { toast } from '@/components/common/Toast';
import { ModelSlotSelector } from '@/components/settings/ModelSlotSelector';
import {
  cn,
  cronToTime,
  formatTokenCount,
  getInitials,
  isValidHHMM,
  timeToCron,
} from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

// =============================================================================
// 类型与常量
// =============================================================================

export interface CardSettingsDrawerProps {
  cards: CardRecord[];
}

type CardSettingsSection = 'slots' | 'trigger' | 'heartbeat' | 'dream';

const SECTION_TABS: ReadonlyArray<{
  id: CardSettingsSection;
  label: string;
  icon: typeof Cpu;
}> = [
  { id: 'slots', label: '模型覆写', icon: Cpu },
  { id: 'trigger', label: '导演触发', icon: Film },
  { id: 'heartbeat', label: '主动心跳', icon: HeartPulse },
  { id: 'dream', label: '做梦与压缩', icon: MoonStar },
];

const DAILY_CRON_RE = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;

function isStandardDailyCron(expr: string): boolean {
  const m = DAILY_CRON_RE.exec(expr.trim());
  if (!m) {
    return false;
  }
  const min = Number.parseInt(m[1], 10);
  const hour = Number.parseInt(m[2], 10);
  return min >= 0 && min <= 59 && hour >= 0 && hour <= 23;
}

function isBasicFivePartCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  return parts.length === 5 && parts.every((part) => part.length > 0);
}

function validateRegexPattern(pattern: string): string | null {
  try {
    new RegExp(pattern);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : '正则表达式语法不合法';
  }
}

function DrawerSwitch({
  checked,
  onCheckedChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel: string;
}) {
  return (
    <Switch.Root
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={ariaLabel}
      className={cn(
        'relative inline-flex h-5.5 w-10 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'bg-[var(--accent)]' : 'bg-[var(--border-subtle)]',
      )}
    >
      <Switch.Thumb
        className={cn(
          'pointer-events-none block h-4 w-4 rounded-full bg-white shadow transition-transform',
          checked ? 'translate-x-5' : 'translate-x-0.5',
        )}
      />
    </Switch.Root>
  );
}

// =============================================================================
// 分组 2：导演触发策略表单
// =============================================================================

const triggerFormSchema = z
  .object({
    mode: z.enum(['fixed', 'random']),
    min_turns: z
      .number({ invalid_type_error: '请输入有效整数' })
      .int('轮次必须为整数')
      .min(1, '最小轮次不能小于 1')
      .max(100, '轮次不能超过 100'),
    max_turns: z
      .number({ invalid_type_error: '请输入有效整数' })
      .int('轮次必须为整数')
      .min(1, '最大轮次不能小于 1')
      .max(100, '轮次不能超过 100'),
    keywords: z.array(z.string()),
    regexes: z.array(z.string()).refine(
      (list) => list.every((pat) => validateRegexPattern(pat) === null),
      '存在语法不合法的正则表达式，请移除后重试',
    ),
    retain_director_notes: z.boolean(),
  })
  .refine(
    (data) => data.mode === 'fixed' || data.max_turns >= data.min_turns,
    {
      message: '最大轮次必须大于或等于最小轮次',
      path: ['max_turns'],
    },
  );

type TriggerFormValues = z.infer<typeof triggerFormSchema>;

function DirectorTriggerSection({ card }: { card: CardRecord }) {
  const queryClient = useQueryClient();
  const [keywordInput, setKeywordInput] = useState('');
  const [regexInput, setRegexInput] = useState('');
  const [regexError, setRegexError] = useState<string | null>(null);

  const {
    register,
    control,
    handleSubmit,
    reset,
    watch,
    setValue,
    formState: { errors, isDirty, isSubmitting },
  } = useForm<TriggerFormValues>({
    resolver: zodResolver(triggerFormSchema),
    defaultValues: {
      mode: card.trigger_config.mode,
      min_turns: card.trigger_config.min_turns,
      max_turns: card.trigger_config.max_turns,
      keywords: card.trigger_config.keywords ?? [],
      regexes: card.trigger_config.regexes ?? [],
      retain_director_notes: card.retain_director_notes,
    },
  });

  useEffect(() => {
    reset({
      mode: card.trigger_config.mode,
      min_turns: card.trigger_config.min_turns,
      max_turns: card.trigger_config.max_turns,
      keywords: card.trigger_config.keywords ?? [],
      regexes: card.trigger_config.regexes ?? [],
      retain_director_notes: card.retain_director_notes,
    });
    setKeywordInput('');
    setRegexInput('');
    setRegexError(null);
  }, [card, reset]);

  const mode = watch('mode');
  const keywords = watch('keywords');
  const regexes = watch('regexes');

  const handleAddKeyword = () => {
    const tokens = keywordInput
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) {
      return;
    }
    const merged = Array.from(new Set([...keywords, ...tokens]));
    setValue('keywords', merged, { shouldDirty: true, shouldValidate: true });
    setKeywordInput('');
  };

  const handleRemoveKeyword = (target: string) => {
    setValue(
      'keywords',
      keywords.filter((item) => item !== target),
      { shouldDirty: true, shouldValidate: true },
    );
  };

  const handleAddRegex = () => {
    const trimmed = regexInput.trim();
    if (!trimmed) {
      return;
    }
    const errMsg = validateRegexPattern(trimmed);
    if (errMsg) {
      setRegexError(`正则表达式无效：${errMsg}`);
      return;
    }
    setRegexError(null);
    if (!regexes.includes(trimmed)) {
      setValue('regexes', [...regexes, trimmed], {
        shouldDirty: true,
        shouldValidate: true,
      });
    }
    setRegexInput('');
  };

  const handleRemoveRegex = (target: string) => {
    setValue(
      'regexes',
      regexes.filter((item) => item !== target),
      { shouldDirty: true, shouldValidate: true },
    );
  };

  const onSubmit = async (values: TriggerFormValues) => {
    try {
      const normalizedMax =
        values.mode === 'fixed'
          ? values.min_turns
          : Math.max(values.min_turns, values.max_turns);

      await patchCardConfig(card.id, {
        trigger_config: {
          mode: values.mode,
          min_turns: values.min_turns,
          max_turns: normalizedMax,
          keywords: values.keywords,
          regexes: values.regexes,
        },
        retain_director_notes: values.retain_director_notes,
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success('导演触发策略已保存');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存导演触发策略失败');
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
      {/* 触发模式单选 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="text-xs font-semibold text-[var(--text-primary)]">
          常规唤醒周期模式
        </div>
        <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
          当前已累计距上次导演运行 {card.turns_since_back} 轮（下次阈值：第 {card.next_back_threshold} 轮）。
        </p>

        <div className="mt-3 grid grid-cols-2 gap-2.5">
          {[
            {
              value: 'fixed' as const,
              title: '固定轮次触发',
              desc: '每经过固定 N 轮唤醒一次幕后导演',
            },
            {
              value: 'random' as const,
              title: '随机区间触发',
              desc: '在最小~最大轮次之间随机抽样触发，节奏更自然',
            },
          ].map((opt) => {
            const active = mode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() =>
                  setValue('mode', opt.value, {
                    shouldDirty: true,
                    shouldValidate: true,
                  })
                }
                className={cn(
                  'rounded-xl border p-3 text-left transition-all',
                  active
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35 ring-1 ring-[var(--accent)]/30'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]/50',
                )}
              >
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  {opt.title}
                </div>
                <div className="mt-1 text-[11px] leading-snug text-[var(--text-secondary)]">
                  {opt.desc}
                </div>
              </button>
            );
          })}
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {mode === 'fixed' ? '固定间隔轮次' : '最小间隔轮次（min_turns）'}
            </label>
            <input
              type="number"
              min={1}
              max={100}
              {...register('min_turns', { valueAsNumber: true })}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
            {errors.min_turns && (
              <p className="mt-1 text-xs text-[var(--danger)]">
                {errors.min_turns.message}
              </p>
            )}
          </div>

          {mode === 'random' && (
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                最大间隔轮次（max_turns）
              </label>
              <input
                type="number"
                min={1}
                max={100}
                {...register('max_turns', { valueAsNumber: true })}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.max_turns && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.max_turns.message}
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 关键词触发列表 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="text-xs font-semibold text-[var(--text-primary)]">
          关键词立即触发（keywords）
        </div>
        <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
          用户发言命中任意关键词时立即唤醒幕后导演（支持回车或逗号批量添加）。
        </p>

        <div className="mt-2.5 flex gap-2">
          <input
            type="text"
            value={keywordInput}
            onChange={(e) => setKeywordInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddKeyword();
              }
            }}
            placeholder="例如：真相、秘密、离开、告白"
            className="min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          <button
            type="button"
            onClick={handleAddKeyword}
            className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            添加
          </button>
        </div>

        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {keywords.length === 0 ? (
            <span className="text-[11px] text-[var(--text-secondary)]/80">
              尚未设置触发关键词
            </span>
          ) : (
            keywords.map((kw) => (
              <span
                key={kw}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-xs text-[var(--text-primary)]"
              >
                {kw}
                <button
                  type="button"
                  onClick={() => handleRemoveKeyword(kw)}
                  aria-label={`移除关键词 ${kw}`}
                  className="rounded-full p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--danger)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))
          )}
        </div>
      </div>

      {/* 正则规则触发列表 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="text-xs font-semibold text-[var(--text-primary)]">
          正则表达式触发（regexes）
        </div>
        <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
          高级剧情转折检测，添加前会自动校验正则表达式语法合法性。
        </p>

        <div className="mt-2.5 flex gap-2">
          <input
            type="text"
            value={regexInput}
            onChange={(e) => {
              setRegexInput(e.target.value);
              if (regexError) {
                setRegexError(null);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddRegex();
              }
            }}
            placeholder="例如：(第[一二三四五六七八九十]+天|突然.*出现)"
            className="min-w-0 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          <button
            type="button"
            onClick={handleAddRegex}
            className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            添加
          </button>
        </div>

        {regexError && (
          <p className="mt-1.5 text-xs text-[var(--danger)]">{regexError}</p>
        )}
        {errors.regexes && (
          <p className="mt-1.5 text-xs text-[var(--danger)]">
            {errors.regexes.message}
          </p>
        )}

        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {regexes.length === 0 ? (
            <span className="text-[11px] text-[var(--text-secondary)]/80">
              尚未设置正则规则
            </span>
          ) : (
            regexes.map((pat) => (
              <span
                key={pat}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)]"
              >
                {pat}
                <button
                  type="button"
                  onClick={() => handleRemoveRegex(pat)}
                  aria-label={`移除正则 ${pat}`}
                  className="rounded p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--danger)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))
          )}
        </div>
      </div>

      {/* 保留历史导演笔记开关 */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div>
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            保留历史导演笔记（retain_director_notes）
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
            开启后，历史轮次中的导演指导笔记会保留在上下文中供演员持续参考；关闭则仅当轮即时生效，可节省上下文 Token。
          </p>
        </div>
        <Controller
          control={control}
          name="retain_director_notes"
          render={({ field }) => (
            <DrawerSwitch
              checked={field.value}
              onCheckedChange={field.onChange}
              ariaLabel="保留历史导演笔记"
            />
          )}
        />
      </div>

      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="submit"
          disabled={!isDirty || isSubmitting}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
        >
          {isSubmitting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          保存导演策略
        </button>
      </div>
    </form>
  );
}

// =============================================================================
// 分组 3：主动消息心跳表单
// =============================================================================

const heartbeatFormSchema = z
  .object({
    enabled: z.boolean(),
    min_idle_min: z
      .number({ invalid_type_error: '请输入有效整数' })
      .int('分钟数必须为整数')
      .min(1, '最小空闲时间至少为 1 分钟')
      .max(10080, '不能超过 7 天（10080 分钟）'),
    max_idle_min: z
      .number({ invalid_type_error: '请输入有效整数' })
      .int('分钟数必须为整数')
      .min(1, '最大空闲时间至少为 1 分钟')
      .max(20160, '不能超过 14 天（20160 分钟）'),
    quiet_start: z.string().refine(isValidHHMM, '请输入合法的 HH:MM 时间'),
    quiet_end: z.string().refine(isValidHHMM, '请输入合法的 HH:MM 时间'),
    max_unread: z
      .number({ invalid_type_error: '请输入有效整数' })
      .int('熔断上限必须为整数')
      .min(1, '连续未读上限至少为 1')
      .max(50, '连续未读上限不能超过 50'),
    allow_image: z.boolean(),
  })
  .refine((data) => data.max_idle_min >= data.min_idle_min, {
    message: '最大空闲时间必须大于或等于最小空闲时间',
    path: ['max_idle_min'],
  });

type HeartbeatFormValues = z.infer<typeof heartbeatFormSchema>;

function HeartbeatConfigSection({ card }: { card: CardRecord }) {
  const queryClient = useQueryClient();

  const {
    register,
    control,
    handleSubmit,
    reset,
    watch,
    formState: { errors, isDirty, isSubmitting },
  } = useForm<HeartbeatFormValues>({
    resolver: zodResolver(heartbeatFormSchema),
    defaultValues: {
      enabled: card.heartbeat_config.enabled,
      min_idle_min: card.heartbeat_config.min_idle_min,
      max_idle_min: card.heartbeat_config.max_idle_min,
      quiet_start: card.heartbeat_config.quiet_start,
      quiet_end: card.heartbeat_config.quiet_end,
      max_unread: card.heartbeat_config.max_unread,
      allow_image: card.heartbeat_config.allow_image,
    },
  });

  useEffect(() => {
    reset({
      enabled: card.heartbeat_config.enabled,
      min_idle_min: card.heartbeat_config.min_idle_min,
      max_idle_min: card.heartbeat_config.max_idle_min,
      quiet_start: card.heartbeat_config.quiet_start,
      quiet_end: card.heartbeat_config.quiet_end,
      max_unread: card.heartbeat_config.max_unread,
      allow_image: card.heartbeat_config.allow_image,
    });
  }, [card, reset]);

  const isEnabled = watch('enabled');

  const onSubmit = async (values: HeartbeatFormValues) => {
    try {
      await patchCardConfig(card.id, {
        heartbeat_config: values,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.cards }),
        queryClient.invalidateQueries({ queryKey: queryKeys.jobs() }),
      ]);
      toast.success('主动消息心跳配置已保存并同步排期');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存主动消息心跳配置失败');
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
      <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div>
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            开启主动消息心跳
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
            开启后，当你在设定空闲区间内未发言且不在勿扰时段，角色将由心跳模型评估是否主动发来一条问候或日常分享。
          </p>
        </div>
        <Controller
          control={control}
          name="enabled"
          render={({ field }) => (
            <DrawerSwitch
              checked={field.value}
              onCheckedChange={field.onChange}
              ariaLabel="开启主动消息心跳"
            />
          )}
        />
      </div>

      <div
        className={cn(
          'space-y-4 transition-opacity',
          !isEnabled && 'opacity-65',
        )}
      >
        {/* 随机空闲区间 */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            随机空闲触发区间（分钟）
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
            距离你最后一次活动后，在此时间范围内随机安排下一次心跳评估。
          </p>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                最短空闲（min_idle_min）
              </label>
              <input
                type="number"
                min={1}
                {...register('min_idle_min', { valueAsNumber: true })}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.min_idle_min && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.min_idle_min.message}
                </p>
              )}
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                最长空闲（max_idle_min）
              </label>
              <input
                type="number"
                min={1}
                {...register('max_idle_min', { valueAsNumber: true })}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.max_idle_min && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.max_idle_min.message}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* 勿扰时段 */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            夜间 / 勿扰时段
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
            勿扰时段内不会发送主动消息，支持跨午夜设置（例如 23:00 至 08:00）。
          </p>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                开始时间（quiet_start）
              </label>
              <input
                type="time"
                {...register('quiet_start')}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.quiet_start && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.quiet_start.message}
                </p>
              )}
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                结束时间（quiet_end）
              </label>
              <input
                type="time"
                {...register('quiet_end')}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.quiet_end && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.quiet_end.message}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* 连续未读熔断上限与生图开关 */}
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
          <div className="grid grid-cols-1 gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-semibold text-[var(--text-primary)]">
                  连续未读熔断上限（max_unread）
                </label>
                <span className="text-[11px] text-[var(--text-secondary)]">
                  当前连续未读：{card.unread_proactive_count} 条
                </span>
              </div>
              <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                当连续发送的主动消息达到此数量仍未被你回复时，自动暂停推送直至你再次发言。
              </p>
              <input
                type="number"
                min={1}
                max={50}
                {...register('max_unread', { valueAsNumber: true })}
                className="mt-2 w-32 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.max_unread && (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {errors.max_unread.message}
                </p>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)]/70 pt-3">
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  允许主动消息附带生图（allow_image）
                </div>
                <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                  若已接入支持生图的 MCP 工具，允许角色在主动分享生活瞬间时自动附带配图。
                </p>
              </div>
              <Controller
                control={control}
                name="allow_image"
                render={({ field }) => (
                  <DrawerSwitch
                    checked={field.value}
                    onCheckedChange={field.onChange}
                    ariaLabel="允许主动消息附带生图"
                  />
                )}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="submit"
          disabled={!isDirty || isSubmitting}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
        >
          {isSubmitting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          保存心跳配置
        </button>
      </div>
    </form>
  );
}

// =============================================================================
// 分组 4：做梦、上下文压缩与快捷运维操作
// =============================================================================

function DreamAndCompactSection({ card }: { card: CardRecord }) {
  const queryClient = useQueryClient();

  const { data: runtimeSettings } = useQuery({
    queryKey: queryKeys.runtimeSettings,
    queryFn: getRuntimeSettings,
    staleTime: 30_000,
  });

  const globalCron = runtimeSettings?.default_dream_cron ?? '0 2 * * *';
  const globalTime = cronToTime(globalCron, '02:00');

  const [dreamEnabled, setDreamEnabled] = useState(card.dream_config.enabled);
  const [overrideSchedule, setOverrideSchedule] = useState(
    Boolean(card.dream_config.cron_expr?.trim()),
  );
  const [customCron, setCustomCron] = useState(
    card.dream_config.cron_expr?.trim() || globalCron,
  );
  const [customTime, setCustomTime] = useState(
    cronToTime(card.dream_config.cron_expr || globalCron, '02:00'),
  );
  const [showRawCron, setShowRawCron] = useState(
    Boolean(
      card.dream_config.cron_expr &&
        !isStandardDailyCron(card.dream_config.cron_expr),
    ),
  );

  const [compactPercent, setCompactPercent] = useState(
    Math.round(Math.min(1, Math.max(0.5, card.compact_ratio || 0.9)) * 100),
  );
  const [compactMaxTokensText, setCompactMaxTokensText] = useState(
    card.compact_max_tokens !== null && card.compact_max_tokens !== undefined
      ? String(card.compact_max_tokens)
      : '',
  );

  const [dreamResult, setDreamResult] = useState<DreamRunResponse | null>(null);
  const [compactResult, setCompactResult] =
    useState<CompactTriggerResponse | null>(null);

  useEffect(() => {
    const rawCron = card.dream_config.cron_expr?.trim() || '';
    setDreamEnabled(card.dream_config.enabled);
    setOverrideSchedule(Boolean(rawCron));
    setCustomCron(rawCron || globalCron);
    setCustomTime(cronToTime(rawCron || globalCron, '02:00'));
    setShowRawCron(Boolean(rawCron && !isStandardDailyCron(rawCron)));
    setCompactPercent(
      Math.round(Math.min(1, Math.max(0.5, card.compact_ratio || 0.9)) * 100),
    );
    setCompactMaxTokensText(
      card.compact_max_tokens !== null && card.compact_max_tokens !== undefined
        ? String(card.compact_max_tokens)
        : '',
    );
    setDreamResult(null);
    setCompactResult(null);
  }, [card, globalCron]);

  const parsedMaxTokens = useMemo(() => {
    const trimmed = compactMaxTokensText.trim();
    if (!trimmed) {
      return { valid: true as const, value: null as number | null };
    }
    const num = Number.parseInt(trimmed, 10);
    if (!/^\d+$/.test(trimmed) || Number.isNaN(num) || num < 1000) {
      return { valid: false as const, error: '留空不限，或输入大于等于 1000 的整数' };
    }
    return { valid: true as const, value: num };
  }, [compactMaxTokensText]);

  const isCronValid = !overrideSchedule || isBasicFivePartCron(customCron);

  const isDirty = useMemo(() => {
    const remoteCron = card.dream_config.cron_expr?.trim() || null;
    const nextCron = overrideSchedule ? customCron.trim() : null;
    const nextRatio = Number((compactPercent / 100).toFixed(2));
    const nextMaxTokens = parsedMaxTokens.valid ? parsedMaxTokens.value : null;

    return (
      dreamEnabled !== card.dream_config.enabled ||
      remoteCron !== nextCron ||
      Math.abs(nextRatio - card.compact_ratio) > 0.004 ||
      nextMaxTokens !== (card.compact_max_tokens ?? null)
    );
  }, [
    card,
    dreamEnabled,
    overrideSchedule,
    customCron,
    compactPercent,
    parsedMaxTokens,
  ]);

  const saveMutation = useMutation({
    mutationFn: () => {
      if (!parsedMaxTokens.valid) {
        throw new Error(parsedMaxTokens.error);
      }
      return patchCardConfig(card.id, {
        dream_config: {
          enabled: dreamEnabled,
          cron_expr: overrideSchedule ? customCron.trim() : null,
        },
        compact_ratio: Number((compactPercent / 100).toFixed(2)),
        compact_max_tokens: parsedMaxTokens.value,
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      toast.success('做梦与上下文压缩策略已保存');
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '保存做梦与压缩配置失败');
    },
  });

  const dreamMutation = useMutation({
    mutationFn: () => triggerDream(card.id),
    onSuccess: (res) => {
      setDreamResult(res);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      if (res.status === 'completed') {
        toast.success(
          `做梦整理完成，写入 ${res.written_files?.length ?? 0} 个记忆文件`,
        );
      } else {
        toast.info(`做梦执行结果：${res.status}${res.reason ? `（${res.reason}）` : ''}`);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '触发立即做梦失败');
    },
  });

  const compactMutation = useMutation({
    mutationFn: () => triggerCompact(card.id, true),
    onSuccess: (res) => {
      setCompactResult(res);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: queryKeys.jobs() });
      if (res.compacted && res.compaction) {
        toast.success(
          `上下文压缩完成，覆盖第 ${res.compaction.from_turn_index} ~ ${res.compaction.to_turn_index} 轮`,
        );
      } else {
        toast.info('当前对话轮次无需压缩或暂无可压缩的历史内容');
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '触发立即压缩失败');
    },
  });

  return (
    <div className="space-y-4">
      {/* 单卡做梦开关与时间覆写 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              启用单卡定时做梦（dream_config.enabled）
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
              关闭后将跳过该角色的定时夜间做梦排期，但仍可随时点击下方「立即做梦」手动整理记忆。
            </p>
          </div>
          <DrawerSwitch
            checked={dreamEnabled}
            onCheckedChange={setDreamEnabled}
            ariaLabel="启用单卡定时做梦"
          />
        </div>

        <div className="mt-4 border-t border-[var(--border-subtle)]/70 pt-3.5">
          <div className="text-xs font-medium text-[var(--text-secondary)]">
            做梦时间表来源
          </div>
          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => setOverrideSchedule(false)}
              className={cn(
                'rounded-xl border p-2.5 text-left transition-all',
                !overrideSchedule
                  ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]/50',
              )}
            >
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                继承全局默认
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                当前：{isStandardDailyCron(globalCron) ? `每日 ${globalTime}` : globalCron}
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                setOverrideSchedule(true);
                if (!customCron.trim()) {
                  setCustomCron(globalCron);
                  setCustomTime(globalTime);
                }
              }}
              className={cn(
                'rounded-xl border p-2.5 text-left transition-all',
                overrideSchedule
                  ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]/50',
              )}
            >
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                单卡独立时间
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                为此角色单独指定每日时刻或 Cron
              </div>
            </button>
          </div>

          {overrideSchedule && (
            <div className="mt-3 space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="flex flex-wrap items-center gap-3">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                    每日时刻
                  </label>
                  <input
                    type="time"
                    value={customTime}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomTime(val);
                      if (val) {
                        setCustomCron(timeToCron(val, customCron));
                      }
                    }}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">
                    生效 Cron 表达式
                  </div>
                  <div className="font-mono text-xs text-[var(--text-primary)]">
                    {customCron}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setShowRawCron((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent)] hover:underline"
              >
                {showRawCron ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
                {showRawCron ? '收起原始 Cron' : '自定义原始 5 段 Cron 表达式'}
              </button>

              {showRawCron && (
                <div>
                  <input
                    type="text"
                    value={customCron}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomCron(val);
                      if (isStandardDailyCron(val)) {
                        setCustomTime(cronToTime(val, customTime));
                      }
                    }}
                    placeholder="0 2 * * *"
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  {!isCronValid && (
                    <p className="mt-1 text-xs text-[var(--danger)]">
                      请输入由空格分隔的 5 段标准 Cron 表达式
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 上下文压缩策略 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              上下文压缩触发水位（compact_ratio）
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
              超过模型窗口该百分比时自动摘要早期对话轮次。
            </p>
          </div>
          <div className="flex items-center gap-1">
            <input
              type="number"
              min={50}
              max={100}
              step={1}
              value={compactPercent}
              onChange={(e) => {
                const n = Number.parseInt(e.target.value, 10);
                if (!Number.isNaN(n)) {
                  setCompactPercent(Math.min(100, Math.max(50, n)));
                }
              }}
              aria-label="单卡上下文压缩百分比"
              className="w-15 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-right font-mono text-xs font-semibold text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
            <span className="text-xs text-[var(--text-secondary)]">%</span>
          </div>
        </div>

        <input
          type="range"
          min={50}
          max={100}
          step={1}
          value={compactPercent}
          onChange={(e) =>
            setCompactPercent(Number.parseInt(e.target.value, 10))
          }
          aria-label="单卡上下文压缩水位滑块"
          className="mt-3 h-1.5 w-full cursor-pointer accent-[var(--accent)]"
        />

        <div className="mt-4 border-t border-[var(--border-subtle)]/70 pt-3.5">
          <label className="mb-1 block text-xs font-semibold text-[var(--text-primary)]">
            可选绝对 Token 上限（compact_max_tokens）
          </label>
          <p className="mb-2 text-[11px] text-[var(--text-secondary)]">
            留空表示完全按照模型上下文窗口 × 压缩比例自动计算；如需严格控费，可填入固定 Token 阈值（至少 1000）。
          </p>
          <input
            type="text"
            inputMode="numeric"
            value={compactMaxTokensText}
            onChange={(e) => setCompactMaxTokensText(e.target.value)}
            placeholder="留空不设绝对上限（例如 64000）"
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          />
          {!parsedMaxTokens.valid && (
            <p className="mt-1 text-xs text-[var(--danger)]">
              {parsedMaxTokens.error}
            </p>
          )}
        </div>
      </div>

      {/* 保存按钮 */}
      <div className="flex items-center justify-end">
        <button
          type="button"
          disabled={
            !isDirty ||
            !isCronValid ||
            !parsedMaxTokens.valid ||
            saveMutation.isPending
          }
          onClick={() => saveMutation.mutate()}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-50 dark:text-[#131314]"
        >
          {saveMutation.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          保存做梦与压缩设置
        </button>
      </div>

      {/* 快捷运维操作区 */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
          <Sparkles className="h-4 w-4 text-[var(--accent)]" />
          快捷运维操作
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-secondary)]">
          手动触发该角色卡的即时记忆整理（做梦）或强制上下文摘要压缩，不受定时排期开关限制。
        </p>

        <div className="mt-3 flex flex-wrap gap-2.5">
          <button
            type="button"
            disabled={dreamMutation.isPending || compactMutation.isPending}
            onClick={() => dreamMutation.mutate()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            {dreamMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
            ) : (
              <MoonStar className="h-3.5 w-3.5 text-[var(--accent)]" />
            )}
            立即做梦
          </button>

          <button
            type="button"
            disabled={compactMutation.isPending || dreamMutation.isPending}
            onClick={() => compactMutation.mutate()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            {compactMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
            ) : (
              <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
            )}
            立即压缩
          </button>
        </div>

        {/* 做梦执行结果摘要 */}
        {dreamResult && (
          <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--success)]" />
                做梦结果：{dreamResult.status}
              </span>
              {dreamResult.commit_sha && (
                <span className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                  Git {dreamResult.commit_sha.slice(0, 7)}
                </span>
              )}
            </div>
            {dreamResult.reason && (
              <p className="mt-1 text-[var(--text-secondary)]">
                说明：{dreamResult.reason}
              </p>
            )}
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--text-secondary)]">
              <span>写入文件：{dreamResult.written_files?.length ?? 0} 个</span>
              {typeof dreamResult.fts_indexed_docs === 'number' && (
                <span>重建索引：{dreamResult.fts_indexed_docs} 篇</span>
              )}
            </div>
            {dreamResult.written_files && dreamResult.written_files.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1">
                {dreamResult.written_files.map((fp) => (
                  <span
                    key={fp}
                    className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                  >
                    {fp}
                  </span>
                ))}
              </div>
            )}
            {dreamResult.main_summary && (
              <p className="mt-2 rounded-lg bg-[var(--bg-surface-subtle)] p-2 text-[11px] leading-relaxed text-[var(--text-primary)]">
                演员记忆摘要：{dreamResult.main_summary}
              </p>
            )}
            {dreamResult.warnings && dreamResult.warnings.length > 0 && (
              <div className="mt-2 space-y-1 rounded-lg bg-[var(--warning-bg)]/60 p-2 text-[11px] text-[var(--warning)]">
                {dreamResult.warnings.map((w, idx) => (
                  <div key={idx} className="flex items-start gap-1.5">
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 压缩执行结果摘要 */}
        {compactResult && (
          <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
              <Play className="h-3.5 w-3.5 text-[var(--accent)]" />
              {compactResult.compacted
                ? '上下文压缩已完成'
                : '本次未产生新的压缩摘要'}
            </div>
            {compactResult.compaction ? (
              <div className="mt-1.5 space-y-1.5 text-[11px] text-[var(--text-secondary)]">
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  <span>
                    覆盖轮次：第 {compactResult.compaction.from_turn_index} ~{' '}
                    {compactResult.compaction.to_turn_index} 轮
                  </span>
                  <span>
                    摘要估算：{formatTokenCount(compactResult.compaction.token_estimate)}{' '}
                    Tokens
                  </span>
                </div>
                {compactResult.compaction.summary_text && (
                  <p className="line-clamp-4 rounded-lg bg-[var(--bg-surface-subtle)] p-2 leading-relaxed text-[var(--text-primary)]">
                    {compactResult.compaction.summary_text}
                  </p>
                )}
              </div>
            ) : (
              <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                当前对话轮次较少或均已被压缩，无需重复生成摘要。
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// =============================================================================
// 单卡设置右侧抽屉主组件
// =============================================================================

/**
 * 单卡设置右侧抽屉：
 * - 桌面端右侧宽抽屉（max-w-xl），移动端全屏抽屉；
 * - 涵盖模型槽位覆写、导演触发策略、主动消息心跳、做梦与上下文压缩四大分组。
 */
export function CardSettingsDrawer({ cards }: CardSettingsDrawerProps) {
  const cardSettingsCardId = useUIStore((s) => s.cardSettingsCardId);
  const closeCardSettings = useUIStore((s) => s.closeCardSettings);
  const [activeSection, setActiveSection] =
    useState<CardSettingsSection>('slots');

  const card = useMemo(
    () => cards.find((item) => item.id === cardSettingsCardId) ?? null,
    [cards, cardSettingsCardId],
  );

  // 切换不同角色卡时默认回到模型覆写分组
  useEffect(() => {
    if (cardSettingsCardId) {
      setActiveSection('slots');
    }
  }, [cardSettingsCardId]);

  return (
    <Dialog.Root
      open={Boolean(cardSettingsCardId)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          closeCardSettings();
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/45 backdrop-blur-[1px]" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-0 z-[61] flex h-[100dvh] w-full flex-col overflow-hidden bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-floating)] focus:outline-none md:inset-y-0 md:left-auto md:right-0 md:max-w-xl md:border-l md:border-[var(--border-subtle)]"
        >
          {/* 顶部角色卡信息栏 */}
          <div className="flex h-16 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 sm:px-5">
            <div className="flex min-w-0 items-center gap-3">
              {card?.avatar_media_id ? (
                <AuthImage
                  mediaId={card.avatar_media_id}
                  alt={card.name}
                  compact
                  className="h-9 w-9 shrink-0 rounded-full border border-[var(--border-subtle)]"
                />
              ) : (
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-sm font-semibold text-[var(--accent)]">
                  {getInitials(card?.name)}
                </div>
              )}
              <div className="min-w-0">
                <Dialog.Title className="truncate text-sm font-semibold text-[var(--text-primary)]">
                  {card ? `${card.name} · 单卡设置` : '单卡设置'}
                </Dialog.Title>
                {card && (
                  <div className="truncate font-mono text-[11px] text-[var(--text-secondary)]">
                    {card.id}
                  </div>
                )}
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="关闭单卡设置"
                className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4.5 w-4.5" />
              </button>
            </Dialog.Close>
          </div>

          {/* 4 分组切换栏 */}
          <div
            role="tablist"
            aria-label="单卡设置分组"
            className="flex shrink-0 gap-1 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 sm:px-4"
          >
            {SECTION_TABS.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeSection === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => setActiveSection(tab.id)}
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors',
                    isActive
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {tab.label}
                </button>
              );
            })}
          </div>

          {/* 内容滚动区 */}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5 sm:py-5">
            {!card ? (
              <div className="flex h-full flex-col items-center justify-center text-center text-xs text-[var(--text-secondary)]">
                未找到对应的角色卡，可能已被移除。
              </div>
            ) : (
              <>
                {activeSection === 'slots' && (
                  <div className="space-y-3">
                    <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
                      默认全部槽位跟随全局配置；你可以按需仅覆写该角色的个别槽位（例如主对话或幕后导演），保存后下一轮对话立即生效。
                    </p>
                    <ModelSlotSelector mode="card" scopeId={card.id} />
                  </div>
                )}

                {activeSection === 'trigger' && (
                  <DirectorTriggerSection card={card} />
                )}

                {activeSection === 'heartbeat' && (
                  <HeartbeatConfigSection card={card} />
                )}

                {activeSection === 'dream' && (
                  <DreamAndCompactSection card={card} />
                )}
              </>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
