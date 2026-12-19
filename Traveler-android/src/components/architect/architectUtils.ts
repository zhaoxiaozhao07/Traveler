/**
 * 角色卡构建师（Architect）移动端领域元数据、文件分组、状态色标与冲突解析工具。
 * 100% 对齐 Traveler-web/src/components/architect/architectUtils.ts 与移动端开发手册 4.5 节规范。
 */

import type {
  ArchitectDraftFileMeta,
  ArchitectMode,
  ArchitectReviewStatus,
  ArchitectSession,
  ArchitectSourceType,
  ArchitectStage,
  ModelRecord,
  ProviderSafeRecord,
} from '@/api/types';
import type { PillBadgeTone } from '@/components/ui';
import { ApiError } from '@/transport/types';

// =============================================================================
// 常量与上传校验规则
// =============================================================================

/** 酒馆角色卡单文件上传体积上限（30 MB） */
export const MAX_ST_UPLOAD_BYTES = 30 * 1024 * 1024;

/** 允许导入的酒馆角色卡 / 世界书文件扩展名 */
export const ALLOWED_ST_EXT_RE = /\.(png|json|charx)$/i;

/** 移动端草稿审核子页签标识 */
export type ArchitectDraftSubTab = 'files' | 'worldbook' | 'greetings';

/** 工具胶囊点击后的联动目标描述 */
export interface ArchitectToolNavTarget {
  kind: 'file' | 'worldbook' | 'greetings';
  path?: string;
}

// =============================================================================
// 四阶段与三种启动模式静态元数据
// =============================================================================

export interface ArchitectStageMeta {
  stage: ArchitectStage;
  title: string;
  shortTitle: string;
  description: string;
  advancePrompt: string;
  quickPrompts: ReadonlyArray<{ label: string; message: string }>;
}

