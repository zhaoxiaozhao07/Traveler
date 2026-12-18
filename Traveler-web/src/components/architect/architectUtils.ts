import { ApiError } from '@/api/client';
import type {
  ArchitectDraftFileMeta,
  ArchitectMode,
  ArchitectReviewStatus,
  ArchitectSession,
  ArchitectSourceType,
  ArchitectStage,
} from '@/api/types';

// =============================================================================
// 阶段与模式静态元数据
// =============================================================================

export interface ArchitectStageMeta {
  stage: ArchitectStage;
  title: string;
  shortTitle: string;
  description: string;
  quickPrompts: ReadonlyArray<{ label: string; message: string }>;
}

export const ARCHITECT_STAGES: readonly ArchitectStageMeta[] = [
  {
    stage: 1,
    title: '蓝图诊断',
    shortTitle: '蓝图诊断',
    description: '盘点原卡设定或灵感要点，输出已剥离项、缺失项与拟写入文件清单。',
    quickPrompts: [
      {
        label: '开始阶段 1 诊断',
        message:
          '请开始阶段 1 蓝图诊断：梳理当前设定、已剥离项与适配 Traveler 缺失的关键项，并给出拟写入的目标文件清单。',
      },
      {
        label: '补充人物暗线设想',
        message:
          '我想为这个角色增加更丰满的幕后暗线与阶段性关系推进节奏，请结合当前蓝图给出 2~3 个方向建议。',
      },
    ],
  },
  {
    stage: 2,
    title: '核心与状态',
    shortTitle: '核心与状态',
    description: '撰写双工作区人设、净化开场白残留代码并规划三视角状态模板。',
    quickPrompts: [
      {
        label: '进入阶段 2 生成核心与状态',
        message:
          '蓝图已确认，请进入阶段 2：生成 MainAgentWorkSpace 与 BackAgentWorkSpace 核心人设、card.yaml、净化开场白并规划三视角 State/schema.json。',
      },
      {
        label: '优化三视角状态字段',
        message:
          '请复核当前的 State/schema.json，检查 pinned、hidden 与 visible_to_main 三视角可见性以及单轮步长上限是否合理。',
      },
      {
        label: '清洗开场白残留状态栏',
        message:
          '请检查并清洗全部候选开场白中残留的 HTML、折叠状态栏或前端脚本代码，确保开场白干净自然。',
      },
    ],
  },
  {
    stage: 3,
    title: '世界书分层',
    shortTitle: '世界书分层',
    description: '对世界书词条完成台前初始解封与幕后剧透隐藏的批量路由分层。',
    quickPrompts: [
      {
        label: '进入阶段 3 批量分层世界书',
        message:
          '请进入阶段 3：检查全部世界书词条，按公开背景与隐藏剧透完成双端解封分层，并处理常驻或冗余词条。',
      },
      {
        label: '补充关键世界观词条',
        message:
          '请根据当前角色设定，按需补充带标准 YAML Frontmatter（title 与 keywords）的世界书词条，并合理划分台前与幕后层级。',
      },
    ],
  },
  {
    stage: 4,
    title: '审核落盘',
    shortTitle: '审核落盘',
    description: '确认默认开场白、复核待审 AI 补充文件并执行原子落盘。',
    quickPrompts: [
      {
        label: '核查最终落盘清单',
        message:
          '请核查当前所有草稿文件、开场白与状态模板的一致性，指出是否存在遗漏、剧透越界或待确认的风险项。',
      },
      {
        label: '逐项说明 AI 补充依据',
        message:
          '请简明汇总所有标记为 AI 补充（ai_supplemented）的文件及其推演依据，方便我快速完成最终审核。',
      },
    ],
  },
] as const;

export const ARCHITECT_MODE_META: Record<
  ArchitectMode,
  { label: string; shortLabel: string; description: string }
