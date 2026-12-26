import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { Controller, useFieldArray, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import * as Switch from '@radix-ui/react-switch';
import {
  AlertCircle,
  AlertTriangle,
  Blocks,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Edit3,
  Eye,
  EyeOff,
  FileText,
  FolderInput,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Info,
  KeyRound,
  Loader2,
  Lock,
  Plug,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import {
  deleteMcpServer,
  deleteSkill,
  getSkillDetail,
  importSkillsFolder,
  listMcpServers,
  listSkills,
  queryKeys,
  reconnectMcpServer,
  refreshSkills,
  reloadMcpServers,
  setMcpServerEnabled,
  setMcpToolEnabled,
  upsertMcpServer,
  type SkillUploadItem,
} from '@/api/endpoints';
import type {
  CardRecord,
  MCPServerConfigPayload,
  MCPServerRecord,
  MCPServerStatus,
  SkillIssue,
  SkillRecord,
} from '@/api/types';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

export interface CapabilitiesViewProps {
  cards: CardRecord[];
}

type CapabilitiesTab = 'skills' | 'mcp';
type SkillScopeMode = 'global' | 'card';

const MCP_STATUS_META: Record<
  MCPServerStatus,
  { label: string; dotClass: string; badgeClass: string }
> = {
  connected: {
    label: '已连接',
    dotClass: 'bg-[var(--success)]',
    badgeClass: 'bg-[var(--success-bg)] text-[var(--success)]',
  },
  connecting: {
    label: '连接中',
    dotClass: 'bg-[var(--accent)] animate-pulse',
    badgeClass: 'bg-[var(--accent-soft)] text-[var(--accent)]',
  },
  degraded: {
    label: '降级运行',
    dotClass: 'bg-[var(--warning)]',
    badgeClass: 'bg-[var(--warning-bg)] text-[var(--warning)]',
  },
  standby: {
    label: '待机探活',
    dotClass: 'bg-[var(--warning)]/80 animate-pulse',
    badgeClass: 'bg-[var(--warning-bg)] text-[var(--warning)]',
  },
  failed: {
    label: '连接失败',
    dotClass: 'bg-[var(--danger)]',
    badgeClass: 'bg-[var(--danger-bg)] text-[var(--danger)]',
  },
  stopped: {
    label: '已停止',
    dotClass: 'bg-[var(--text-secondary)]/60',
    badgeClass: 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
  },
};

const EXPOSE_ROLE_OPTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'main', label: '演员（main）' },
  { id: 'back', label: '导演（back）' },
  { id: 'media_worker', label: '生图（media_worker）' },
];

function formatExposeRole(role: string): string {
  if (role === 'main') {
    return '演员（main）';
  }
  if (role === 'back') {
    return '导演（back）';
  }
  if (role === 'media_worker') {
    return '生图（media_worker）';
  }
  return role;
}

function getIssueStyle(level: SkillIssue['level']) {
  if (level === 'error') {
    return {
      icon: AlertCircle,
      boxClass:
        'border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/55 text-[var(--danger)]',
      label: '错误',
    };
  }
  if (level === 'warning') {
    return {
      icon: AlertTriangle,
      boxClass:
        'border-[color-mix(in_srgb,var(--warning)_35%,var(--border-subtle))] bg-[var(--warning-bg)]/60 text-[var(--warning)]',
      label: '警告',
    };
  }
  return {
    icon: Info,
    boxClass:
      'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
    label: '提示',
  };
}

/** 后端序列化敏感 MCP env/headers 时返回的脱敏占位符，原样回传可保留后端原始密钥 */
const REDACTED_SECRET_PLACEHOLDER = '***';

interface KeyValueEntry {
  key: string;
  value: string;
  isMasked: boolean;
  originalKey: string;
}

const keyValueEntrySchema = z.object({
  key: z.string(),
  value: z.string(),
  isMasked: z.boolean(),
  originalKey: z.string(),
});

/**
 * 校验 MCP env / headers 键值对条目列表，拦截空键、重复键与改名后未重填脱敏值的情况。
 */
function validateKeyValueEntries(
  entries: KeyValueEntry[],
  fieldPath: 'headers' | 'env',
  fieldLabel: string,
  ctx: z.RefinementCtx,
): void {
  const seenKeys = new Map<string, number>();
  entries.forEach((entry, index) => {
    const trimmedKey = entry.key.trim();
    const trimmedVal = entry.value.trim();

    if (!trimmedKey && !trimmedVal && !entry.isMasked) {
      return;
    }

    if (!trimmedKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [fieldPath, index, 'key'],
        message: `请填写${fieldLabel}键名或删除该空行`,
      });
      return;
    }

    const dedupeKey = fieldPath === 'headers' ? trimmedKey.toLowerCase() : trimmedKey;
    if (seenKeys.has(dedupeKey)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [fieldPath, index, 'key'],
        message: `${fieldLabel}键名「${trimmedKey}」重复`,
      });
    } else {
      seenKeys.set(dedupeKey, index);
    }

    if (entry.isMasked && trimmedKey !== entry.originalKey && !trimmedVal) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [fieldPath, index, 'value'],
        message: '已修改原脱敏项的键名，请重新填写对应密钥或值',
      });
    }
  });
}

const mcpServerFormSchema = z
  .object({
    serverId: z
      .string()
      .trim()
      .min(1, '请输入 MCP Server 标识 ID（例如 fetch、filesystem、draw-studio）')
      .refine(
        (v) => !v.includes('__') && !/[\s/\\]/.test(v),
        'Server ID 不能包含空格、斜杠或双下划线（__）',
      ),
    transport: z.enum(['stdio', 'streamable_http']),
    enabled: z.boolean(),
    url: z.string(),
    headers: z.array(keyValueEntrySchema),
    command: z.string(),
    argsText: z.string(),
    env: z.array(keyValueEntrySchema),
    cwd: z.string(),
    exposeTo: z.array(z.string()),
    imageToolsText: z.string(),
    readTimeout: z
      .number({ invalid_type_error: '请输入有效的调用超时秒数（5-600）' })
      .int('调用超时必须为整数秒')
      .min(5, '调用超时不能少于 5 秒')
      .max(600, '调用超时不能超过 600 秒'),
    reconnectPolicy: z.enum(['auto_disable', 'standby_probe']),
    probeInterval: z
      .number({ invalid_type_error: '请输入有效的探活间隔秒数（10-600）' })
      .int('探活间隔必须为整数秒')
      .min(10, '探活间隔不能少于 10 秒')
      .max(600, '探活间隔不能超过 600 秒'),
  })
  .superRefine((data, ctx) => {
    if (data.transport === 'streamable_http') {
      const cleanedUrl = data.url.trim();
      if (!/^https?:\/\/.+/i.test(cleanedUrl)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['url'],
          message:
            'Streamable HTTP 协议必须填写以 http:// 或 https:// 开头的服务地址',
        });
      }
      validateKeyValueEntries(data.headers, 'headers', '请求头', ctx);
    } else {
      if (!data.command.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['command'],
          message: 'Stdio 协议必须填写启动命令（例如 npx、uvx、python）',
        });
      }
      validateKeyValueEntries(data.env, 'env', '环境变量', ctx);
    }
  });

type McpServerFormValues = z.infer<typeof mcpServerFormSchema>;

/**
 * 将后端返回的 env/headers 字典转为表单条目数组：
 * 对后端返回的脱敏占位符（***）标记为 isMasked，输入框留空并以掩码占位展示。
 */
function recordToKeyValueEntries(
  record?: Record<string, string>,
): KeyValueEntry[] {
  if (!record) {
    return [];
  }
  return Object.entries(record).map(([key, rawVal]) => {
    const val = rawVal ?? '';
    const isMasked = val.trim() === REDACTED_SECRET_PLACEHOLDER;
    return {
      key,
      value: isMasked ? '' : val,
      isMasked,
      originalKey: key,
    };
  });
}

/**
 * 将表单键值对条目组装为提交给后端的字典：
 * 对未修改的脱敏条目自动回传原掩码占位符（***），由后端保留原明文密钥不被覆写。
 */
function keyValueEntriesToRecord(
  entries: KeyValueEntry[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const trimmedKey = entry.key.trim();
    if (!trimmedKey) {
      continue;
    }
    const trimmedVal = entry.value.trim();
    if (
      entry.isMasked &&
      trimmedKey === entry.originalKey &&
      (trimmedVal === '' || trimmedVal === REDACTED_SECRET_PLACEHOLDER)
    ) {
      out[trimmedKey] = REDACTED_SECRET_PLACEHOLDER;
    } else {
      out[trimmedKey] = entry.value;
    }
  }
  return out;
}

// =============================================================================
// 区域 1：Skills 技能中心（支持全量刷新同步软链接 + 文件夹递归导入）
// =============================================================================

interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (cb: (f: File) => void, err?: (e: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      cb: (entries: FileSystemEntryLike[]) => void,
      err?: (e: unknown) => void,
    ) => void;
  };
}

