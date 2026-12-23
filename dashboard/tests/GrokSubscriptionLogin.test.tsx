import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { GrokSubscriptionLogin } from '../src/components/GrokSubscriptionLogin';
import { api } from '../src/lib/api';

vi.mock('../src/lib/api', async original => {
  const actual = await original<typeof import('../src/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      agentManagement: {
        ...actual.api.agentManagement,
        startGrokSubscription: vi.fn(),
        completeGrokSubscription: vi.fn(),
      },
    },
  };
});

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.clearAllMocks();
});

const mount = (props: Partial<Parameters<typeof GrokSubscriptionLogin>[0]> = {}) => render(
  <QueryClientProvider client={client}>
    <GrokSubscriptionLogin agentId="codex" {...props} />
  </QueryClientProvider>,
);

it('keeps login actions on one row and submits the pasted callback', async () => {
  vi.mocked(api.agentManagement.startGrokSubscription).mockResolvedValue({
    authUrl: 'https://auth.x.ai/oauth2/authorize?state=s',
    sessionId: 'session-1',
    state: 's',
  });
  vi.mocked(api.agentManagement.completeGrokSubscription).mockResolvedValue({
    email: 'user@example.com',
    models: ['grok-4.7'],
    restarted: false,
    provider: null,
  });
  mount();
  fireEvent.click(screen.getByRole('button', { name: '用 Grok 订阅登录' }));
  expect(screen.getByRole('region', { name: 'Grok 订阅登录' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '生成登录链接' }));
  const callback = await screen.findByLabelText('Grok 回调地址');
  expect(callback.closest('.grok-subscription-login-row')).toContainElement(screen.getByRole('link', { name: /打开登录页/ }));
  fireEvent.change(callback, { target: { value: 'http://127.0.0.1:56121/callback?code=abc&state=s' } });
  fireEvent.click(screen.getByRole('button', { name: '完成登录' }));
  await waitFor(() => expect(api.agentManagement.completeGrokSubscription).toHaveBeenCalledWith('codex', {
    sessionId: 'session-1',
    callback: 'http://127.0.0.1:56121/callback?code=abc&state=s',
    providerId: 'grok',
    name: 'Grok',
  }));
  expect(await screen.findByRole('status')).toHaveTextContent('已接入 user@example.com');
});

it('disables subscription login when the provider form is read only', () => {
  mount({ readOnly: true, providerId: 'grok' });
  expect(screen.getByRole('button', { name: '重新登录 Grok 订阅' })).toBeDisabled();
});
