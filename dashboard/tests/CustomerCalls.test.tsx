import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { CustomerCalls } from '../src/components/CustomerCalls';
import { fetchJSON } from '../src/lib/api';

vi.mock('../src/lib/api', () => ({ fetchJSON: vi.fn() }));
vi.mock('../src/components/MarkdownContent', () => ({ MarkdownContent: () => null }));

it('labels upstream HTTP 200 separately from failed delivery and avoids guessing old stream modes', async () => {
  const client = new QueryClient();
  vi.mocked(fetchJSON).mockResolvedValueOnce({
    calls: [
      {
        id: 1,
        started_at: 1234,
        protocol: 'responses',
        model: 'm',
        stream: false,
        status: 'failed',
        http_status: 200,
        first_token_ms: null,
        input_tokens: null,
        output_tokens: null,
        cached_tokens: null,
        duration_ms: 1200,
        tokens_per_second: null,
        has_content: false,
      },
    ],
  });
  const view = render(
    <QueryClientProvider client={client}>
      <CustomerCalls name="fixture" url="/fixture" onClose={() => {}}>
        {null}
      </CustomerCalls>
    </QueryClientProvider>,
  );
  try {
    expect(await screen.findByText('失败')).toBeVisible();
    expect(screen.getByText('上游 HTTP 200')).toBeVisible();
    expect(screen.queryByText(/非流式/)).toBeNull();
  } finally {
    view.unmount();
    client.clear();
  }
});

it('distinguishes uncached responses from missing usage and shows the percentage of total input', async () => {
  const client = new QueryClient();
  vi.mocked(fetchJSON).mockResolvedValueOnce({
    calls: [
      [14404, 14232],
      [14235, 0],
      [0, 0],
      [14000, null],
    ].map(([input_tokens, cached_tokens], id) => ({
      id,
      started_at: 1234,
      protocol: 'responses',
      model: 'm',
      status: 'success',
      input_tokens,
      cached_tokens,
    })),
  });
  const view = render(
    <QueryClientProvider client={client}>
      <CustomerCalls name="fixture" url="/rates" onClose={() => {}}>
        {null}
      </CustomerCalls>
    </QueryClientProvider>,
  );
  try {
    expect(await screen.findByText('98.81%')).toBeVisible();
    expect(screen.getByText('0.00%')).toBeVisible();
    expect(
      [...view.baseElement.querySelectorAll('td[data-label="缓存 / 缓存率"] small')].map(
        (el) => el.textContent,
      ),
    ).toEqual(['98.81%', '0.00%', '—', '—']);
  } finally {
    view.unmount();
    client.clear();
  }
});