async function readAllDirectoryEntries(
  dirEntry: FileSystemEntryLike,
): Promise<FileSystemEntryLike[]> {
  if (!dirEntry.createReader) {
    return [];
  }
  const reader = dirEntry.createReader();
  const all: FileSystemEntryLike[] = [];
  while (true) {
    const batch = await new Promise<FileSystemEntryLike[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (!batch || batch.length === 0) {
      break;
    }
    all.push(...batch);
  }
  return all;
}

async function collectEntriesRecursive(
  entry: FileSystemEntryLike,
  prefix = '',
): Promise<SkillUploadItem[]> {
  const currentPath = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((resolve, reject) => {
      entry.file?.(resolve, reject);
    });
    return [{ file, relativePath: currentPath }];
  }
  if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry);
    const out: SkillUploadItem[] = [];
    for (const child of children) {
      const sub = await collectEntriesRecursive(child, currentPath);
      out.push(...sub);
    }
    return out;
  }
  return [];
}

function summarizeSelectedSkills(items: SkillUploadItem[]): {
  skillRoots: string[];
  subdirs: string[];
  hasSkillMd: boolean;
} {
  const roots = new Set<string>();
  const subdirs = new Set<string>();
  let hasSkillMd = false;
  for (const item of items) {
    const norm = item.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = norm.split('/').filter(Boolean);
    if (parts.length === 0) {
      continue;
    }
    if (parts[parts.length - 1].toLowerCase() === 'skill.md') {
      hasSkillMd = true;
      roots.add(parts.length >= 2 ? parts[parts.length - 2] : '(当前目录)');
    }
    if (parts.length > 2) {
      subdirs.add(parts.slice(1, -1).join('/'));
    }
  }
  return {
    skillRoots: Array.from(roots).sort(),
    subdirs: Array.from(subdirs).sort(),
    hasSkillMd,
  };
}

