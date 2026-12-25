import type { ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  confirmText?: string;
  cancelText?: string;
  variant?: 'default' | 'danger';
  loading?: boolean;
  onConfirm: () => void | Promise<void>;
  children?: ReactNode;
}

/**
 * 基于 Radix Dialog 的二次确认弹窗（支持高危操作红色确认态，如 Git 时空回退与删除供应商）。
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText = '确认',
  cancelText = '取消',
  variant = 'default',
  loading = false,
  onConfirm,
  children,
}: ConfirmDialogProps) {
  const isDanger = variant === 'danger';

  const handleConfirm = async () => {
    await onConfirm();
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[1px]" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-[71] max-h-[88dvh] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto overscroll-contain rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-floating)] focus:outline-none sm:p-6">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              {isDanger && (
                <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--danger-bg)] text-[var(--danger)]">
                  <AlertTriangle className="h-4.5 w-4.5" />
                </div>
              )}
              <div>
                <Dialog.Title className="text-base font-semibold text-[var(--text-primary)]">
                  {title}
                </Dialog.Title>
                {description && (
                  <Dialog.Description className="mt-1.5 text-sm leading-relaxed text-[var(--text-secondary)]">
                    {description}
                  </Dialog.Description>
                )}
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                disabled={loading}
                aria-label="关闭弹窗"
                className="rounded-lg p-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>

          {children && <div className="mt-4">{children}</div>}

          <div className="mt-6 flex items-center justify-end gap-2.5">
            <Dialog.Close asChild>
              <button
                type="button"
                disabled={loading}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 text-sm font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                {cancelText}
              </button>
            </Dialog.Close>
            <button
              type="button"
              onClick={handleConfirm}
              disabled={loading}
              className={cn(
                'inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-60',
                isDanger
                  ? 'bg-[var(--danger)] text-white dark:text-[#131314]'
                  : 'bg-[var(--accent)] text-white dark:text-[#131314]',
              )}
            >
              {loading && <Loader2 className="h-4 w-4 animate-spin" />}
              {confirmText}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
