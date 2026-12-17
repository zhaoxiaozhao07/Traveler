import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Compass,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Loader2,
  ShieldAlert,
} from 'lucide-react';
import { ApiError, verifyAuthToken } from '@/api/client';
import { wsManager } from '@/api/ws';
import { toast } from '@/components/common/Toast';
import { useAuthStore } from '@/stores/useAuthStore';

/**
 * 同源直连访问令牌鉴权门禁页。
 * 当后端开启 RP_AUTH_TOKEN 且当前请求返回 401 时展示。
 */
export function AuthGate() {
  const queryClient = useQueryClient();
  const storedToken = useAuthStore((s) => s.token);
  const setToken = useAuthStore((s) => s.setToken);

  const [inputToken, setInputToken] = useState(storedToken);
  const [showToken, setShowToken] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const origin =
    typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8000';

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = inputToken.trim();
    setSubmitting(true);
    setErrorMessage(null);

    try {
      const ok = await verifyAuthToken(cleaned);
      if (!ok) {
        setErrorMessage('访问令牌校验未通过，请核对后端配置的 RP_AUTH_TOKEN');
        return;
      }
      setToken(cleaned);
      wsManager.reconnectNow();
      await queryClient.invalidateQueries();
      toast.success('令牌验证成功，已连接到 Traveler 服务');
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('无法连接至 Traveler 后端，请确认服务已启动');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-[100dvh] w-full items-center justify-center bg-[var(--bg-canvas)] px-4">
      <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 shadow-[var(--shadow-floating)] sm:p-8">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
            <Compass className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">
              Traveler
            </h1>
            <p className="text-xs text-[var(--text-secondary)]">
              请输入访问 Token 以连接当前服务
            </p>
          </div>
        </div>

        <div className="mb-5 flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2.5 text-xs text-[var(--text-secondary)]">
          <Globe className="h-4 w-4 shrink-0 text-[var(--accent)]" />
          <span className="shrink-0">当前服务地址：</span>
          <span className="truncate font-mono text-[var(--text-primary)]">
            {origin}
          </span>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="traveler-auth-token"
              className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]"
            >
              <KeyRound className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              访问 Token
            </label>
            <div className="relative">
              <input
                id="traveler-auth-token"
                type={showToken ? 'text' : 'password'}
                value={inputToken}
                onChange={(e) => {
                  setInputToken(e.target.value);
                  if (errorMessage) {
                    setErrorMessage(null);
                  }
                }}
                placeholder="输入后端 RP_AUTH_TOKEN（免鉴权环境可留空）"
                autoComplete="current-password"
                autoFocus
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] py-2.5 pl-3.5 pr-10 text-sm text-[var(--text-primary)] outline-none transition-colors placeholder:text-[var(--text-secondary)]/70 focus:border-[var(--accent)]"
              />
              <button
                type="button"
                onClick={() => setShowToken((v) => !v)}
                aria-label={showToken ? '隐藏令牌' : '显示令牌'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {showToken ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </button>
            </div>
          </div>

          {errorMessage && (
            <div className="flex items-start gap-2 rounded-xl bg-[var(--danger-bg)] px-3 py-2.5 text-xs text-[var(--danger)]">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="leading-relaxed">{errorMessage}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-sm font-medium text-white transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-60 dark:text-[#131314]"
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            {submitting ? '正在校验连接…' : '验证并进入'}
          </button>
        </form>

        <p className="mt-4 text-center text-[11px] leading-relaxed text-[var(--text-secondary)]">
          令牌仅保存在当前浏览器本地存储中，用于向同源后端发送 Bearer 鉴权请求头。
        </p>
      </div>
    </div>
  );
}
