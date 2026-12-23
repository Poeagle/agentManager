import { StrictMode } from 'react';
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
        previewGrokModels: vi.fn(),
        completeGrokSubscription: vi.fn(),
      },
    },
  };
});

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.clearAllMocks();
  vi.mocked(api.agentManagement.previewGrokModels).mockResolvedValue({models:['grok-4.7']});
  vi.stubGlobal('open', vi.fn(() => null));
});

const mount = (props: Partial<Parameters<typeof GrokSubscriptionLogin>[0]> = {}) => render(
  <QueryClientProvider client={client}>
    <StrictMode><GrokSubscriptionLogin agentId="codex" {...props} /></StrictMode>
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

  await waitFor(() => expect(window.open).toHaveBeenCalledWith(
    'https://auth.x.ai/oauth2/authorize?state=s',
    '_blank',
    'noopener,noreferrer',
  ));
  expect(window.open).not.toHaveBeenCalledWith('about:blank', '_blank', 'noopener,noreferrer');
  expect(screen.getByRole('link', { name: /登录页/ })).toHaveAttribute('href', 'https://auth.x.ai/oauth2/authorize?state=s');
  const callback = await screen.findByLabelText('Grok 回调地址');
  expect(callback).toBeEnabled();
  expect(screen.queryByText(/浏览器拦截/)).toBeNull();
  fireEvent.change(callback, { target: { value: 'https://accounts.x.ai/login?state=s' } });
  expect(screen.getByRole('alert')).toHaveTextContent('登录页');
  fireEvent.change(callback, { target: { value: 'http://127.0.0.1:56121/callback?code=abc&state=old' } });
  expect(screen.getByRole('alert')).toHaveTextContent('本次');
  expect(api.agentManagement.completeGrokSubscription).not.toHaveBeenCalled();
  fireEvent.change(callback, { target: { value: 'http://127.0.0.1:56121/callback?code=abc&state=s' } });

  fireEvent.click(await screen.findByRole('button', {name:'添加 Provider'}));
  await waitFor(() => expect(api.agentManagement.previewGrokModels).toHaveBeenCalledWith('codex', {
    sessionId: 'session-1',
    callback: 'http://127.0.0.1:56121/callback?code=abc&state=s',
  }));
  expect(await screen.findByText('已接入 user@example.com')).toBeVisible();
});

it('keeps read-only settings inactive', () => {
  mount({ readOnly: true, providerId: 'grok' });
  expect(screen.getByRole('button', { name: '打开登录页' })).toBeDisabled();
  expect(screen.queryByLabelText('Grok 回调地址')).toBeNull();
});

it('requires an explicit action to reauthorize an existing provider', async () => {
  vi.mocked(api.agentManagement.startGrokSubscription).mockResolvedValue({
    authUrl: 'https://auth.x.ai/oauth2/authorize?state=s', sessionId: 'session-2', state: 's',
  });
  mount({ providerId: 'grok' });
  expect(api.agentManagement.startGrokSubscription).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '打开登录页' }));
  await waitFor(() => expect(api.agentManagement.startGrokSubscription).toHaveBeenCalledTimes(1));
});

it('waits for local consent, previews before saving and limits the default to selected models', async () => {
  vi.mocked(api.agentManagement.startGrokSubscription).mockResolvedValue({
    authUrl:'https://auth.x.ai/oauth2/authorize',sessionId:'local',state:'s',automatic:true,
  });
  vi.mocked(api.agentManagement.previewGrokModels).mockResolvedValueOnce({pending:true}).mockResolvedValueOnce({models:['a','b','c']});
  vi.mocked(api.agentManagement.completeGrokSubscription).mockResolvedValue({models:['a','c'],email:'',provider:null,restarted:true});
  mount();
  const save = await screen.findByRole('button',{name:'添加 Provider'});
  expect(screen.queryByLabelText('Grok 回调地址')).toBeNull();
  expect(api.agentManagement.completeGrokSubscription).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('启用 b'));
  fireEvent.change(screen.getByLabelText('默认模型'),{target:{value:'c'}});
  fireEvent.click(save);
  await waitFor(() => expect(api.agentManagement.completeGrokSubscription).toHaveBeenCalledWith('codex',{
    sessionId:'local',models:['a','c'],defaultModel:'c',
  }));
  expect(await screen.findByText('Grok 订阅已接入')).toBeVisible();
});
