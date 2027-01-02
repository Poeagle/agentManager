import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Plot } from '../src/components/InsightPlot';
import type { InsightReport } from '../../server/src/shared/request-insights';

beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} }));
afterEach(() => vi.unstubAllGlobals());

function chart(hours: number[], interval: InsightReport['interval'] = 'hour') {
  const points = hours.map((h, i) => ({
    at: h * 3600000, until: (h + 1) * 3600000, requests: 1, priced: 1,
    hit: i === 0 ? 0 : 89, cost: i, total: 10,
  }));
  const report = { summary: points[0], interval, points, timezone: 'Asia/Shanghai' } as InsightReport;
  const hover = vi.fn(), onSelect = vi.fn(), onZoom = vi.fn();
  const { container } = render(<Plot report={report} lines={['hit', 'cost', 'total']} index={null}
    hover={hover} onSelect={onSelect} onZoom={onZoom} />);
  const path = (key: string) => container.querySelector(`[data-series="${key}"] path`)!.getAttribute('d')!;
  return { path, container, hover, onSelect, onZoom };
}

it('breaks rates, costs and tokens across idle hours, retaining observed zero and adjacent values', () => {
  const { path } = chart([0, 1, 7, 8]);
  for (const key of ['hit', 'cost', 'total']) expect(path(key).match(/[ML]/g)).toEqual(['M', 'L', 'M', 'L']);
  expect(path('hit')).toMatch(/^M[\d.]+ 100L/);
});

it('keeps isolated readings visible even in dense plots', () => {
  const { container } = chart([0, ...Array.from({length: 50}, (_, i) => i + 3), 60]);
  expect(container.querySelectorAll('[data-series="hit"] ~ i')).toHaveLength(2);
});

it.each(['turn', 'request'] as const)('preserves ordinal %s adjacency', (interval) => {
  expect(chart([0, 8], interval).path('hit')).toContain('L');
});

it('does not select a distant data point in an empty interval', () => {
  const { container, hover, onSelect } = chart([0, 9]);
  const slider = screen.getByRole('slider');
  vi.stubGlobal('PointerEvent', MouseEvent);
  vi.spyOn(container.querySelector('.ri-field')!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,1000,100));
  slider.setPointerCapture = vi.fn();
  fireEvent.pointerMove(slider, {clientX: 500});
  expect(hover).toHaveBeenLastCalledWith(null);
  fireEvent.pointerDown(slider, {clientX: 500, button: 0});
  fireEvent.pointerUp(slider, {clientX: 500});
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.pointerMove(slider, {clientX: 950});
  expect(hover).toHaveBeenLastCalledWith(1);
});

it('switches the primary pane without dropping the other scales or bridging idle hours', () => {
  const { container, path } = chart([0, 1, 7, 8]);
  const order = () => Array.from(container.querySelectorAll('[data-series]'), el => el.getAttribute('data-series'));
  fireEvent.click(screen.getByRole('button', { name: '主图切换为总 Token' }));
  expect(order()).toEqual(['total', 'hit', 'cost']);
  const continuous = path('total');
  fireEvent.click(screen.getByRole('button', { name: '活跃时段' }));
  expect(path('total')).not.toBe(continuous);
  expect(path('total').match(/[ML]/g)).toEqual(['M', 'L', 'M', 'L']);
  expect(screen.getByText(/省略/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '连续时间' }));
  expect(path('total')).toBe(continuous);
});