export const ARCHITECT_STAGES: readonly ArchitectStageMeta[] = [
  {
    stage: 1,
    title: '蓝图诊断',
    shortTitle: '蓝图',
    description: '盘点原卡设定或灵感要点，输出已剥离项、缺失项与拟写入文件清单。',
    advancePrompt:
      '请开始阶段 1 蓝图诊断：梳理当前设定、已剥离项与适配 Traveler 缺失的关键项，并给出拟写入的目标文件清单。',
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
    advancePrompt:
      '蓝图已确认，请进入阶段 2：生成 MainAgentWorkSpace 与 BackAgentWorkSpace 核心人设、card.yaml、净化开场白并规划三视角 State/schema.json。',
    quickPrompts: [
      {
        label: '生成核心与状态',
        message:
          '蓝图已确认，请进入阶段 2：生成 MainAgentWorkSpace 与 BackAgentWorkSpace 核心人设、card.yaml、净化开场白并规划三视角 State/schema.json。',
      },
      {
        label: '优化三视角状态字段',
        message:
          '请复核当前的 State/schema.json，检查 pinned、hidden 与 visible_to_main 三视角可见性以及单轮步长上限是否合理。',
      },
      {
        label: '清洗开场白状态栏',
        message:
          '请检查并清洗全部候选开场白中残留的 HTML、折叠状态栏或前端脚本代码，确保开场白干净自然。',
      },
    ],
  },
  {
    stage: 3,
    title: '世界书分层',
    shortTitle: '世界书',
    description: '对世界书词条完成台前初始解封与幕后剧透隐藏的批量路由分层。',
    advancePrompt:
      '请进入阶段 3：检查全部世界书词条，按公开背景与隐藏剧透完成双端解封分层，并处理常驻或冗余词条。',
    quickPrompts: [
      {
        label: '批量分层世界书',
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
    advancePrompt:
      '请进入阶段 4 审核落盘：核查当前所有草稿文件、开场白与状态模板的一致性，汇总待确认的 AI 补充项并指出是否存在遗漏或剧透越界。',
    quickPrompts: [
      {
        label: '核查最终落盘清单',
        message:
          '请核查当前所有草稿文件、开场白与状态模板的一致性，指出是否存在遗漏、剧透越界或待确认的风险项。',
      },
      {
        label: '汇总 AI 补充依据',
        message:
          '请简明汇总所有标记为 AI 补充（ai_supplemented）的文件及其推演依据，方便我快速完成最终审核。',
      },
    ],
  },
] as const;

export const ARCHITECT_MODE_META: Record<
  ArchitectMode,
  { label: string; shortLabel: string; tag: string; description: string }
> = {
  import_st: {
    label: '导入酒馆角色卡',
    shortLabel: '酒馆导入',
    tag: 'PNG / JSON / CharX',
    description: '确定性解包 PNG / JSON / CharX，剥离正则与旧状态栏，无损转写世界书。',
  },
  from_scratch: {
    label: '从零灵感建卡',
    shortLabel: '从零建卡',
    tag: '四阶段共创',
    description: '由角色构想与世界观灵感出发，四阶段共创完整的 Traveler 双工作区角色卡。',
  },
  refactor: {
    label: '改造已有角色卡',
    shortLabel: '二次改造',
    tag: '无损 Diff 增量',
    description: '无损载入现有角色卡并默认锁定历史记忆，红绿 Diff 审核后增量应用更新。',
  },
};

/**
 * 获取指定阶段的元数据定义。
 */
export function getStageMeta(stage: ArchitectStage): ArchitectStageMeta {
  return ARCHITECT_STAGES.find((item) => item.stage === stage) ?? ARCHITECT_STAGES[0];
}

/**
 * 返回推进到指定下一阶段时的默认自动触发指令。
 */
export function getStageAdvancePrompt(nextStage: ArchitectStage): string {
  return getStageMeta(nextStage).advancePrompt;
}

// =============================================================================
// 虚拟草稿文件分组与状态徽标映射
// =============================================================================

export type DraftFileGroupKey =
  | 'main'
  | 'back'
  | 'state'
  | 'card_meta'
  | 'other';

export interface DraftFileGroupMeta {
  key: DraftFileGroupKey;
  label: string;
  subtitle: string;
}

/**
 * 草稿文件目录分组展示顺序（按工作区重要性分组展示）。
 */
export const DRAFT_FILE_GROUPS: readonly DraftFileGroupMeta[] = [
  { key: 'main', label: '台前演员工作区', subtitle: 'MainAgentWorkSpace/' },
  { key: 'back', label: '幕后导演工作区', subtitle: 'BackAgentWorkSpace/' },
  { key: 'state', label: '状态引擎模板', subtitle: 'State/' },
  { key: 'card_meta', label: '卡片配置', subtitle: 'card.yaml' },
  { key: 'other', label: '其他文件', subtitle: '根目录与其他' },
] as const;

/**
 * 规范化草稿文件相对路径（统一正斜杠并去除前导斜杠）。
 */
export function normalizeDraftPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 归类草稿文件所属目录分组。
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
 * 判断文件是否为 Markdown 文本格式。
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
  tone: PillBadgeTone;
  needsReview: boolean;
}

/**
 * 根据 source_type、review_status 与 is_deleted 计算移动端标准语义徽标。
 * 严格遵循开发手册色标：
 * - ai_supplemented + pending -> 琥珀色「AI 补充（待审）」
 * - converted -> 蓝色「已转写」
 * - manual -> 紫色「已编辑」
 * - approved -> 绿色「已确认」
 */
export function getDraftFileStatusBadge(
  sourceType: ArchitectSourceType,
  reviewStatus: ArchitectReviewStatus,
  isDeleted: boolean,
): FileStatusBadgeMeta {
  if (isDeleted) {
    return {
      label: '待删除',
      tone: 'danger',
      needsReview: false,
    };
  }
  if (reviewStatus === 'approved') {
    return {
      label: '已确认',
      tone: 'online',
      needsReview: false,
    };
  }
  switch (sourceType) {
    case 'ai_supplemented':
      return {
        label: 'AI 补充（待审）',
        tone: 'warn',
        needsReview: true,
      };
    case 'converted':
      return {
        label: '已转写',
        tone: 'running',
        needsReview: false,
      };
    case 'manual':
      return {
        label: '已编辑',
        tone: 'purple',
        needsReview: false,
      };
    case 'existing':
    default:
      return {
        label: '原有',
        tone: 'neutral',
        needsReview: false,
      };
  }
}

/**
 * 判断该文件是否属于尚未审核确认的 AI 补充文件。
 */
export function isPendingAiSupplementedFile(file: ArchitectDraftFileMeta): boolean {
  return (
    !file.is_deleted &&
    file.source_type === 'ai_supplemented' &&
    file.review_status !== 'approved'
  );
}

/**
 * 推导当前构建师草稿的可读标题（用于顶栏展示、头像兜底首字母与提示文案）。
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

/**
 * 推导新建或导入模式下的建议目标 card_id（可为空字符串，交由后端自动生成）。
 */
export function resolveSuggestedCardId(session: ArchitectSession): string {
  if (session.target_card_id && session.target_card_id.trim()) {
    return session.target_card_id.trim();
  }
  const bpId = session.blueprint?.card_id;
  if (typeof bpId === 'string' && bpId.trim()) {
    return bpId.trim();
  }
  return '';
}

/**
 * 将构建师工具调用事件解析为草稿审核联动跳转目标。
 */
export function resolveArchitectToolTarget(
  toolName: string,
  targetPath?: string | null,
): ArchitectToolNavTarget | null {
  if (toolName === 'classify_worldbook_entries') {
    return { kind: 'worldbook' };
  }
  if (toolName === 'update_greetings') {
    return { kind: 'greetings' };
  }
  if (targetPath && targetPath.trim()) {
    return { kind: 'file', path: normalizeDraftPath(targetPath.trim()) };
  }
  return null;
}

/**
 * 根据文件名推导上传 MIME 类型。
 */
export function guessArchitectUploadMimeType(
  fileName: string,
  fallback?: string | null,
): string {
  if (fallback && fallback.trim()) {
    return fallback.trim();
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.png')) {
    return 'image/png';
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  if (lower.endsWith('.webp')) {
    return 'image/webp';
  }
  if (lower.endsWith('.gif')) {
    return 'image/gif';
  }
  if (lower.endsWith('.json')) {
    return 'application/json';
  }
  if (lower.endsWith('.charx')) {
    return 'application/zip';
  }
  return 'application/octet-stream';
}

// =============================================================================
// 模型按供应商分组辅助
// =============================================================================

export interface GroupedModelSection {
  providerId: string;
  label: string;
  enabled: boolean;
  items: ModelRecord[];
}

/**
 * 将可用模型列表按供应商分组，便于移动端快切弹窗展示。
 */
export function groupModelsByProvider(
  models: ModelRecord[],
  providers: ProviderSafeRecord[],
): GroupedModelSection[] {
  const providerMap = new Map<string, ProviderSafeRecord>();
  for (const p of providers) {
    providerMap.set(p.id, p);
  }

  const groupMap = new Map<string, GroupedModelSection>();
  for (const model of models) {
    const provider = providerMap.get(model.provider_id);
    const enabled = provider ? provider.enabled : true;
    const baseLabel = provider ? provider.display_name : model.provider_id;
    const existing = groupMap.get(model.provider_id);
    if (existing) {
      existing.items.push(model);
    } else {
      groupMap.set(model.provider_id, {
        providerId: model.provider_id,
        label: enabled ? baseLabel : `${baseLabel}（已停用）`,
        enabled,
        items: [model],
      });
    }
  }

  return Array.from(groupMap.values());
}

// =============================================================================
// 409 冲突载荷提取工具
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
 * 识别 POST /api/v1/architect/session/start 返回的 409 脏草稿冲突。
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
 * 识别 POST /api/v1/architect/commit 返回的 409 乐观锁冲突。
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