function SkillsSection({ cards }: { cards: CardRecord[] }) {
  const queryClient = useQueryClient();
  const directorDebugMode = useUIStore((s) => s.directorDebugMode);
  const [scopeMode, setScopeMode] = useState<SkillScopeMode>('global');
  const [selectedCardId, setSelectedCardId] = useState<string>(
    () => cards[0]?.id ?? '',
  );
  const [agentScope, setAgentScope] = useState<'main' | 'back'>('main');

  // 文件夹导入面板状态
  const [importOpen, setImportOpen] = useState(false);
  const [importScope, setImportScope] = useState<SkillScopeMode>('global');
  const [importCardId, setImportCardId] = useState<string>(
    () => cards[0]?.id ?? '',
  );
  const [importAgent, setImportAgent] = useState<'main' | 'back' | 'both'>('main');
  const [importOverwrite, setImportOverwrite] = useState(false);
  const [selectedUploadItems, setSelectedUploadItems] = useState<SkillUploadItem[]>(
    [],
  );
  const [isDraggingFolder, setIsDraggingFolder] = useState(false);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const [inspectSkillName, setInspectSkillName] = useState<string | null>(null);
  const [inspectFilePath, setInspectFilePath] = useState<string>('');
  const [deleteSkillTarget, setDeleteSkillTarget] = useState<SkillRecord | null>(
    null,
  );

  // 严格防剧透隔离守卫：关闭导演调试视角时立即撤回 back 工作区选中状态，避免任何导演技能泄露
  useEffect(() => {
    if (!directorDebugMode) {
      if (agentScope === 'back') {
        setAgentScope('main');
      }
      if (importAgent !== 'main') {
        setImportAgent('main');
      }
    }
  }, [directorDebugMode, agentScope, importAgent]);

  // 保证角色卡列表异步加载后有默认选中项
  useEffect(() => {
    if (!selectedCardId && cards.length > 0) {
      setSelectedCardId(cards[0].id);
    }
    if (!importCardId && cards.length > 0) {
      setImportCardId(cards[0].id);
    }
  }, [cards, selectedCardId, importCardId]);

  // 双重防剧透防线：非导演视角下强制锁定查询与导入目标为演员工作区（main）
  const effectiveAgentScope: 'main' | 'back' = directorDebugMode
    ? agentScope
    : 'main';
  const effectiveImportAgent: 'main' | 'back' | 'both' = directorDebugMode
    ? importAgent
    : 'main';

  const queryParams = useMemo(() => {
    if (scopeMode === 'global') {
      return undefined;
    }
    return {
      card_id: selectedCardId || undefined,
      agent: effectiveAgentScope,
    };
  }, [scopeMode, selectedCardId, effectiveAgentScope]);

  const {
    data: skills = [],
    isLoading,
    isFetching,
    error,
  } = useQuery({
    queryKey: queryKeys.skills(queryParams),
    queryFn: () => listSkills(queryParams),
    enabled: scopeMode === 'global' || Boolean(selectedCardId),
    staleTime: 20_000,
  });

  const refreshMutation = useMutation({
    mutationFn: () => refreshSkills(queryParams),
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.skills(queryParams), res.skills);
      void queryClient.invalidateQueries({ queryKey: ['skills'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(
        `已刷新 Skills（同步 ${res.synced_cards} 张角色卡，共发现 ${res.count} 个技能）`,
      );
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '刷新 Skills 失败');
    },
  });

  const importMutation = useMutation({
    mutationFn: () =>
      importSkillsFolder({
        target_scope: importScope,
        card_id: importScope === 'card' ? importCardId : undefined,
        agent: importScope === 'card' ? effectiveImportAgent : undefined,
        overwrite: importOverwrite,
        items: selectedUploadItems,
      }),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['skills'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      // 自动切到刚导入的目标作用域便于立刻查看（非导演视角禁止跳入 back）
      if (res.target_scope === 'global') {
        setScopeMode('global');
      } else if (res.card_id) {
        setScopeMode('card');
        setSelectedCardId(res.card_id);
        setAgentScope(
          directorDebugMode && res.agent === 'back' ? 'back' : 'main',
        );
      }
      const names = res.imported_skills.map((s) => s.name).join('、');
      toast.success(
        `成功导入 ${res.imported_count} 个技能（${names}，共 ${res.total_files} 个文件）`,
      );
      setSelectedUploadItems([]);
      setImportOpen(false);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '导入 Skill 文件夹失败');
    },
  });

  const skillDetailQuery = useQuery({
    queryKey: [
      'skills',
      'detail',
      inspectSkillName,
      scopeMode,
      selectedCardId,
      effectiveAgentScope,
      inspectFilePath,
    ],
    queryFn: () =>
      getSkillDetail({
        name: inspectSkillName!,
        card_id: scopeMode === 'card' ? selectedCardId : undefined,
        agent: scopeMode === 'card' ? effectiveAgentScope : undefined,
        file_path: inspectFilePath || undefined,
      }),
    enabled: Boolean(inspectSkillName),
    staleTime: 15_000,
  });

  const deleteSkillMutation = useMutation({
    mutationFn: (skill: SkillRecord) =>
      deleteSkill({
        name: skill.name,
        scope: scopeMode,
        card_id: scopeMode === 'card' ? selectedCardId : undefined,
        agent: scopeMode === 'card' ? effectiveAgentScope : undefined,
      }),
    onSuccess: (res) => {
      setDeleteSkillTarget(null);
      queryClient.setQueryData(queryKeys.skills(queryParams), res.skills);
      void queryClient.invalidateQueries({ queryKey: ['skills'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      toast.success(`已删除技能「${res.name}」`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除技能失败');
    },
  });

  const uploadPreview = useMemo(
    () => summarizeSelectedSkills(selectedUploadItems),
    [selectedUploadItems],
  );

  const handleFolderInputChange = (files: FileList | null) => {
    if (!files || files.length === 0) {
      return;
    }
    const items: SkillUploadItem[] = [];
    for (const file of Array.from(files)) {
      const rel =
        (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
        file.name;
      items.push({ file, relativePath: rel });
    }
    setSelectedUploadItems(items);
  };

  const handleFolderDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFolder(false);
    const dtItems = Array.from(e.dataTransfer.items ?? []);
    const collected: SkillUploadItem[] = [];

    for (const dtItem of dtItems) {
      const getEntry = (
        dtItem as DataTransferItem & {
          webkitGetAsEntry?: () => FileSystemEntryLike | null;
        }
      ).webkitGetAsEntry;
      if (typeof getEntry === 'function') {
        const entry = getEntry.call(dtItem);
        if (entry) {
          const sub = await collectEntriesRecursive(entry);
          collected.push(...sub);
          continue;
        }
      }
      const f = dtItem.getAsFile();
      if (f) {
        collected.push({ file: f, relativePath: f.name });
      }
    }

    if (collected.length > 0) {
      setSelectedUploadItems(collected);
    } else {
      toast.warning('未能读取拖入的文件夹内容，请改用“选择文件夹”按钮');
    }
  };

  const isBusy =
    isFetching || refreshMutation.isPending || importMutation.isPending;

  return (
    <div className="space-y-4">
      {/* 作用域切换与刷新控制栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
            <button
              type="button"
              onClick={() => setScopeMode('global')}
              className={cn(
                'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                scopeMode === 'global'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              全局共享 Skills
            </button>
            <button
              type="button"
              disabled={cards.length === 0}
              onClick={() => setScopeMode('card')}
              className={cn(
                'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-45',
                scopeMode === 'card'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              角色卡工作区 Skills
            </button>
          </div>

          {scopeMode === 'card' && cards.length > 0 && (
            <>
              <select
                aria-label="选择角色卡"
                value={selectedCardId}
                onChange={(e) => setSelectedCardId(e.target.value)}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                {cards.map((card) => (
                  <option key={card.id} value={card.id}>
                    {card.name}
                  </option>
                ))}
              </select>

              <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
                <button
                  type="button"
                  onClick={() => setAgentScope('main')}
                  className={cn(
                    'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors',
                    effectiveAgentScope === 'main'
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  演员工作区（main）
                </button>
                {directorDebugMode && (
                  <button
                    type="button"
                    onClick={() => setAgentScope('back')}
                    className={cn(
                      'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors',
                      effectiveAgentScope === 'back'
                        ? 'bg-[var(--director-warn-bg)] text-[var(--director-warn)]'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    导演工作区（back）
                  </button>
                )}
              </div>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              if (!importOpen) {
                setImportScope(scopeMode);
                if (selectedCardId) {
                  setImportCardId(selectedCardId);
                }
                setImportAgent(effectiveAgentScope);
              }
              setImportOpen((v) => !v);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
          >
            <FolderInput className="h-3.5 w-3.5 text-[var(--accent)]" />
            导入 Skill 文件夹
          </button>

          <button
            type="button"
            onClick={() => refreshMutation.mutate()}
            disabled={isBusy}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:opacity-50 dark:text-[#131314]"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', isBusy && 'animate-spin')} />
            刷新 Skills
          </button>
        </div>
      </div>

      {/* 单卡工作区防剧透隔离提示（与右侧工作区抽屉一致） */}
      {scopeMode === 'card' && !directorDebugMode && (
        <div className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3.5 py-2 text-xs text-[var(--text-secondary)]">
          <EyeOff className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
          <span>
            防剧透模式：已隐藏单卡导演工作区（back）Skills。如需查看或导入导演侧技能，请先开启顶部「导演视角」。
          </span>
        </div>
      )}

      {/* Skill 文件夹递归导入面板 */}
      {importOpen && (
        <div className="rounded-2xl border border-[color-mix(in_srgb,var(--accent)_35%,var(--border-subtle))] bg-[var(--bg-card)] p-4 sm:p-5">
          <div className="mb-3.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FolderInput className="h-4 w-4 text-[var(--accent)]" />
              <div>
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  导入本地 Skill 文件夹
                </h3>
                <p className="text-[11px] text-[var(--text-secondary)]">
                  选中单个 Skill 文件夹或包含多个 Skill 的汇总目录，自动递归保留全部子文件夹（如 scripts/、references/、assets/）
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setImportOpen(false)}
              aria-label="关闭导入面板"
              className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {/* 导入目标作用域 */}
            <div className="sm:col-span-2">
              <div className="mb-1.5 text-xs font-medium text-[var(--text-secondary)]">
                导入目标位置
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
                  <button
                    type="button"
                    onClick={() => setImportScope('global')}
                    className={cn(
                      'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                      importScope === 'global'
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    全局共享（所有角色卡可用）
                  </button>
                  <button
                    type="button"
                    disabled={cards.length === 0}
                    onClick={() => setImportScope('card')}
                    className={cn(
                      'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-45',
                      importScope === 'card'
                        ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    角色卡专属
                  </button>
                </div>

                {importScope === 'card' && cards.length > 0 && (
                  <>
                    <select
                      aria-label="选择目标角色卡"
                      value={importCardId}
                      onChange={(e) => setImportCardId(e.target.value)}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    >
                      {cards.map((card) => (
                        <option key={card.id} value={card.id}>
                          {card.name}
                        </option>
                      ))}
                    </select>

                    <select
                      aria-label="选择目标工作区"
                      value={effectiveImportAgent}
                      onChange={(e) =>
                        setImportAgent(e.target.value as 'main' | 'back' | 'both')
                      }
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    >
                      <option value="main">演员工作区（main）</option>
                      {directorDebugMode && (
                        <>
                          <option value="back">导演工作区（back）</option>
                          <option value="both">演员与导演双侧同时导入</option>
                        </>
                      )}
                    </select>
                  </>
                )}
              </div>
            </div>

            {/* 拖拽 / 选择文件夹区 */}
            <div className="sm:col-span-2">
              <input
                ref={folderInputRef}
                type="file"
                multiple
                className="hidden"
                {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
                onChange={(e) => {
                  handleFolderInputChange(e.target.files);
                  e.target.value = '';
                }}
              />
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingFolder(true);
                }}
                onDragLeave={() => setIsDraggingFolder(false)}
                onDrop={(e) => void handleFolderDrop(e)}
                className={cn(
                  'flex flex-col items-center justify-center rounded-2xl border border-dashed px-4 py-6 text-center transition-colors',
                  isDraggingFolder
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]',
                )}
              >
                <FolderOpen className="h-7 w-7 text-[var(--accent)]" />
                <div className="mt-2 text-xs font-medium text-[var(--text-primary)]">
                  将 Skill 文件夹拖拽至此，或点击下方按钮选择文件夹
                </div>
                <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                  支持导入整个文件夹及任意深度子目录，自动过滤 .git / __pycache__ / node_modules
                </p>
                <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => folderInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-[var(--accent)]" />
                    选择文件夹
                  </button>
                  {selectedUploadItems.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setSelectedUploadItems([])}
                      className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:text-[var(--danger)]"
                    >
                      清空已选
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* 选中预览摘要 */}
            {selectedUploadItems.length > 0 && (
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs sm:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-[var(--text-primary)]">
                    已扫描 {selectedUploadItems.length} 个文件
                    {uploadPreview.skillRoots.length > 0
                      ? ` · 识别到 ${uploadPreview.skillRoots.length} 个技能：${uploadPreview.skillRoots.join('、')}`
                      : ''}
                  </span>
                  {uploadPreview.hasSkillMd ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--success)]">
                      <CheckCircle2 className="h-3 w-3" />
                      已检测到 SKILL.md
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--danger-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--danger)]">
                      <AlertCircle className="h-3 w-3" />
                      未检测到 SKILL.md
                    </span>
                  )}
                </div>
                {uploadPreview.subdirs.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[11px] text-[var(--text-secondary)]">
                    <span>包含子目录：</span>
                    {uploadPreview.subdirs.slice(0, 8).map((sd) => (
                      <span
                        key={sd}
                        className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px]"
                      >
                        {sd}/
                      </span>
                    ))}
                    {uploadPreview.subdirs.length > 8 && (
                      <span>等 {uploadPreview.subdirs.length} 个目录</span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 覆盖选项与提交按钮 */}
            <div className="flex flex-wrap items-center justify-between gap-3 sm:col-span-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={importOverwrite}
                  onChange={(e) => setImportOverwrite(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                />
                <span>覆盖已存在的同名技能</span>
              </label>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setImportOpen(false)}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={
                    importMutation.isPending ||
                    selectedUploadItems.length === 0 ||
                    !uploadPreview.hasSkillMd ||
                    (importScope === 'card' && !importCardId)
                  }
                  onClick={() => importMutation.mutate()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:opacity-50 dark:text-[#131314]"
                >
                  {importMutation.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Upload className="h-3.5 w-3.5" />
                  )}
                  确认导入
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Skill 卡片列表 */}
      {error ? (
        <div className="rounded-2xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 p-4 text-xs text-[var(--danger)]">
          获取技能列表失败：{error instanceof Error ? error.message : '未知错误'}
        </div>
      ) : isLoading ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="h-44 animate-pulse rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]"
            />
          ))}
        </div>
      ) : skills.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/40 px-6 py-14 text-center">
          <Sparkles className="h-7 w-7 text-[var(--text-secondary)]/65" />
          <div className="mt-2.5 text-sm font-semibold text-[var(--text-primary)]">
            当前作用域暂无已发现的 Skill
          </div>
          <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--text-secondary)]">
            将包含合法 <code className="font-mono">SKILL.md</code> 的技能目录放入全局{' '}
            <code className="font-mono">MainWorkSpace/Skills/</code> 或角色工作区{' '}
            <code className="font-mono">Skills/</code> 子目录后，点击右上角「刷新 Skills」同步生效。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {skills.map((skill) => {
            const extraMetaEntries = Object.entries(skill.metadata ?? {});
            const hasErrors = skill.issues.some((i) => i.level === 'error');
            const hasWarnings = skill.issues.some((i) => i.level === 'warning');

            return (
              <article
                key={`${skill.name}-${skill.is_shared ? 'shared' : 'local'}`}
                className="flex flex-col rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4"
              >
                {/* 头部名称与徽标 */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-sm font-semibold text-[var(--text-primary)]">
                        {skill.name}
                      </span>
                      <span
                        className={cn(
                          'rounded-full px-2 py-0.5 text-[10px] font-medium',
                          skill.is_shared
                            ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                            : 'bg-[var(--success-bg)] text-[var(--success)]',
                        )}
                      >
                        {skill.is_shared ? '全局共享' : '角色专属'}
                      </span>
                    </div>
                  </div>

                  {skill.issues.length === 0 ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--success-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--success)]">
                      <CheckCircle2 className="h-3 w-3" />
                      校验通过
                    </span>
                  ) : (
                    <span
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium',
                        hasErrors
                          ? 'bg-[var(--danger-bg)] text-[var(--danger)]'
                          : hasWarnings
                            ? 'bg-[var(--warning-bg)] text-[var(--warning)]'
                            : 'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                      )}
                    >
                      <AlertTriangle className="h-3 w-3" />
                      {skill.issues.length} 项提示
                    </span>
                  )}
                </div>

                {/* L1 描述 */}
                <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                  {skill.description || '未提供技能描述'}
                </p>

                {/* L1 结构化元数据 */}
                <div className="mt-3 space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[11px]">
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    <div>
                      <span className="text-[var(--text-secondary)]">许可证：</span>
                      <span className="font-mono text-[var(--text-primary)]">
                        {skill.license || '-'}
                      </span>
                    </div>
                    <div>
                      <span className="text-[var(--text-secondary)]">兼容性：</span>
                      <span className="text-[var(--text-primary)]">
                        {skill.compatibility || '-'}
                      </span>
                    </div>
                  </div>

                  {skill.allowed_tools && (
                    <div className="flex items-start gap-1.5 border-t border-[var(--border-subtle)]/60 pt-2">
                      <Wrench className="mt-0.5 h-3 w-3 shrink-0 text-[var(--accent)]" />
                      <div className="min-w-0 flex-1">
                        <span className="text-[var(--text-secondary)]">
                          允许工具：
                        </span>
                        <span className="break-all font-mono text-[var(--text-primary)]">
                          {skill.allowed_tools}
                        </span>
                      </div>
                    </div>
                  )}

                  {skill.allowed_env.length > 0 && (
                    <div className="flex items-start gap-1.5 border-t border-[var(--border-subtle)]/60 pt-2">
                      <KeyRound className="mt-0.5 h-3 w-3 shrink-0 text-[var(--accent)]" />
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="text-[var(--text-secondary)]">
                          环境变量白名单：
                        </span>
                        {skill.allowed_env.map((envKey) => (
                          <span
                            key={envKey}
                            className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-primary)]"
                          >
                            {envKey}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {extraMetaEntries.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 border-t border-[var(--border-subtle)]/60 pt-2">
                      {extraMetaEntries.map(([k, v]) => (
                        <span
                          key={k}
                          className="rounded bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                        >
                          {k}: {v}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {/* 校验问题列表 */}
                {skill.issues.length > 0 && (
                  <div className="mt-3 space-y-1.5">
                    {skill.issues.map((issue, idx) => {
                      const style = getIssueStyle(issue.level);
                      const IssueIcon = style.icon;
                      return (
                        <div
                          key={idx}
                          className={cn(
                            'flex items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px]',
                            style.boxClass,
                          )}
                        >
                          <IssueIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span className="break-words leading-relaxed">
                            <strong className="mr-1">[{style.label}]</strong>
                            {issue.message}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* 底部操作条：查看源码 + 删除 */}
                <div className="mt-auto flex items-center justify-end gap-2 border-t border-[var(--border-subtle)]/70 pt-3">
                  <button
                    type="button"
                    onClick={() => {
                      setInspectFilePath('');
                      setInspectSkillName(skill.name);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <Eye className="h-3 w-3 text-[var(--accent)]" />
                    <span>查看源码</span>
                  </button>
                  {!(scopeMode === 'card' && skill.is_shared) && (
                    <button
                      type="button"
                      onClick={() => setDeleteSkillTarget(skill)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--danger)]/35 bg-[var(--danger-bg)]/45 px-2.5 py-1 text-[11px] font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger-bg)]"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>删除</span>
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Skill 源码与附属文件查看弹窗 */}
      <Dialog.Root
        open={Boolean(inspectSkillName)}
        onOpenChange={(open) => {
          if (!open) {
            setInspectSkillName(null);
            setInspectFilePath('');
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[1px]" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-[71] flex max-h-[84vh] w-[calc(100%-2rem)] max-w-3xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-floating)] focus:outline-none">
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
              <div className="min-w-0">
                <Dialog.Title className="truncate font-mono text-sm font-semibold text-[var(--text-primary)]">
                  Skill 源码 · {inspectSkillName}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-[var(--text-secondary)]">
                  查阅 SKILL.md 规范与目录内附属脚本/参考文件
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="关闭源码窗口"
                  className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </Dialog.Close>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-5 text-xs">
              {skillDetailQuery.isLoading ? (
                <div className="flex h-40 items-center justify-center gap-2 text-[var(--text-secondary)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                  <span>正在加载 Skill 源码…</span>
                </div>
              ) : skillDetailQuery.error ? (
                <div className="rounded-xl border border-[var(--danger)]/35 bg-[var(--danger-bg)]/50 p-3 text-[var(--danger)]">
                  {skillDetailQuery.error instanceof Error
                    ? skillDetailQuery.error.message
                    : '加载失败'}
                </div>
              ) : skillDetailQuery.data ? (
                <div className="space-y-3">
                  {skillDetailQuery.data.files.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => setInspectFilePath('')}
                        className={cn(
                          'inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 font-mono text-[11px]',
                          !inspectFilePath
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <FileText className="h-3 w-3" />
                        SKILL.md
                      </button>
                      {skillDetailQuery.data.files
                        .filter((f) => f.path.toLowerCase() !== 'skill.md')
                        .map((f) => (
                          <button
                            key={f.path}
                            type="button"
                            onClick={() => setInspectFilePath(f.path)}
                            className={cn(
                              'inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 font-mono text-[11px]',
                              inspectFilePath === f.path
                                ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                            )}
                          >
                            {f.path}
                          </button>
                        ))}
                    </div>
                  )}

                  <pre className="max-h-[54vh] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)]">
                    {inspectFilePath
                      ? skillDetailQuery.data.selected_file_content ?? ''
                      : skillDetailQuery.data.skill_md}
                  </pre>
                </div>
              ) : null}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 删除 Skill 二次确认 */}
      <ConfirmDialog
        open={Boolean(deleteSkillTarget)}
        onOpenChange={(open) => {
          if (!open && !deleteSkillMutation.isPending) {
            setDeleteSkillTarget(null);
          }
        }}
        variant="danger"
        title={
          deleteSkillTarget
            ? `确认删除技能「${deleteSkillTarget.name}」？`
            : '确认删除技能？'
        }
        description={
          scopeMode === 'global'
            ? '将删除全局共享技能目录，并自动清理所有角色卡工作区中的共享软链接并重建提示词缓存。'
            : '将删除当前角色卡工作区中的专属技能目录并刷新提示词缓存。'
        }
        confirmText="确认删除"
        cancelText="取消"
        loading={deleteSkillMutation.isPending}
        onConfirm={() => {
          if (deleteSkillTarget) {
            deleteSkillMutation.mutate(deleteSkillTarget);
          }
        }}
      />
    </div>
  );
}

// =============================================================================
// 区域 2：MCP Server 在线配置编辑器（react-hook-form + zod + 脱敏密钥保护）
// =============================================================================

function McpServerEditorCard({
  editingServer,
  onClose,
  onSaved,
}: {
  editingServer: MCPServerRecord | null;
  onClose: () => void;
  onSaved: (servers: MCPServerRecord[]) => void;
}) {
  const isEdit = Boolean(editingServer);
  const existingCfg = editingServer?.config;
  const [submitError, setSubmitError] = useState<string | null>(null);

  const defaultValues = useMemo<McpServerFormValues>(
    () => ({
      serverId: editingServer?.id ?? '',
      transport:
        existingCfg?.transport ?? editingServer?.transport ?? 'streamable_http',
      enabled: existingCfg?.enabled ?? editingServer?.enabled ?? true,
      url: existingCfg?.url ?? '',
      headers: recordToKeyValueEntries(existingCfg?.headers),
      command: existingCfg?.command ?? '',
      argsText: (existingCfg?.args ?? []).join('\n'),
      env: recordToKeyValueEntries(existingCfg?.env),
      cwd: existingCfg?.cwd ?? '',
      exposeTo: existingCfg?.expose_to ??
        editingServer?.expose_to ?? ['main', 'back'],
      imageToolsText: (existingCfg?.image_tools ?? []).join(', '),
      readTimeout: existingCfg?.read_timeout_seconds ?? 60,
      reconnectPolicy:
        existingCfg?.reconnect_policy ??
        editingServer?.reconnect_policy ??
        'auto_disable',
      probeInterval: Math.round(
        existingCfg?.probe_interval_seconds ??
          editingServer?.probe_interval_seconds ??
          60,
      ),
    }),
    [editingServer, existingCfg],
  );

  const {
    register,
    control,
    handleSubmit,
    watch,
    setValue,
    clearErrors,
    formState: { errors, isSubmitting },
  } = useForm<McpServerFormValues>({
    resolver: zodResolver(mcpServerFormSchema),
    defaultValues,
  });

  const {
    fields: headerFields,
    append: appendHeader,
    remove: removeHeader,
  } = useFieldArray({
    control,
    name: 'headers',
  });

  const {
    fields: envFields,
    append: appendEnv,
    remove: removeEnv,
  } = useFieldArray({
    control,
    name: 'env',
  });

  const transport = watch('transport');
  const enabled = watch('enabled');
  const exposeTo = watch('exposeTo');
  const headersWatch = watch('headers');
  const envWatch = watch('env');
  const reconnectPolicy = watch('reconnectPolicy');

  const toggleRole = (roleId: string) => {
    const next = exposeTo.includes(roleId)
      ? exposeTo.filter((r) => r !== roleId)
      : [...exposeTo, roleId];
    setValue('exposeTo', next, { shouldDirty: true });
  };

  const handleSwitchTransport = (nextTransport: 'stdio' | 'streamable_http') => {
    setValue('transport', nextTransport, { shouldDirty: true });
    clearErrors(['url', 'headers', 'command', 'env']);
  };

  const onValidSubmit = async (values: McpServerFormValues) => {
    setSubmitError(null);
    const cleanedId = values.serverId.trim();

    const argsList = values.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const imageToolsList = values.imageToolsText
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter(Boolean);

    const payload: MCPServerConfigPayload = {
      transport: values.transport,
      enabled: values.enabled,
      mode: existingCfg?.mode ?? 'auto',
      command: values.transport === 'stdio' ? values.command.trim() : null,
      args: values.transport === 'stdio' ? argsList : [],
      env:
        values.transport === 'stdio'
          ? keyValueEntriesToRecord(values.env)
          : {},
      cwd:
        values.transport === 'stdio' && values.cwd.trim()
          ? values.cwd.trim()
          : null,
      url: values.transport === 'streamable_http' ? values.url.trim() : null,
      headers:
        values.transport === 'streamable_http'
          ? keyValueEntriesToRecord(values.headers)
          : {},
      timeout: existingCfg?.timeout ?? 30,
      sse_read_timeout: existingCfg?.sse_read_timeout ?? 300,
      expose_to: values.exposeTo,
      image_tools: imageToolsList,
      disabled_tools:
        existingCfg?.disabled_tools ?? editingServer?.disabled_tools ?? [],
      read_timeout_seconds: values.readTimeout,
      reconnect_policy: values.reconnectPolicy,
      probe_interval_seconds: values.probeInterval,
    };

    try {
      const res = await upsertMcpServer(cleanedId, payload);
      onSaved(res.servers);
      if (!values.enabled) {
        toast.success(`已保存 MCP 配置「${cleanedId}」（当前为停用状态）`);
      } else if (res.server.status === 'connected') {
        toast.success(
          `已连接 MCP「${cleanedId}」，发现 ${res.server.tools.length} 个可用工具`,
        );
      } else {
        toast.warning(
          `已保存 MCP「${cleanedId}」，当前状态为「${MCP_STATUS_META[res.server.status]?.label ?? res.server.status}」${res.server.last_error ? `：${res.server.last_error}` : ''}`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存并连接 MCP 失败';
      setSubmitError(msg);
      toast.error(msg);
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSubmit(onValidSubmit)(e)}
      noValidate
      className="rounded-2xl border border-[color-mix(in_srgb,var(--accent)_40%,var(--border-subtle))] bg-[var(--bg-card)] p-4 sm:p-5"
    >
      <div className="mb-4 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
        <div>
          <h4 className="text-sm font-semibold text-[var(--text-primary)]">
            {isEdit ? `编辑 MCP 连接：${editingServer?.id}` : '新增 MCP Server 连接'}
          </h4>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            保存后自动写入后端 <code className="font-mono">mcp_servers.json</code> 并立即尝试热连接。
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭 MCP 表单"
          className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            Server ID <span className="text-[var(--danger)]">*</span>
          </label>
          <input
            type="text"
            disabled={isEdit}
            {...register('serverId')}
            placeholder="例如 fetch / filesystem / draw-studio"
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />
          {errors.serverId && (
            <p className="mt-1 text-[11px] text-[var(--danger)]">
              {errors.serverId.message}
            </p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
            传输协议（transport）
          </label>
          <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1">
            <button
              type="button"
              onClick={() => handleSwitchTransport('streamable_http')}
              className={cn(
                'inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition-colors',
                transport === 'streamable_http'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              <Globe className="h-3.5 w-3.5" />
              Streamable HTTP
            </button>
            <button
              type="button"
              onClick={() => handleSwitchTransport('stdio')}
              className={cn(
                'inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition-colors',
                transport === 'stdio'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              <Terminal className="h-3.5 w-3.5" />
              Stdio 本地进程
            </button>
          </div>
        </div>

        {transport === 'streamable_http' ? (
          <>
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                MCP 服务端地址（URL） <span className="text-[var(--danger)]">*</span>
              </label>
              <input
                type="url"
                {...register('url')}
                placeholder="http://127.0.0.1:8080/mcp 或 https://example.com/mcp"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.url && (
                <p className="mt-1 text-[11px] text-[var(--danger)]">
                  {errors.url.message}
                </p>
              )}
            </div>

            <div className="sm:col-span-2">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-medium text-[var(--text-secondary)]">
                  自定义请求头（headers，支持 <code className="font-mono">env:VAR_NAME</code>）
                </label>
                <button
                  type="button"
                  onClick={() =>
                    appendHeader({
                      key: '',
                      value: '',
                      isMasked: false,
                      originalKey: '',
                    })
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <Plus className="h-3 w-3 text-[var(--accent)]" />
                  添加请求头
                </button>
              </div>

              {headerFields.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-3 text-xs text-[var(--text-secondary)]">
                  暂无自定义请求头。点击右上角「添加请求头」可配置 Authorization 等认证头。
                </div>
              ) : (
                <div className="space-y-2">
                  {headerFields.map((field, index) => {
                    const current = headersWatch[index];
                    const isUnmodifiedMask =
                      Boolean(current?.isMasked) &&
                      current?.key.trim() === current?.originalKey &&
                      (current?.value.trim() === '' ||
                        current?.value.trim() === REDACTED_SECRET_PLACEHOLDER);
                    const willOverwriteMask =
                      Boolean(current?.isMasked) &&
                      current?.key.trim() === current?.originalKey &&
                      current?.value.trim() !== '' &&
                      current?.value.trim() !== REDACTED_SECRET_PLACEHOLDER;
                    const rowError = errors.headers?.[index];

                    return (
                      <div
                        key={field.id}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
                      >
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] sm:items-center">
                          <input
                            type="text"
                            spellCheck={false}
                            {...register(`headers.${index}.key`)}
                            placeholder="例如 Authorization"
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                          />
                          <div className="relative flex items-center">
                            <input
                              type="text"
                              spellCheck={false}
                              {...register(`headers.${index}.value`)}
                              placeholder={
                                current?.isMasked
                                  ? `${REDACTED_SECRET_PLACEHOLDER}（已脱敏，留空保持原密钥不变）`
                                  : '例如 Bearer env:MY_TOKEN'
                              }
                              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                            />
                          </div>
                          <div className="flex items-center justify-end gap-1.5">
                            {isUnmodifiedMask && (
                              <span
                                title="后端已脱敏隐藏，提交时将自动保留原密钥不被覆写"
                                className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)]"
                              >
                                <Lock className="h-2.5 w-2.5" />
                                保留原密钥
                              </span>
                            )}
                            {willOverwriteMask && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--warning-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                                将覆写密钥
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => removeHeader(index)}
                              aria-label="删除该请求头"
                              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--danger-bg)] hover:text-[var(--danger)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                        {(rowError?.key || rowError?.value) && (
                          <p className="mt-1.5 text-[11px] text-[var(--danger)]">
                            {rowError.key?.message || rowError.value?.message}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                敏感凭据由后端自动脱敏为 <code className="font-mono">{REDACTED_SECRET_PLACEHOLDER}</code>；留空未修改的脱敏项在保存时不会覆盖原有密钥。
              </p>
            </div>
          </>
        ) : (
          <>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                启动命令（command） <span className="text-[var(--danger)]">*</span>
              </label>
              <input
                type="text"
                {...register('command')}
                placeholder="例如 npx / uvx / python"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.command && (
                <p className="mt-1 text-[11px] text-[var(--danger)]">
                  {errors.command.message}
                </p>
              )}
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                工作目录（cwd，可选）
              </label>
              <input
                type="text"
                {...register('cwd')}
                placeholder="留空默认继承后端运行目录"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                命令行参数（args，每行一个参数）
              </label>
              <textarea
                rows={3}
                spellCheck={false}
                {...register('argsText')}
                placeholder={'-y\n@modelcontextprotocol/server-filesystem\nD:/data'}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div className="sm:col-span-2">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-medium text-[var(--text-secondary)]">
                  进程环境变量（env，支持 <code className="font-mono">env:VAR_NAME</code>）
                </label>
                <button
                  type="button"
                  onClick={() =>
                    appendEnv({
                      key: '',
                      value: '',
                      isMasked: false,
                      originalKey: '',
                    })
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <Plus className="h-3 w-3 text-[var(--accent)]" />
                  添加环境变量
                </button>
              </div>

              {envFields.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-3 text-xs text-[var(--text-secondary)]">
                  暂无进程环境变量。点击右上角「添加环境变量」可注入 API Key 或运行参数。
                </div>
              ) : (
                <div className="space-y-2">
                  {envFields.map((field, index) => {
                    const current = envWatch[index];
                    const isUnmodifiedMask =
                      Boolean(current?.isMasked) &&
                      current?.key.trim() === current?.originalKey &&
                      (current?.value.trim() === '' ||
                        current?.value.trim() === REDACTED_SECRET_PLACEHOLDER);
                    const willOverwriteMask =
                      Boolean(current?.isMasked) &&
                      current?.key.trim() === current?.originalKey &&
                      current?.value.trim() !== '' &&
                      current?.value.trim() !== REDACTED_SECRET_PLACEHOLDER;
                    const rowError = errors.env?.[index];

                    return (
                      <div
                        key={field.id}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
                      >
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] sm:items-center">
                          <input
                            type="text"
                            spellCheck={false}
                            {...register(`env.${index}.key`)}
                            placeholder="例如 API_KEY"
                            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                          />
                          <div className="relative flex items-center">
                            <input
                              type="text"
                              spellCheck={false}
                              {...register(`env.${index}.value`)}
                              placeholder={
                                current?.isMasked
                                  ? `${REDACTED_SECRET_PLACEHOLDER}（已脱敏，留空保持原密钥不变）`
                                  : '例如 env:MY_MCP_KEY'
                              }
                              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                            />
                          </div>
                          <div className="flex items-center justify-end gap-1.5">
                            {isUnmodifiedMask && (
                              <span
                                title="后端已脱敏隐藏，提交时将自动保留原密钥不被覆写"
                                className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)]"
                              >
                                <Lock className="h-2.5 w-2.5" />
                                保留原密钥
                              </span>
                            )}
                            {willOverwriteMask && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--warning-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                                将覆写密钥
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => removeEnv(index)}
                              aria-label="删除该环境变量"
                              className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--danger-bg)] hover:text-[var(--danger)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                        {(rowError?.key || rowError?.value) && (
                          <p className="mt-1.5 text-[11px] text-[var(--danger)]">
                            {rowError.key?.message || rowError.value?.message}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                敏感凭据由后端自动脱敏为 <code className="font-mono">{REDACTED_SECRET_PLACEHOLDER}</code>；留空未修改的脱敏项在保存时不会覆盖原有密钥。
              </p>
            </div>
          </>
        )}

        <div>
          <label className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
            授权暴露给 Agent 角色（expose_to）
          </label>
          <div className="flex flex-wrap gap-2">
            {EXPOSE_ROLE_OPTIONS.map((opt) => {
              const active = exposeTo.includes(opt.id);
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => toggleRole(opt.id)}
                  className={cn(
                    'rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors',
                    active
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              异步生图工具名（逗号分隔，可选）
            </label>
            <input
              type="text"
              {...register('imageToolsText')}
              placeholder="例如 generate_image"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              调用超时（秒）
            </label>
            <input
              type="number"
              min={5}
              max={600}
              {...register('readTimeout', { valueAsNumber: true })}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
            {errors.readTimeout && (
              <p className="mt-1 text-[11px] text-[var(--danger)]">
                {errors.readTimeout.message}
              </p>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              断连恢复策略
            </label>
            <select
              {...register('reconnectPolicy')}
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            >
              <option value="auto_disable">连续失败后自动禁用（默认）</option>
              <option value="standby_probe">
                间歇服务待机探活（推荐用于按需开关的生图服务）
              </option>
            </select>
            <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
              选择待机探活时，服务临时关闭不会永久禁用，重启后自动恢复上线。
            </p>
          </div>

          {reconnectPolicy === 'standby_probe' && (
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                待机探活间隔（秒，10~600）
              </label>
              <input
                type="number"
                min={10}
                max={600}
                {...register('probeInterval', { valueAsNumber: true })}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {errors.probeInterval && (
                <p className="mt-1 text-[11px] text-[var(--danger)]">
                  {errors.probeInterval.message}
                </p>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 sm:col-span-2">
          <div>
            <div className="text-xs font-medium text-[var(--text-primary)]">
              启用并立即建立常驻连接
            </div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              关闭后仅保留配置文件记录，不拉起进程或网络连接。
            </div>
          </div>
          <Controller
            control={control}
            name="enabled"
            render={({ field }) => (
              <Switch.Root
                checked={field.value}
                onCheckedChange={field.onChange}
                aria-label="启用并立即建立常驻连接"
                className={cn(
                  'relative inline-flex h-5.5 w-10 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus:outline-none',
                  field.value
                    ? 'bg-[var(--accent)]'
                    : 'bg-[var(--border-subtle)]',
                )}
              >
                <Switch.Thumb
                  className={cn(
                    'pointer-events-none block h-4 w-4 rounded-full bg-white shadow transition-transform',
                    field.value ? 'translate-x-5' : 'translate-x-0.5',
                  )}
                />
              </Switch.Root>
            )}
          />
        </div>
      </div>

      {submitError && (
        <div className="mt-3 flex items-start gap-2 rounded-xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/55 px-3 py-2 text-xs text-[var(--danger)]">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{submitError}</span>
        </div>
      )}

      <div className="mt-4 flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={isSubmitting}
          onClick={onClose}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          取消
        </button>
        <button
          type="submit"
          disabled={isSubmitting}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 disabled:opacity-55 dark:text-[#131314]"
        >
          {isSubmitting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          {enabled ? '保存并连接' : '仅保存配置'}
        </button>
      </div>
    </form>
  );
}

// =============================================================================
// 区域 3：MCP Server 连接中心
// =============================================================================

function McpServersSection() {
  const queryClient = useQueryClient();
  const [editorState, setEditorState] = useState<
    { open: false } | { open: true; editing: MCPServerRecord | null }
  >({ open: false });
  const [deletingServer, setDeletingServer] = useState<MCPServerRecord | null>(
    null,
  );
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);
  const [togglingServerId, setTogglingServerId] = useState<string | null>(null);
  const [togglingToolKey, setTogglingToolKey] = useState<string | null>(null);
  // 默认全部折叠，仅展示 MCP 名称与可用工具数量；点击卡片标题按需展开暴露详情
  const [expandedServerIds, setExpandedServerIds] = useState<Set<string>>(
    () => new Set(),
  );

  const {
    data: servers = [],
    isLoading,
    error,
  } = useQuery({
    queryKey: queryKeys.mcpServers,
    queryFn: listMcpServers,
    staleTime: 10_000,
    refetchInterval: (query) => {
      const list = query.state.data ?? [];
      const hasTransitioning = list.some(
        (s) => s.status === 'connecting' || s.status === 'degraded',
      );
      if (hasTransitioning) {
        return 3_000;
      }
      const hasStandby = list.some((s) => s.status === 'standby');
      return hasStandby ? 15_000 : false;
    },
  });

  const reloadMutation = useMutation({
    mutationFn: reloadMcpServers,
    onSuccess: (updated: MCPServerRecord[]) => {
      queryClient.setQueryData(queryKeys.mcpServers, updated);
      const connectedCount = updated.filter(
        (s) => s.status === 'connected',
      ).length;
      const failedCount = updated.filter(
        (s) => s.status === 'failed' || s.status === 'degraded',
      ).length;
      if (failedCount > 0) {
        toast.warning(
          `MCP 重载完成：${connectedCount} 个正常连接，${failedCount} 个异常/降级`,
        );
      } else {
        toast.success(
          `MCP 重载完成：共 ${updated.length} 个服务，${connectedCount} 个已就绪`,
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '重载 MCP 服务失败');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (serverId: string) => deleteMcpServer(serverId),
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.mcpServers, res.servers);
      toast.success(`已删除 MCP 连接「${res.id}」`);
      setDeletingServer(null);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '删除 MCP 连接失败');
    },
  });

  const handleReconnectOne = async (serverId: string) => {
    setReconnectingId(serverId);
    try {
      const res = await reconnectMcpServer(serverId);
      queryClient.setQueryData(queryKeys.mcpServers, res.servers);
      if (res.server.status === 'connected') {
        toast.success(
          `「${serverId}」已重新连接（${res.server.tools.length} 个工具）`,
        );
      } else if (res.server.auto_disabled) {
        toast.warning(
          `「${serverId}」无法连接，连续重试失败后已自动禁用`,
        );
      } else {
        toast.warning(
          `「${serverId}」重连未就绪：${res.server.last_error || res.server.status}`,
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '重连 MCP 服务失败');
    } finally {
      setReconnectingId(null);
    }
  };

  const handleToggleServerEnabled = async (
    serverId: string,
    nextEnabled: boolean,
  ) => {
    if (togglingServerId === serverId) {
      return;
    }
    setTogglingServerId(serverId);
    try {
      const res = await setMcpServerEnabled(serverId, nextEnabled);
      queryClient.setQueryData(queryKeys.mcpServers, res.servers);
      if (!nextEnabled) {
        toast.success(`已停用 MCP 服务「${serverId}」`);
      } else if (res.server.status === 'connected') {
        toast.success(
          `已启用并连接 MCP「${serverId}」（${res.server.tools.length} 个工具）`,
        );
      } else if (res.server.auto_disabled) {
        toast.warning(`「${serverId}」连续重试失败，已再次自动禁用`);
      } else {
        toast.warning(
          `已尝试启用「${serverId}」，当前状态：${MCP_STATUS_META[res.server.status]?.label ?? res.server.status}`,
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换 MCP 启用状态失败');
    } finally {
      setTogglingServerId(null);
    }
  };

  const handleToggleToolEnabled = async (
    serverId: string,
    rawToolName: string,
    nextEnabled: boolean,
  ) => {
    const key = `${serverId}::${rawToolName}`;
    if (togglingToolKey === key) {
      return;
    }
    setTogglingToolKey(key);
    try {
      const res = await setMcpToolEnabled(serverId, rawToolName, nextEnabled);
      queryClient.setQueryData(queryKeys.mcpServers, res.servers);
      toast.success(
        nextEnabled
          ? `已启用工具「${rawToolName}」`
          : `已停用工具「${rawToolName}」`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换工具启用状态失败');
    } finally {
      setTogglingToolKey(null);
    }
  };

  const connectedCount = useMemo(
    () => servers.filter((s) => s.status === 'connected').length,
    [servers],
  );
  const enabledToolsCount = useMemo(
    () =>
      servers.reduce(
        (acc, s) =>
          acc +
          (s.enabled === false
            ? 0
            : s.tools.filter((t) => t.enabled !== false).length),
        0,
      ),
    [servers],
  );
  const totalToolsCount = useMemo(
    () => servers.reduce((acc, s) => acc + s.tools.length, 0),
    [servers],
  );

  const toggleServerExpanded = (serverId: string) => {
    setExpandedServerIds((prev) => {
      const next = new Set(prev);
      if (next.has(serverId)) {
        next.delete(serverId);
      } else {
        next.add(serverId);
      }
      return next;
    });
  };

  const allExpanded =
    servers.length > 0 && servers.every((s) => expandedServerIds.has(s.id));

  const handleToggleAllExpanded = () => {
    if (allExpanded) {
      setExpandedServerIds(new Set());
    } else {
      setExpandedServerIds(new Set(servers.map((s) => s.id)));
    }
  };

  return (
    <div className="space-y-4">
      {/* 顶部摘要、新增连接与重载按钮 */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex flex-wrap items-center gap-4 text-xs">
          <div className="flex items-center gap-2">
            <Plug className="h-4 w-4 text-[var(--accent)]" />
            <span className="font-semibold text-[var(--text-primary)]">
              受管 MCP 连接池
            </span>
          </div>
          <span className="text-[var(--text-secondary)]">
            已连接{' '}
            <strong className="font-mono text-[var(--success)]">
              {connectedCount}
            </strong>{' '}
            / {servers.length}
          </span>
          <span className="text-[var(--text-secondary)]">
            已启用工具{' '}
            <strong className="font-mono text-[var(--text-primary)]">
              {enabledToolsCount}
            </strong>{' '}
            / {totalToolsCount} 个
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {servers.length > 0 && (
            <button
              type="button"
              onClick={handleToggleAllExpanded}
              className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {allExpanded ? (
                <>
                  <ChevronDown className="h-3.5 w-3.5" />
                  全部折叠
                </>
              ) : (
                <>
                  <ChevronRight className="h-3.5 w-3.5" />
                  全部展开
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={() => setEditorState({ open: true, editing: null })}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 dark:text-[#131314]"
          >
            <Plus className="h-3.5 w-3.5" />
            新增 MCP 连接
          </button>

          <button
            type="button"
            disabled={reloadMutation.isPending}
            onClick={() => reloadMutation.mutate()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-55"
          >
            {reloadMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            重载 MCP
          </button>
        </div>
      </div>

      {/* 在线新增 / 编辑 MCP 表单 */}
      {editorState.open && (
        <McpServerEditorCard
          key={editorState.editing?.id ?? 'new-mcp'}
          editingServer={editorState.editing}
          onClose={() => setEditorState({ open: false })}
          onSaved={(updatedServers) => {
            queryClient.setQueryData(queryKeys.mcpServers, updatedServers);
            setEditorState({ open: false });
          }}
        />
      )}

      {error ? (
        <div className="rounded-2xl border border-[color-mix(in_srgb,var(--danger)_35%,var(--border-subtle))] bg-[var(--danger-bg)]/50 p-4 text-xs text-[var(--danger)]">
          拉取 MCP Server 状态失败：{error instanceof Error ? error.message : '未知错误'}
        </div>
      ) : isLoading ? (
        <div className="space-y-3">
          {[1, 2].map((i) => (
            <div
              key={i}
              className="h-40 animate-pulse rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]"
            />
          ))}
        </div>
      ) : servers.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)]/40 px-6 py-14 text-center">
          <Plug className="h-7 w-7 text-[var(--text-secondary)]/65" />
          <div className="mt-2.5 text-sm font-semibold text-[var(--text-primary)]">
            暂未配置受管 MCP Server
          </div>
          <p className="mt-1 max-w-md text-xs leading-relaxed text-[var(--text-secondary)]">
            可直接点击下方按钮在网页端添加 Streamable HTTP 或 Stdio 类型的 MCP 工具服务（自动写入{' '}
            <code className="font-mono">MainWorkSpace/mcp_servers.json</code> 并热连接）。
          </p>
          <button
            type="button"
            onClick={() => setEditorState({ open: true, editing: null })}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-92 dark:text-[#131314]"
          >
            <Plus className="h-3.5 w-3.5" />
            立即新增 MCP 连接
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {servers.map((server) => {
            const isServerEnabled = server.enabled !== false;
            const isAutoDisabled = Boolean(server.auto_disabled);
            const statusMeta = !isServerEnabled
              ? isAutoDisabled
                ? {
                    label: '重试失败已禁用',
                    dotClass: 'bg-[var(--danger)]',
                    badgeClass: 'bg-[var(--danger-bg)] text-[var(--danger)]',
                  }
                : {
                    label: '已停用',
                    dotClass: 'bg-[var(--text-secondary)]/60',
                    badgeClass:
                      'bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
                  }
              : MCP_STATUS_META[server.status] ?? MCP_STATUS_META.stopped;
            const endpointSummary =
              server.transport === 'streamable_http'
                ? server.config?.url
                : server.config?.command
                  ? [server.config.command, ...(server.config.args ?? [])].join(
                      ' ',
                    )
                  : null;
            const isReconnecting = reconnectingId === server.id;
            const isTogglingServer = togglingServerId === server.id;
            const isExpanded = expandedServerIds.has(server.id);
            const enabledInServer = server.tools.filter(
              (t) => t.enabled !== false,
            ).length;
            const imageToolCount = server.tools.filter((t) => t.is_image_tool).length;

            return (
              <div
                key={server.id}
                className={cn(
                  'overflow-hidden rounded-2xl border bg-[var(--bg-card)] transition-opacity',
                  isAutoDisabled
                    ? 'border-[color-mix(in_srgb,var(--danger)_40%,var(--border-subtle))]'
                    : 'border-[var(--border-subtle)]',
                  !isServerEnabled && !isAutoDisabled && 'opacity-85',
                )}
              >
                {/* Server 精简头部：默认折叠展示名称、状态、启用开关与可用工具数量 */}
                <div
                  className={cn(
                    'flex flex-wrap items-center justify-between gap-3 bg-[var(--bg-surface)] px-4 py-3.5',
                    (isExpanded || server.last_error) &&
                      'border-b border-[var(--border-subtle)]/80',
                  )}
                >
                  <button
                    type="button"
                    onClick={() => toggleServerExpanded(server.id)}
                    aria-expanded={isExpanded}
                    className="group flex min-w-0 flex-1 flex-wrap items-center gap-2 text-left focus:outline-none"
                  >
                    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors group-hover:bg-[var(--bg-hover)] group-hover:text-[var(--text-primary)]">
                      {isExpanded ? (
                        <ChevronDown className="h-4 w-4" />
                      ) : (
                        <ChevronRight className="h-4 w-4" />
                      )}
                    </span>

                    <span className="font-mono text-sm font-semibold text-[var(--text-primary)]">
                      {server.id}
                    </span>

                    <span
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium',
                        statusMeta.badgeClass,
                      )}
                    >
                      <span
                        className={cn(
                          'h-1.5 w-1.5 rounded-full',
                          statusMeta.dotClass,
                        )}
                      />
                      {statusMeta.label}
                    </span>

                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent)]">
                      <Cpu className="h-3 w-3" />
                      {server.tools.length > 0 && enabledInServer < server.tools.length
                        ? `${enabledInServer}/${server.tools.length} 个工具启用`
                        : `${server.tools.length} 个工具可用`}
                      {imageToolCount > 0 ? `（含 ${imageToolCount} 生图）` : ''}
                    </span>

                    <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                      {server.transport === 'stdio' ? (
                        <Terminal className="h-3 w-3" />
                      ) : (
                        <Globe className="h-3 w-3" />
                      )}
                      {server.transport}
                    </span>

                    <span className="ml-auto hidden pr-1 text-[11px] text-[var(--text-secondary)] sm:inline">
                      {isExpanded ? '点击收起详情' : '点击展开工具'}
                    </span>
                  </button>

                  {/* 单机操作：启用开关 / 重连或重新启用 / 编辑 / 删除 */}
                  <div className="flex shrink-0 items-center gap-2">
                    <div className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-1">
                      <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                        {isTogglingServer
                          ? '切换中'
                          : isServerEnabled
                            ? '已启用'
                            : '已停用'}
                      </span>
                      <Switch.Root
                        checked={isServerEnabled}
                        disabled={isTogglingServer || isReconnecting}
                        onCheckedChange={(checked) =>
                          void handleToggleServerEnabled(server.id, checked)
                        }
                        aria-label={`${isServerEnabled ? '停用' : '启用'} MCP 服务 ${server.id}`}
                        className={cn(
                          'relative inline-flex h-4.5 w-8 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50',
                          isServerEnabled
                            ? 'bg-[var(--accent)]'
                            : 'bg-[var(--border-subtle)]',
                        )}
                      >
                        <Switch.Thumb
                          className={cn(
                            'pointer-events-none block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                            isServerEnabled ? 'translate-x-3.5' : 'translate-x-0.5',
                          )}
                        />
                      </Switch.Root>
                    </div>

                    {isServerEnabled ? (
                      <button
                        type="button"
                        disabled={isReconnecting || isTogglingServer}
                        onClick={() => void handleReconnectOne(server.id)}
                        title="重新连接此 MCP Server"
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                      >
                        <RotateCw
                          className={cn(
                            'h-3.5 w-3.5',
                            isReconnecting && 'animate-spin',
                          )}
                        />
                        重连
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isTogglingServer || isReconnecting}
                        onClick={() =>
                          void handleToggleServerEnabled(server.id, true)
                        }
                        title={
                          isAutoDisabled
                            ? '手动重新启用并重试连接此 MCP Server'
                            : '重新启用并连接此 MCP Server'
                        }
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-[#131314]"
                      >
                        {isTogglingServer ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RotateCw className="h-3.5 w-3.5" />
                        )}
                        重新启用
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        setEditorState({ open: true, editing: server })
                      }
                      aria-label={`编辑 MCP ${server.id}`}
                      className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Edit3 className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeletingServer(server)}
                      aria-label={`删除 MCP ${server.id}`}
                      className="rounded-lg p-1.5 text-[var(--text-secondary)] transition-colors hover:bg-[var(--danger-bg)] hover:text-[var(--danger)]"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {/* 错误提示区（自动禁用时附带一键重新启用操作） */}
                {server.last_error && (
                  <div
                    className={cn(
                      'flex flex-wrap items-start justify-between gap-2.5 bg-[var(--danger-bg)]/55 px-4 py-2.5 text-xs text-[var(--danger)]',
                      isExpanded && 'border-b border-[var(--border-subtle)]',
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span className="break-words leading-relaxed">
                        {server.last_error}
                      </span>
                    </div>
                    {isAutoDisabled && (
                      <button
                        type="button"
                        disabled={isTogglingServer}
                        onClick={() =>
                          void handleToggleServerEnabled(server.id, true)
                        }
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-semibold text-[var(--danger)] shadow-2xs ring-1 ring-[var(--danger)]/30 transition-colors hover:bg-[var(--danger-bg)] disabled:opacity-50"
                      >
                        <RotateCw className="h-3 w-3" />
                        手动再次启用
                      </button>
                    )}
                  </div>
                )}

                {/* 展开后的连接详情、授权角色与暴露工具清单 */}
                {isExpanded && (
                  <div className="space-y-3.5 p-4">
                    {(endpointSummary || server.expose_to.length >= 0) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-[11px]">
                        {endpointSummary && (
                          <span
                            title={endpointSummary}
                            className="truncate font-mono text-[var(--text-secondary)]"
                          >
                            {endpointSummary}
                          </span>
                        )}
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                            <ShieldCheck className="h-3.5 w-3.5" />
                            授权角色：
                          </span>
                          {server.expose_to.length === 0 ? (
                            <span className="text-[var(--text-secondary)]">无</span>
                          ) : (
                            server.expose_to.map((role) => (
                              <span
                                key={role}
                                className={cn(
                                  'rounded-full px-2 py-0.5 font-medium',
                                  role === 'back'
                                    ? 'bg-[var(--director-warn-bg)] text-[var(--director-warn)]'
                                    : 'bg-[var(--accent-soft)] text-[var(--accent)]',
                                )}
                              >
                                {formatExposeRole(role)}
                              </span>
                            ))
                          )}
                        </div>
                      </div>
                    )}

                    <div>
                      <div className="mb-2.5 flex items-center justify-between text-xs text-[var(--text-secondary)]">
                        <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                          <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
                          暴露工具（已启用 {enabledInServer} / {server.tools.length}）
                        </span>
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          可按需单独启用或停用任意工具（立即生效）
                        </span>
                      </div>

                      {server.tools.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-4 text-center text-xs text-[var(--text-secondary)]">
                          {isServerEnabled
                            ? '当前未发现可用工具'
                            : '该 MCP 服务当前已停用，启用连接后可查看并管理下属工具'}
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                          {server.tools.map((tool) => {
                            const isToolEnabled = tool.enabled !== false;
                            const toolKey = `${server.id}::${tool.raw_name}`;
                            const isTogglingTool = togglingToolKey === toolKey;

                            return (
                              <div
                                key={tool.exposed_name}
                                className={cn(
                                  'rounded-xl border bg-[var(--bg-surface)] p-3 transition-opacity',
                                  !isToolEnabled
                                    ? 'border-dashed border-[var(--border-subtle)] opacity-65'
                                    : tool.is_image_tool
                                      ? 'border-[color-mix(in_srgb,var(--accent)_45%,var(--border-subtle))]'
                                      : 'border-[var(--border-subtle)]',
                                )}
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                                    <span className="break-all font-mono text-xs font-semibold text-[var(--text-primary)]">
                                      {tool.exposed_name}
                                    </span>
                                    {tool.is_image_tool && (
                                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                                        <ImageIcon className="h-3 w-3" />
                                        生图工具
                                      </span>
                                    )}
                                    {!isToolEnabled && (
                                      <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                                        已停用
                                      </span>
                                    )}
                                  </div>

                                  <Switch.Root
                                    checked={isToolEnabled}
                                    disabled={isTogglingTool}
                                    onCheckedChange={(checked) =>
                                      void handleToggleToolEnabled(
                                        server.id,
                                        tool.raw_name,
                                        checked,
                                      )
                                    }
                                    aria-label={`${isToolEnabled ? '停用' : '启用'}工具 ${tool.raw_name}`}
                                    title={
                                      isToolEnabled
                                        ? '点击停用此工具'
                                        : '点击启用此工具'
                                    }
                                    className={cn(
                                      'relative mt-0.5 inline-flex h-4.5 w-8 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50',
                                      isToolEnabled
                                        ? 'bg-[var(--accent)]'
                                        : 'bg-[var(--border-subtle)]',
                                    )}
                                  >
                                    <Switch.Thumb
                                      className={cn(
                                        'pointer-events-none block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                                        isToolEnabled
                                          ? 'translate-x-3.5'
                                          : 'translate-x-0.5',
                                      )}
                                    />
                                  </Switch.Root>
                                </div>
                                {tool.raw_name !== tool.exposed_name && (
                                  <div className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                    原始名称：{tool.raw_name}
                                  </div>
                                )}
                                <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                                  {tool.description || '无工具描述'}
                                </p>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={Boolean(deletingServer)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingServer(null);
          }
        }}
        variant="danger"
        title="确认删除 MCP 连接"
        description={
          deletingServer
            ? `确定要删除并断开 MCP Server「${deletingServer.id}」吗？配置将从 mcp_servers.json 中移除。`
            : undefined
        }
        confirmText="确认删除"
        loading={deleteMutation.isPending}
        onConfirm={() => {
          if (deletingServer) {
            deleteMutation.mutate(deletingServer.id);
          }
        }}
      />
    </div>
  );
}

// =============================================================================
// 能力中心主视图
// =============================================================================

/**
 * Skills 与 MCP 能力中心视图：
 * - 统一检视并刷新同步全局共享及单卡工作区技能的 L1 元数据与规范校验状态；
 * - 实时管理受管 MCP Server 连接（支持网页端新增、编辑、重连、删除与热重载）。
 */
export function CapabilitiesView({ cards }: CapabilitiesViewProps) {
  const [activeTab, setActiveTab] = useState<CapabilitiesTab>('skills');

  const { data: mcpServers = [] } = useQuery({
    queryKey: queryKeys.mcpServers,
    queryFn: listMcpServers,
    staleTime: 15_000,
  });

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* 顶部分区导航 */}
      <div className="shrink-0 border-b border-[var(--border-subtle)]/80 px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
          <div
            role="tablist"
            aria-label="能力中心分区"
            className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'skills'}
              onClick={() => setActiveTab('skills')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors',
                activeTab === 'skills'
                  ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              <Blocks className="h-3.5 w-3.5" />
              Skills 技能中心
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'mcp'}
              onClick={() => setActiveTab('mcp')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors',
                activeTab === 'mcp'
                  ? 'bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              <Plug className="h-3.5 w-3.5" />
              MCP Server 连接中心
              <span className="rounded-full bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                {mcpServers.length}
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* 内容滚动区 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
        <div className="mx-auto max-w-7xl">
          {activeTab === 'skills' ? (
            <SkillsSection cards={cards} />
          ) : (
            <McpServersSection />
          )}
        </div>
      </div>
    </div>
  );
}
