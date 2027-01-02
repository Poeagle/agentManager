import { render, screen, fireEvent } from '@testing-library/react';
import { it, expect } from 'vitest';
import { AgentTimeline } from '../src/components/AgentTimeline';
it('separates calls from settlements, includes session transitions and raw costs, and preserves unknown cache', () => {
  const call = { segment: 1, input: 900, read: 800, fresh: 100, unit: 'USD', cost: 1, at: 1000 };
  const view = render(
    <AgentTimeline
      timezone="UTC"
      timeline={{
        limited: false,
        events: [],
        calls: [
          call,
          { ...call, at: 2000, input: 800, read: 500, fresh: 300, cost: 1.4 },
          { ...call, at: 3000, segment: 2, input: 200, read: null, fresh: null, cost: 5 },
          { ...call, at: 4000, segment: 2, input: 200, read: null, fresh: null, unit: 'credits', cost: 50 },
          { ...call, at: 5000, segment: 3, turn: true, requests: 8 },
        ],
      }}
    />,
  );
  expect(screen.getByRole('slider')).toHaveAttribute('aria-valuemax', '4');
  expect(view.container.querySelector('.ri-sample')).not.toHaveTextContent('缓存率');
  expect(screen.getByRole('button', { name: '输入最大下降 600' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '费用最大增加 45' }));
  expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '4');
  fireEvent.click(screen.getByRole('button', { name: '整轮结算' }));
  expect(screen.queryByRole('slider')).toBeNull();
  expect(view.container.querySelector('.ri-sample')).toHaveTextContent('8 次请求');
});