> = {
  import_st: {
    label: '导入酒馆角色卡',
    shortLabel: '酒馆导入',
    description: '确定性解包 PNG / JSON / CharX，剥离正则与旧状态栏，无损转写世界书。',
  },
  from_scratch: {
    label: '从零灵感建卡',
    shortLabel: '从零建卡',
    description: '由几句角色与世界观灵感出发，四阶段共创完整的 Traveler 双工作区角色卡。',
  },
  refactor: {
    label: '二次改造现有角色卡',
    shortLabel: '二次改造',
    description: '无损载入现有角色卡并默认锁定历史记忆，红绿 Diff 审核后增量应用更新。',
  },
};

export function getStageMeta(stage: ArchitectStage): ArchitectStageMeta {
  return ARCHITECT_STAGES.find((item) => item.stage === stage) ?? ARCHITECT_STAGES[0];
}

// =============================================================================
// 文件分组与状态徽标元数据
// =============================================================================

export type DraftFileGroupKey =
  | 'card_meta'
  | 'state'
  | 'main'
  | 'back'
  | 'other';

export interface DraftFileGroupMeta {
  key: DraftFileGroupKey;
  label: string;
  subtitle: string;
}

export const DRAFT_FILE_GROUPS: readonly DraftFileGroupMeta[] = [
  { key: 'card_meta', label: '卡片配置', subtitle: 'card.yaml' },
  { key: 'state', label: '状态引擎模板', subtitle: 'State/' },
  { key: 'main', label: '台前演员工作区', subtitle: 'MainAgentWorkSpace/' },
  { key: 'back', label: '幕后导演工作区', subtitle: 'BackAgentWorkSpace/' },
  { key: 'other', label: '其他文件', subtitle: '' },
] as const;

/**
 * 规范化草稿文件相对路径（统一正斜杠并移除前导斜杠）。
 */
export function normalizeDraftPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 归类草稿文件所属分组。
 */
export function classifyDraftFileGroup(relPath: string): DraftFileGroupKey {
  const norm = normalizeDraftPath(relPath);
  const lower = norm.toLowerCase();
  if (lower === 'card.yaml' || lower === 'card.yml') {
    return 'card_meta';
  }
  if (norm === 'State' || norm.startsWith('State/')) {
    return 'state';
  }
  if (norm === 'MainAgentWorkSpace' || norm.startsWith('MainAgentWorkSpace/')) {
    return 'main';
  }
  if (norm === 'BackAgentWorkSpace' || norm.startsWith('BackAgentWorkSpace/')) {
    return 'back';
  }
  return 'other';
}

/**
 * 返回文件在所属分组下的精简展示路径（去除重复的顶层目录前缀）。
 */
export function getShortDraftPath(relPath: string): string {
  const norm = normalizeDraftPath(relPath);
  if (norm.startsWith('MainAgentWorkSpace/')) {
    return norm.slice('MainAgentWorkSpace/'.length);
  }
  if (norm.startsWith('BackAgentWorkSpace/')) {
    return norm.slice('BackAgentWorkSpace/'.length);
  }
  if (norm.startsWith('State/')) {
    return norm.slice('State/'.length);
  }
  return norm;
}

/**
 * 判断文件是否为 Markdown 格式。
 */
export function isMarkdownPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    lower.endsWith('.md') ||
    lower.endsWith('.markdown') ||
    lower.endsWith('.mdx')
  );
}

/**
 * 判断文件是否为 State/schema.json。
 */
export function isStateSchemaPath(relPath: string): boolean {
  return normalizeDraftPath(relPath).toLowerCase() === 'state/schema.json';
}

export interface FileStatusBadgeMeta {
  label: string;
  className: string;
  needsReview: boolean;
}

/**
 * 根据 source_type、review_status 与 is_deleted 计算清晰的状态徽标样式。
 */
