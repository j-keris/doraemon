import React from "react";
import { AlertTriangle, Home, RotateCcw } from "lucide-react";

interface ErrorBoundaryProps {
  children: React.ReactNode;
  scope?: string;
  onGoHome?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(
      `[doraemon][ErrorBoundary${this.props.scope ? `:${this.props.scope}` : ""}]`,
      error,
      info.componentStack,
    );
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
  };

  private handleGoHome = (): void => {
    this.setState({ error: null });
    if (this.props.onGoHome) {
      this.props.onGoHome();
    } else {
      window.location.reload();
    }
  };

  render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const message = error.message?.trim() || "发生了未预期的渲染错误";

    return (
      <div className="flex h-full min-h-[240px] w-full items-center justify-center bg-[var(--bg-app)] p-6 text-[var(--text-primary)]">
        <div className="w-full max-w-md rounded-[20px] border border-[var(--border-color)] bg-[var(--bg-surface)] p-6 [box-shadow:var(--panel-shadow)]">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-rose-500/25 bg-rose-500/10 text-rose-500">
              <AlertTriangle className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                页面渲染异常
              </h2>
              <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                当前模块遇到未捕获错误，其他功能不受影响。你可以重试或返回首页。
              </p>
            </div>
          </div>

          <div className="mt-4 max-h-28 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[11.5px] break-words text-[var(--text-muted)]">
            {message}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={this.handleGoHome}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-color)] bg-[var(--btn-secondary-bg)] px-3.5 text-[12px] font-medium text-[var(--text-primary)] [box-shadow:var(--btn-secondary-shadow)] transition hover:border-[var(--border-strong)] hover:bg-[var(--btn-secondary-hover)]"
            >
              <Home className="h-3.5 w-3.5" />
              {this.props.onGoHome ? "返回首页" : "重新加载"}
            </button>
            <button
              type="button"
              onClick={this.handleRetry}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-[var(--cta-bg)] px-3.5 text-[12px] font-medium text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)] transition hover:bg-[var(--cta-bg-hover)]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              重试
            </button>
          </div>
        </div>
      </div>
    );
  }
}
