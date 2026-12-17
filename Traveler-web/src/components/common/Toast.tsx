import { create } from 'zustand';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';

export type ToastVariant = 'info' | 'success' | 'warning' | 'error';

export interface ToastItem {
  id: string;
  title?: string;
  message: string;
  variant: ToastVariant;
  durationMs: number;
}

export interface ToastStoreState {
  items: ToastItem[];
  push: (item: Omit<ToastItem, 'id'>) => string;
  dismiss: (id: string) => void;
  clear: () => void;
}

let toastSeq = 0;
const timers = new Map<string, number>();

export const useToastStore = create<ToastStoreState>((set, get) => ({
  items: [],

  push: (item) => {
    toastSeq += 1;
    const id = `toast-${Date.now()}-${toastSeq}`;
    const entry: ToastItem = { id, ...item };

    set((state) => ({
      items: [...state.items.slice(-4), entry],
    }));

    if (item.durationMs > 0) {
      const handle = window.setTimeout(() => {
        timers.delete(id);
        get().dismiss(id);
      }, item.durationMs);
      timers.set(id, handle);
    }
    return id;
  },

  dismiss: (id) => {
    const handle = timers.get(id);
    if (handle !== undefined) {
      window.clearTimeout(handle);
      timers.delete(id);
    }
    set((state) => ({
      items: state.items.filter((t) => t.id !== id),
    }));
  },

  clear: () => {
    for (const handle of timers.values()) {
      window.clearTimeout(handle);
    }
    timers.clear();
    set({ items: [] });
  },
}));

/**
 * 全局轻提示快捷调用接口。
 */
export const toast = {
  info(message: string, title?: string, durationMs = 3500): string {
    return useToastStore.getState().push({
      variant: 'info',
      message,
      title,
      durationMs,
    });
  },
  success(message: string, title?: string, durationMs = 3200): string {
    return useToastStore.getState().push({
      variant: 'success',
      message,
      title,
      durationMs,
    });
  },
  warning(message: string, title?: string, durationMs = 4500): string {
    return useToastStore.getState().push({
      variant: 'warning',
      message,
      title,
      durationMs,
    });
  },
  error(message: string, title?: string, durationMs = 5200): string {
    return useToastStore.getState().push({
      variant: 'error',
      message,
      title,
      durationMs,
    });
  },
  dismiss(id: string): void {
    useToastStore.getState().dismiss(id);
  },
};

const VARIANT_META: Record<
  ToastVariant,
  {
    icon: typeof Info;
    iconClass: string;
    borderClass: string;
  }
> = {
  info: {
    icon: Info,
    iconClass: 'text-[var(--accent)]',
    borderClass: 'border-[var(--border-subtle)]',
  },
  success: {
    icon: CheckCircle2,
    iconClass: 'text-[var(--success)]',
    borderClass: 'border-[color-mix(in_srgb,var(--success)_35%,var(--border-subtle))]',
  },
  warning: {
    icon: AlertTriangle,
    iconClass: 'text-[var(--warning)]',
    borderClass: 'border-[color-mix(in_srgb,var(--warning)_40%,var(--border-subtle))]',
  },
  error: {
    icon: AlertCircle,
    iconClass: 'text-[var(--danger)]',
    borderClass: 'border-[color-mix(in_srgb,var(--danger)_40%,var(--border-subtle))]',
  },
};

/**
 * 全局 Toast 展示容器，挂载于应用根节点。
 */
export function ToastViewport() {
  const items = useToastStore((s) => s.items);
  const dismiss = useToastStore((s) => s.dismiss);

  if (items.length === 0) {
    return null;
  }

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 top-3 z-[100] flex flex-col items-center gap-2 px-3 md:inset-x-auto md:right-4 md:top-4 md:items-end md:px-0"
    >
      {items.map((item) => {
        const meta = VARIANT_META[item.variant];
        const Icon = meta.icon;
        return (
          <div
            key={item.id}
            role="status"
            className={cn(
              'pointer-events-auto flex w-full max-w-sm items-start gap-2.5 rounded-xl border bg-[var(--bg-surface)] px-3.5 py-3 text-sm text-[var(--text-primary)] shadow-[var(--shadow-floating)] transition-all',
              meta.borderClass,
            )}
          >
            <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', meta.iconClass)} />
            <div className="min-w-0 flex-1">
              {item.title && (
                <div className="mb-0.5 font-medium leading-snug">
                  {item.title}
                </div>
              )}
              <div className="break-words text-[13px] leading-relaxed text-[var(--text-secondary)]">
                {item.message}
              </div>
            </div>
            <button
              type="button"
              onClick={() => dismiss(item.id)}
              aria-label="关闭提示"
              className="rounded-md p-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
