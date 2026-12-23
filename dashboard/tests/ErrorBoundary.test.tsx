import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { isDynamicModuleLoadError } from '../src/lib/module-load-error';
import { ErrorBoundary } from '../src/components/ErrorBoundary';

function BrokenView({ error }: { error: Error }) {
  throw error;
}

describe('ErrorBoundary', () => {
  it('supports a local recovery view without replacing the surrounding workspace', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<div>Workspace stays mounted<ErrorBoundary fallback={() => <div role="alert">Switch to source</div>}>
      <BrokenView error={new TypeError("Cannot read properties of null (reading 'useRef')")} />
    </ErrorBoundary></div>);
    expect(screen.getByText('Workspace stays mounted')).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('Switch to source');
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
  });
  it('recognizes browser and bundler dynamic-import failures', () => {
    expect(isDynamicModuleLoadError(new TypeError(
      'Failed to fetch dynamically imported module: http://localhost/src/ProjectView.tsx',
    ))).toBe(true);
    expect(isDynamicModuleLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isDynamicModuleLoadError(new Error('Loading chunk 42 failed'))).toBe(true);
    expect(isDynamicModuleLoadError(new Error('ordinary render failure'))).toBe(false);
  });

  it('does not offer the ineffective view-only retry for a rejected lazy import', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <ErrorBoundary label="项目「octoally-app」">
        <BrokenView error={new TypeError('Failed to fetch dynamically imported module: /ProjectView.tsx')} />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('heading')).toHaveTextContent('Agents · 页面加载失败');
    expect(screen.getByRole('alert')).toHaveTextContent('暂时无法加载项目「octoally-app」，请刷新页面重试。');
    const detail = screen.getByText(/Failed to fetch dynamically imported module/);
    expect(detail).not.toBeVisible();
    await userEvent.click(screen.getByText('查看技术详情'));
    expect(detail).toBeVisible();
    expect(screen.getByRole('button', { name: '刷新重试' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
  });

  it.each(['项目列表', '共享对话', '定时任务', undefined])('uses a common heading for %s', label => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<ErrorBoundary label={label}><BrokenView error={new Error('Loading chunk 42 failed')} /></ErrorBoundary>);
    expect(screen.getByRole('heading')).toHaveTextContent(/^Agents · 页面加载失败$/);
    expect(screen.getByRole('alert')).toHaveTextContent('暂时无法加载' + (label || '当前页面'));
  });

  it('can retry an ordinary render error without reloading the app', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();
    let shouldThrow = true;

    function RecoverableView() {
      if (shouldThrow) throw new Error('ordinary render failure');
      return <div>Recovered</div>;
    }

    render(
      <ErrorBoundary label="项目「octoally-app」">
        <RecoverableView />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('heading')).toHaveTextContent('Agents · 页面显示异常');
    expect(screen.getByRole('button', { name: '刷新页面' })).toBeVisible();
    expect(screen.getByText('ordinary render failure')).not.toBeVisible();
    shouldThrow = false;
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(screen.getByText('Recovered')).toBeInTheDocument();
  });
});
