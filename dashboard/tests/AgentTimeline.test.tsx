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
  expect(screen.queryByText(/输入最大下降|部分记录/)).toBeNull();
  fireEvent.keyDown(screen.getByRole('slider'),{key:'End'});
  expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '4');
  fireEvent.click(screen.getByRole('button', { name: '整轮结算' }));
  expect(screen.queryByRole('slider')).toBeNull();
  expect(view.container.querySelector('.ri-sample')).toHaveTextContent('8 次请求');
});

it('keeps the event table visible without inventing events and lets users inspect actual requests',()=>{
 const call={segment:1,input:900,read:800,fresh:100,at:1000};
 const view=render(<AgentTimeline timezone="UTC" timeline={{limited:false,events:[],calls:[call,{...call,at:2000}]}}/>);
 expect(screen.getByRole('table',{name:'轨迹事件'})).toHaveTextContent('所选时间内没有记录到事件');
 fireEvent.click(screen.getByRole('button',{name:/请求明细/}));
 expect(screen.getByRole('table',{name:'轨迹请求明细'})).toHaveTextContent('900');
 fireEvent.click(screen.getByRole('button',{name:/事件 · 0/}));
 view.rerender(<AgentTimeline timezone="UTC" timeline={{limited:false,events:[{kind:'retry',at:2000}],calls:[call,{...call,at:2000}]}}/>);
 expect(screen.getByRole('table',{name:'轨迹事件'})).toHaveTextContent('重试');
});
it('links a large list to one plot in either direction and keeps the DOM bounded',()=>{
 const calls=Array.from({length:3100},(_,i)=>({segment:1,input:i+1,read:i,fresh:1,at:1000*i,cost:i/10000,unit:'USD'}));
 const view=render(<AgentTimeline timezone="UTC" timeline={{limited:false,events:[],calls}}/>);
 expect(screen.queryByText(/最大下降|最大回落|费用最大增加/)).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:/请求明细/}));
 const graph=screen.getByRole('slider');
 expect(graph.querySelectorAll('svg')).toHaveLength(1);
 expect(graph).toHaveTextContent('50%');
 expect(view.container.querySelectorAll('tbody tr').length).toBeLessThan(60);
 fireEvent.keyDown(graph,{key:'Home'});
 expect(view.container.querySelector('.ri-mark-selected')).toHaveTextContent('00:00:00');
 fireEvent.mouseEnter(screen.getByText(/00:00:02\./).closest('tr')!);
 expect(graph).toHaveAttribute('aria-valuenow','3');
});
