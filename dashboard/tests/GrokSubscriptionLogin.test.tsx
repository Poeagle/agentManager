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
  vi.stubGlobal('open', vi.fn(() => ({ closed: false })));
});

const mount = (props: Partial<Parameters<typeof GrokSubscriptionLogin>[0]> = {}) => render(
  <QueryClientProvider client={client}>
    <GrokSubscriptionLogin agentId="codex" {...props} />
  </QueryClientProvider>,
);

it('opens the login page and completes without asking for provider fields', async () => {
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
  expect(screen.queryByLabelText('Grok Provider ID')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '打开登录页' }));
  await waitFor(() => expect(window.open).toHaveBeenCalledWith(
    'https://auth.x.ai/oauth2/authorize?state=s',
    '_blank',
    'noopener,noreferrer',
  ));
  expect(window.open).not.toHaveBeenCalledWith('about:blank', '_blank', 'noopener,noreferrer');
  expect(screen.getByRole('link', { name: /登录页/ })).toHaveAttribute('href', 'https://auth.x.ai/oauth2/authorize?state=s');
  const callback = await screen.findByLabelText('Grok 回调地址');
  expect(callback).toBeEnabled();
  fireEvent.change(callback, { target: { value: 'http://127.0.0.1:56121/callback?code=abc&state=s' } });
  fireEvent.click(screen.getByRole('button', { name: '完成登录' }));
  await waitFor(() => expect(api.agentManagement.completeGrokSubscription).toHaveBeenCalledWith('codex', {
    sessionId: 'session-1',
    callback: 'http://127.0.0.1:56121/callback?code=abc&state=s',
  }));
  expect(await screen.findByRole('status')).toHaveTextContent('已接入 user@example.com');
});

it('keeps the callback disabled until a login page exists', () => {
  mount({ readOnly: true, providerId: 'grok' });
  expect(screen.getByRole('button', { name: '打开登录页' })).toBeDisabled();
  expect(screen.getByLabelText('Grok 回调地址')).toBeDisabled();
});
