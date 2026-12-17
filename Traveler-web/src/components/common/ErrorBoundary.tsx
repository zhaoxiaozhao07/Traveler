import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

/**
 * 应用顶层错误边界：捕获未预期渲染异常并展示友好的中文恢复页，避免整页白屏。
 */
export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  public state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
  };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || '页面渲染发生未预期错误',
    };
  }

  public componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Traveler 页面渲染异常:', error, info.componentStack);
  }

  private handleReload = (): void => {
    window.location.reload();
  };

  private handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: '' });
  };

  public render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="flex h-[100dvh] w-full items-center justify-center bg-[var(--bg-canvas)] px-4 text-[var(--text-primary)]">
        <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center shadow-[var(--shadow-floating)]">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--director-warn-bg)] text-[var(--director-warn)]">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <h1 className="text-base font-semibold">页面遇到渲染异常</h1>
          <p className="mt-2 break-words text-xs leading-relaxed text-[var(--text-secondary)]">
            {this.state.errorMessage}
          </p>
          <div className="mt-5 flex items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={this.handleReset}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              尝试恢复
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90 dark:text-[#131314]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              刷新页面
            </button>
          </div>
        </div>
      </div>
    );
  }
}
