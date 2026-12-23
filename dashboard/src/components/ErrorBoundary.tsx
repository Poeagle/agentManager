import { Component, type ErrorInfo, type ReactNode } from 'react';
import { isDynamicModuleLoadError } from '../lib/module-load-error';

interface PageErrorProps {
  message: string;
  detail?: string;
  retry?: () => void;
  pending?: boolean;
  renderFailure?: boolean;
}

export function PageError({ message, detail, retry, pending, renderFailure }: PageErrorProps) {
  const reload = () => window.location.reload();
  return (
    <div className="h-full [#root>&]:h-dvh flex overflow-auto p-4" style={{ background: 'var(--bg-primary)' }}>
      <div className="m-auto min-w-0 w-full max-w-md rounded-lg border p-4 [overflow-wrap:anywhere]"
        style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}>
        <div role="alert">
          <h2 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
            Agents · {renderFailure ? '页面显示异常' : '页面加载失败'}
          </h2>
          <p className="mt-2 text-xs" style={{ color: 'var(--text-secondary)' }}>{message}</p>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className="rounded px-3 py-1.5 text-xs font-medium disabled:opacity-60"
            style={{ background: 'var(--accent)', color: 'white' }} onClick={retry ?? reload} disabled={pending}>
            {retry ? '重试' : '刷新重试'}
          </button>
          {renderFailure && (
            <button type="button" className="rounded px-3 py-1.5 text-xs"
              style={{ background: 'var(--bg-tertiary)', color: 'var(--text-primary)' }} onClick={reload}>
              刷新页面
            </button>
          )}
        </div>
        {detail && (
          <details className="mt-3 text-xs" style={{ color: 'var(--text-secondary)' }}>
            <summary className="cursor-pointer w-fit">查看技术详情</summary>
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{detail}</pre>
          </details>
        )}
      </div>
    </div>
  );
}

interface ErrorBoundaryProps {
  children: ReactNode;
  label?: string;
  fallback?: (error: Error) => ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(typeof error === 'string' ? error : '') };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[${this.props.label || 'Agents'}] render failed`, error, info);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback) return this.props.fallback(error);
    const label = this.props.label || '当前页面';
    // React.lazy caches rejected imports, so resetting the boundary alone cannot retry them.
    if (isDynamicModuleLoadError(error)) {
      return <PageError message={`暂时无法加载${label}，请刷新页面重试。`} detail={error.message} />;
    }
    return <PageError renderFailure message={`暂时无法显示${label}，请重试或刷新页面。`}
      detail={error.message} retry={() => this.setState({ error: null })} />;
  }
}
