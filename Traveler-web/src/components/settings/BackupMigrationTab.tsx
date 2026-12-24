import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  FileArchive,
  Loader2,
  ShieldAlert,
  Upload,
} from 'lucide-react';
import {
  exportFullBackupBlob,
  importCardBackup,
  importFullBackup,
  queryKeys,
} from '@/api/endpoints';
import type {
  ImportCardBackupResponse,
  ImportFullBackupResponse,
} from '@/api/types';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { toast } from '@/components/common/Toast';
import { useUIStore } from '@/stores/useUIStore';

function triggerBrowserBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/**
 * 全局设置 -> 数据与备份迁移标签页：
 * 1. 全量系统备份导出（含供应商/密钥、已配置模型、模型槽位、置顶提示词、运行策略、MCP、全局 Skills、全部角色卡/对话/记忆/状态/媒体与酒馆画廊）；
 * 2. 全量系统备份导入（支持安全合并模式与全量覆盖还原模式，自动跨机重新加密 API Key）；
 * 3. 单卡整包备份导入（支持自动重命名副本或覆盖同名原卡）。
 */
export function BackupMigrationTab() {
  const queryClient = useQueryClient();
  const selectCard = useUIStore((s) => s.selectCard);
  const closeGlobalSettings = useUIStore((s) => s.closeGlobalSettings);

  const fullFileInputRef = useRef<HTMLInputElement | null>(null);
  const cardFileInputRef = useRef<HTMLInputElement | null>(null);

  const [includeSecrets, setIncludeSecrets] = useState(true);
  const [exportingFull, setExportingFull] = useState(false);

  const [fullImportFile, setFullImportFile] = useState<File | null>(null);
  const [fullImportMode, setFullImportMode] = useState<'merge' | 'replace'>('merge');
  const [replaceConfirmOpen, setReplaceConfirmOpen] = useState(false);
  const [fullImportResult, setFullImportResult] =
    useState<ImportFullBackupResponse | null>(null);

  const [cardImportFile, setCardImportFile] = useState<File | null>(null);
  const [cardConflictStrategy, setCardConflictStrategy] = useState<
    'rename' | 'overwrite'
  >('rename');
  const [cardImportResult, setCardImportResult] =
    useState<ImportCardBackupResponse | null>(null);

  const handleExportFull = async () => {
    if (exportingFull) {
      return;
    }
    setExportingFull(true);
    try {
      const blob = await exportFullBackupBlob(includeSecrets);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = `traveler-full-backup-${stamp}.zip`;
      triggerBrowserBlobDownload(blob, filename);
      toast.success(`全量备份已开始下载（${filename}）`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '全量导出失败');
    } finally {
      setExportingFull(false);
    }
  };

  const fullImportMutation = useMutation({
    mutationFn: ({ file, mode }: { file: File; mode: 'merge' | 'replace' }) =>
      importFullBackup(file, mode),
    onSuccess: (res) => {
      setReplaceConfirmOpen(false);
      setFullImportFile(null);
      setFullImportResult(res);
      void queryClient.invalidateQueries();
      toast.success(
        `全量导入完成：已还原 ${res.counts.providers} 个供应商、${res.counts.models} 个模型、${res.counts.cards_imported} 张角色卡`,
      );
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '全量备份导入失败');
    },
  });

  const cardImportMutation = useMutation({
    mutationFn: ({
      file,
      strategy,
    }: {
      file: File;
      strategy: 'rename' | 'overwrite';
    }) => importCardBackup(file, strategy),
    onSuccess: (res) => {
      setCardImportFile(null);
      setCardImportResult(res);
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards });
      void queryClient.invalidateQueries({ queryKey: ['media'] });
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      toast.success(`已成功导入角色卡「${res.card_name}」`);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : '导入单卡备份失败');
    },
  });

  const handleStartFullImport = () => {
    if (!fullImportFile) {
      toast.warning('请先选择一个全量备份 .zip 文件');
      return;
    }
    if (fullImportMode === 'replace') {
      setReplaceConfirmOpen(true);
      return;
    }
    fullImportMutation.mutate({ file: fullImportFile, mode: 'merge' });
  };

  return (
    <div className="space-y-5">
      <div>
        <h3 className="text-base font-semibold text-[var(--text-primary)]">
          全量备份与跨机迁移
        </h3>
        <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
          一键导出或恢复整个 Traveler 实例的全部数据，包含已配置供应商与密钥、模型列表与槽位分配、置顶系统提示词、运行策略、MCP 服务、全局 Skills、全部角色卡（工作区、Git 快照、对话、记忆与状态）、媒体资产与酒馆原卡画廊。
        </p>
      </div>

      {/* 1. 全量导出卡片 */}
      <section className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
              <Archive className="h-4.5 w-4.5" />
            </div>
            <div>
              <h4 className="text-sm font-semibold text-[var(--text-primary)]">
                导出全量备份包（.zip）
              </h4>
              <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                生成可直接跨设备、跨系统还原的完整备份压缩包。
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={exportingFull}
            onClick={() => void handleExportFull()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 dark:text-[#131314]"
          >
            {exportingFull ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            <span>{exportingFull ? '打包中…' : '立即全量导出'}</span>
          </button>
        </div>

        <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-xs">
          <input
            type="checkbox"
            checked={includeSecrets}
            onChange={(e) => setIncludeSecrets(e.target.checked)}
            className="mt-0.5 h-3.5 w-3.5 accent-[var(--accent)]"
          />
          <div className="min-w-0">
            <div className="font-medium text-[var(--text-primary)]">
              包含供应商 API Key 与 MCP/Relay 凭据（推荐用于个人整机迁移）
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
              勾选后，导入到全新环境时会自动以目标机器主密钥重新加密入库，无需手动重填 API Key。请务必妥善保管导出的压缩包，勿分享给他人。
            </p>
          </div>
        </label>
      </section>

      {/* 2. 全量导入卡片 */}
      <section className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-surface-subtle)] text-[var(--accent)]">
            <Upload className="h-4.5 w-4.5" />
          </div>
          <div>
            <h4 className="text-sm font-semibold text-[var(--text-primary)]">
              导入全量备份包（.zip）
            </h4>
            <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
              上传通过 Traveler 导出的全量备份文件，自动恢复模型、供应商、提示词、MCP、技能与角色卡。
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fullFileInputRef}
            type="file"
            accept=".zip,application/zip"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0] ?? null;
              setFullImportFile(f);
              setFullImportResult(null);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fullFileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <FileArchive className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>{fullImportFile ? '重新选择文件' : '选择全量备份 .zip'}</span>
          </button>

          {fullImportFile && (
            <span className="truncate font-mono text-xs text-[var(--text-secondary)]">
              {fullImportFile.name}（{(fullImportFile.size / 1024 / 1024).toFixed(2)} MB）
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => setFullImportMode('merge')}
            className={`rounded-xl border p-3 text-left transition-colors ${
              fullImportMode === 'merge'
                ? 'border-[var(--accent)] bg-[var(--accent-soft)]/50'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              合并导入（推荐）
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
              更新供应商、模型、槽位与全局配置，导入本地尚不存在的角色卡与技能；保留本地已有角色卡的当前进度。
            </p>
          </button>

          <button
            type="button"
            onClick={() => setFullImportMode('replace')}
            className={`rounded-xl border p-3 text-left transition-colors ${
              fullImportMode === 'replace'
                ? 'border-[var(--danger)] bg-[var(--danger-bg)]/45'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            <div className="flex items-center gap-1 text-xs font-semibold text-[var(--danger)]">
              <ShieldAlert className="h-3.5 w-3.5" />
              <span>全量覆盖还原（高危）</span>
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
              清空当前全部配置、模型与角色卡数据，100% 替换为备份压缩包中的历史快照。
            </p>
          </button>
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            disabled={!fullImportFile || fullImportMutation.isPending}
            onClick={handleStartFullImport}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45 dark:text-[#131314]"
          >
            {fullImportMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
            <span>
              {fullImportMode === 'replace' ? '执行全量覆盖还原' : '开始合并导入'}
            </span>
          </button>
        </div>

        {fullImportResult && (
          <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-[var(--success)]">
              <CheckCircle2 className="h-4 w-4" />
              <span>
                全量备份导入成功（模式：
                {fullImportResult.mode === 'replace' ? '全量覆盖' : '合并导入'}）
              </span>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--text-secondary)]">
              <span>供应商 {fullImportResult.counts.providers}</span>
              <span>模型 {fullImportResult.counts.models}</span>
              <span>模型槽位 {fullImportResult.counts.model_slots}</span>
              <span>导入角色卡 {fullImportResult.counts.cards_imported}</span>
              {fullImportResult.counts.cards_skipped > 0 && (
                <span>跳过已有卡 {fullImportResult.counts.cards_skipped}</span>
              )}
              <span>对话轮次 {fullImportResult.counts.turns}</span>
              <span>媒体 {fullImportResult.counts.media_assets}</span>
            </div>
            {fullImportResult.warnings.length > 0 && (
              <div className="space-y-1 rounded-lg bg-[var(--warning-bg)]/55 p-2 text-[11px] text-[var(--warning)]">
                {fullImportResult.warnings.map((w, idx) => (
                  <div key={idx} className="flex items-start gap-1.5">
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* 3. 单卡整包导入卡片 */}
      <section className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div>
          <h4 className="text-sm font-semibold text-[var(--text-primary)]">
            导入单张角色卡备份包（.zip）
          </h4>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            导入通过单卡导出生成的 Traveler 角色卡整包（含完整工作区、历史对话、状态与媒体；如需导入 SillyTavern 原卡请使用角色卡构建师）。
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={cardFileInputRef}
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null;
                setCardImportFile(f);
                setCardImportResult(null);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => cardFileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              <FileArchive className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>{cardImportFile ? cardImportFile.name : '选择单卡备份 .zip'}</span>
            </button>

            <select
              aria-label="同名角色卡冲突策略"
              value={cardConflictStrategy}
              onChange={(e) =>
                setCardConflictStrategy(e.target.value as 'rename' | 'overwrite')
              }
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            >
              <option value="rename">若同 ID 已存在：自动重命名副本</option>
              <option value="overwrite">若同 ID 已存在：覆盖替换原卡</option>
            </select>
          </div>

          <button
            type="button"
            disabled={!cardImportFile || cardImportMutation.isPending}
            onClick={() => {
              if (cardImportFile) {
                cardImportMutation.mutate({
                  file: cardImportFile,
                  strategy: cardConflictStrategy,
                });
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--accent)]/40 bg-[var(--accent-soft)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent)] hover:opacity-90 disabled:opacity-45"
          >
            {cardImportMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
            <span>导入角色卡</span>
          </button>
        </div>

        {cardImportResult && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs">
            <div className="space-y-0.5">
              <div className="font-medium text-[var(--success)]">
                已导入「{cardImportResult.card_name}」（{cardImportResult.imported_card_id}）
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                恢复 {cardImportResult.turns_count} 轮对话 · {cardImportResult.media_count} 项媒体
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                selectCard(cardImportResult.imported_card_id);
                closeGlobalSettings();
              }}
              className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white dark:text-[#131314]"
            >
              立即打开对话
            </button>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={replaceConfirmOpen}
        onOpenChange={(open) => {
          if (!open && !fullImportMutation.isPending) {
            setReplaceConfirmOpen(false);
          }
        }}
        variant="danger"
        title="确认执行全量覆盖还原？"
        description="全量覆盖模式将永久清空当前环境中的全部供应商、模型配置、全局技能、媒体资产与所有角色卡对话记录，并完全替换为备份包中的数据。该操作不可撤销，请确认已做好备份。"
        confirmText="确认覆盖还原"
        cancelText="取消"
        loading={fullImportMutation.isPending}
        onConfirm={() => {
          if (fullImportFile) {
            fullImportMutation.mutate({ file: fullImportFile, mode: 'replace' });
          }
        }}
      />
    </div>
  );
}