export function getDraftFileStatusBadge(
  sourceType: ArchitectSourceType,
  reviewStatus: ArchitectReviewStatus,
  isDeleted: boolean,
): FileStatusBadgeMeta {
  if (isDeleted) {
    return {
      label: '待删除',
      className:
        'bg-[var(--danger-bg)] text-[var(--danger)] border border-[var(--danger)]/30',
      needsReview: false,
    };
  }
  if (reviewStatus === 'approved') {
    return {
      label: '已确认',
      className:
        'bg-[var(--success-bg)] text-[var(--success)] border border-[var(--success)]/25',
      needsReview: false,
    };
  }
  switch (sourceType) {
    case 'ai_supplemented':
      return {
        label: 'AI 补充（待审）',
        className:
          'bg-[var(--warning-bg)] text-[var(--warning)] border border-[var(--warning)]/35',
        needsReview: true,
      };
    case 'converted':
      return {
        label: '已转写',
        className:
          'bg-sky-500/12 text-sky-700 border border-sky-500/25 dark:bg-sky-500/20 dark:text-sky-300',
        needsReview: false,
      };
    case 'manual':
      return {
        label: '已编辑',
        className:
          'bg-purple-500/12 text-purple-700 border border-purple-500/25 dark:bg-purple-500/20 dark:text-purple-300',
        needsReview: false,
      };
    case 'existing':
    default:
      return {
        label: '原有',
        className:
          'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] border border-[var(--border-subtle)]',
        needsReview: false,
      };
  }
}

/**
 * 判断该文件是否属于“尚未确认的 AI 补充文件”。
 */
export function isPendingAiSupplementedFile(file: ArchitectDraftFileMeta): boolean {
  return (
    !file.is_deleted &&
    file.source_type === 'ai_supplemented' &&
    file.review_status !== 'approved'
  );
}

/**
 * 推导当前构建师草稿的可读标题（用于头部展示、占位头像首字母与提示文案）。
 */
export function resolveSessionDisplayName(
  session: ArchitectSession,
  fallbackCardName?: string | null,
): string {
  if (fallbackCardName && fallbackCardName.trim()) {
    return fallbackCardName.trim();
  }
  const rawName = session.raw_source?.name;
  if (typeof rawName === 'string' && rawName.trim()) {
    return rawName.trim();
  }
  const bpName = session.blueprint?.card_name ?? session.blueprint?.name;
  if (typeof bpName === 'string' && bpName.trim()) {
    return bpName.trim();
  }
  if (session.target_card_id) {
    return session.target_card_id;
  }
  return '未命名角色草稿';
}

// =============================================================================
// 409 冲突结构提取工具
// =============================================================================

export interface DirtyDraftConflictInfo {
  code: 'dirty_draft_exists';
  message: string;
}

export interface CommitConflictInfo {
  code: 'commit_conflict';
  conflictFiles: string[];
  message: string;
}

/**
 * 识别 POST /session/start 返回的 409 脏草稿冲突。
 */
export function extractDirtyDraftConflict(
  err: unknown,
): DirtyDraftConflictInfo | null {
  if (!(err instanceof ApiError) || err.status !== 409) {
    return null;
  }
  if (typeof err.detail === 'object' && err.detail !== null) {
    const obj = err.detail as Record<string, unknown>;
    if (obj.code === 'dirty_draft_exists') {
      return {
        code: 'dirty_draft_exists',
        message:
          typeof obj.message === 'string' && obj.message.trim()
            ? obj.message.trim()
            : '当前存在尚未落盘的构建师草稿，开启新任务将覆盖现有进度。',
      };
    }
  }
  return null;
}

/**
 * 识别 POST /commit 返回的 409 乐观锁冲突。
 */
export function extractCommitConflict(err: unknown): CommitConflictInfo | null {
  if (!(err instanceof ApiError) || err.status !== 409) {
    return null;
  }
  if (typeof err.detail === 'object' && err.detail !== null) {
    const obj = err.detail as Record<string, unknown>;
    if (obj.code === 'commit_conflict') {
      const files = Array.isArray(obj.conflict_files)
        ? obj.conflict_files.filter((item): item is string => typeof item === 'string')
        : [];
      return {
        code: 'commit_conflict',
        conflictFiles: files,
        message:
          typeof obj.message === 'string' && obj.message.trim()
            ? obj.message.trim()
            : '检测到目标角色卡在改造期间发生了新的文件变动，应用更新可能覆盖近期对话产生的内容。',
      };
    }
  }
  return null;
}
