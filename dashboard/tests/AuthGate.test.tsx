import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthGate } from '../src/components/AuthGate';
import { api } from '../src/lib/api';

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    api: {
      ...actual.api,
      auth: {
        ...actual.api.auth,
        status: vi.fn(),
        setup: vi.fn(),
        login: vi.fn(),
        logout: vi.fn(),
      },
    },
  };
});

beforeEach(() => vi.clearAllMocks());

function renderAuthGate(children: Parameters<typeof AuthGate>[0]['children']) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AuthGate>{children}</AuthGate>
    </QueryClientProvider>,
  );
}

describe('AuthGate', () => {
  it('recovers automatically when a restart interrupts the first status request', async () => {
    vi.useFakeTimers();
    vi.mocked(api.auth.status).mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ needsSetup: false, authenticated: false, user: null });
    const view = renderAuthGate(() => <div>private</div>);
    try {
      await act(async () => vi.advanceTimersByTimeAsync(800));
      expect(screen.getByRole('heading', { name: '登录 Agents' })).toBeInTheDocument();
      await act(async () => vi.advanceTimersByTimeAsync(6000));
      expect(api.auth.status).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      vi.mocked(api.auth.status).mockReset();
      vi.useRealTimers();
    }
  });

  it('renders authenticated content with the resolved user', async () => {
    vi.mocked(api.auth.status).mockResolvedValue({
      needsSetup: false,
      authenticated: true,
      user: { id: 'u1', username: 'alice', display_name: 'Alice', role: 'admin' },
    });
    renderAuthGate((user) => <div>Welcome {user.display_name}</div>);
    expect(await screen.findByText('Welcome Alice')).toBeInTheDocument();
  });

  it('leaves the spinner when the login status request times out and lets the user retry', async () => {
    const timeout = new AbortController();
    const timeoutSignal = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
    vi.stubGlobal('fetch', vi.fn((_url, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    })));
    try {
      const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
      vi.mocked(api.auth.status).mockImplementationOnce(actual.api.auth.status)
        .mockResolvedValueOnce({ needsSetup: false, authenticated: false, user: null });
      renderAuthGate(() => <div>private</div>);
      expect(timeoutSignal).toHaveBeenCalledWith(10_000);
      await act(async () => timeout.abort(new DOMException('Timed out', 'TimeoutError')));
      expect(await screen.findByRole('alert')).toHaveTextContent('无法读取登录状态');
      expect(screen.getByRole('heading')).toHaveTextContent('Agents · 页面加载失败');
      await userEvent.click(screen.getByRole('button', { name: '重试' }));
      expect(await screen.findByRole('heading', { name: '登录 Agents' })).toBeInTheDocument();
    } finally {
      timeoutSignal.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('shows first-run setup and validates required credentials', async () => {
    vi.mocked(api.auth.status).mockResolvedValue({ needsSetup: true, authenticated: false, user: null });
    renderAuthGate(() => <div>private</div>);
    expect(await screen.findByRole('heading', { name: '创建管理员账户' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '创建并进入' })).toBeDisabled();
  });

  it('submits login credentials and displays API failures', async () => {
    vi.mocked(api.auth.status).mockResolvedValue({ needsSetup: false, authenticated: false, user: null });
    vi.mocked(api.auth.login).mockRejectedValue(new Error('Invalid username or password'));
    const user = userEvent.setup();
    renderAuthGate(() => <div>private</div>);

    await user.type(await screen.findByLabelText('用户名'), 'alice');
    await user.type(screen.getByLabelText('密码'), 'wrong-password');
    await user.click(screen.getByRole('button', { name: '登录' }));

    await waitFor(() => expect(api.auth.login).toHaveBeenCalledWith({ username: 'alice', password: 'wrong-password' }));
    expect(await screen.findByText('Invalid username or password')).toBeInTheDocument();
  });
});
