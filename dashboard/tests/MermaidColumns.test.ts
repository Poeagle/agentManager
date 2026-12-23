import {expect, it} from 'vitest';
import {planColumns} from '../src/lib/mermaid-columns';
import {clearer, flowchartQuality} from '../src/lib/mermaid-quality';

const card = (i = 0) => ({depth: 40 + i * 3, span: 100 + i * 9});

// Enumerate every possible subset of two or more continuing arms.
// Vary card sizes, depth, labels, reading axis and which node closes the loop.
it('keeps every subset of a fork clear of the return and gives the join a straight continuation', () => {
  for (let count = 2; count <= 8; count++) {
    for (let mask = 1; mask < 1 << count; mask++) {
      if (!(mask & (mask - 1))) continue;
      const start = card(), fork = card(), join = card(3), end = card();
      const cards = [start, fork, join, end];
      const back = {from: end, to: mask % 2 ? start : fork};
      const edges = [{from: start, to: fork}, {from: join, to: end}, back];
      const heads = [];
      for (let i = 0; i < count; i++) {
        let from = fork;
        for (let j = 0; j <= i % 3; j++) {
          const to = card(i + j);
          if (!j) heads.push(to);
          cards.push(to);
          edges.push({from, to});
          from = to;
        }
        if (mask & (1 << i)) edges.push({from, to: join});
      }
      const label = 80;
      const plan = planColumns(cards, edges, count % 2 === 0, e => e.to === join ? label : 0)!;
      const at = (c: typeof start) => plan.positions.get(c)!;
      expect(plan.positions.size).toBe(cards.length);
      expect(plan.lanes.size).toBe(1);
      expect(plan.lanes.get(back)).toBeGreaterThan(Math.max(...cards.slice(1).map(c => at(c).v + at(c).span / 2)));
      expect([fork, join, end].every(c => at(c).v === at(start).v)).toBe(true);
      expect(heads.every((c, i) => !i || at(c).v - at(heads[i-1]).v >
        (at(c).span + at(heads[i-1]).span) / 2)).toBe(true);
      for (const {from, to} of edges) {
        if (from === end) continue;
        const space = at(to).u - at(from).u - (to.depth + from.depth) / 2;
        expect(space).toBeGreaterThan(to === join ? label : 0);
      }
    }
  }
});

it('keeps nested returns separate, and declines ambiguous or disconnected layouts without mutation', () => {
  const cards = Array.from({length: 6}, (_, i) => Object.freeze(card(i)));
  const plan = (pairs: string) => planColumns(cards, pairs.split(' ').map(pair =>
    ({from: cards[Number(pair[0])], to: cards[Number(pair[1])]})), true, () => 0);
  const nested = plan('01 12 23 34 45 31 50')!;
  const lanes = [...nested.lanes.values()].sort((a,b) => a-b);
  expect(lanes).toHaveLength(2);
  expect(lanes[1] - lanes[0]).toBeGreaterThan(20);
  expect(plan('01 12 20 34 45 53')).toBeUndefined();
  expect(plan('01 02 13 23 24 35 45')).toBeUndefined();
  expect(plan('01 12 23 34 45 41 52')).toBeUndefined();
  expect(plan('01 12 23 34 45 31 51')).toBeUndefined();
});

it('prefers separated ports to almost coincident opposite arrows even when both drawings have zero crossings', () => {
  const score = (offset: number) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const points = (y: number, a: number, b: number) => btoa(JSON.stringify([{x:a, y}, {x:b, y}]));
    svg.innerHTML = `<g><g class="edgePaths">
      <path class="flowchart-link" marker-end="url(#tip)" data-points="${points(0, 0, 80)}"/>
      <path class="flowchart-link" marker-end="url(#tip)" data-points="${points(offset, 80, 0)}"/>
    </g></g>`;
    return flowchartQuality(svg)!;
  };
  const close = score(4.5), separated = score(24);
  expect(close.crossings).toBe(0);
  expect(close.retry).toBe(true);
  expect(separated.retry).toBe(false);
  expect(clearer(separated, close)).toBe(true);
});
