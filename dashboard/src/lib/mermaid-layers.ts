import type { Point, Route } from './mermaid-joins';
import { contains, type measureLayout } from './mermaid-ranks';

// ELK can give a caption an entire rank, staggering otherwise parallel
// columns. Recover a grid only when every rank belongs to one container
// and its branches can be read in model order without new crossings.
export function alignLayers(parent: Element, layout: ReturnType<typeof measureLayout>, routes: Route[], direction: string) {
  const horizontal = direction === 'LR' || direction === 'RL';
  const sign = direction === 'RL' || direction === 'BT' ? -1 : 1;
  const axis = horizontal ? 'x' : 'y', cross = horizontal ? 'y' : 'x';
  const size = horizontal ? 'width' : 'height', span = horizontal ? 'height' : 'width';
  const point = (u: number, v: number): Point => horizontal ? { x: sign * u, y: v } : { x: v, y: sign * u };
  const translate = (p: Point) => 'translate(' + p.x + ',' + p.y + ')';
  // Two labelled publishers can reach the same targets from opposite sides.
  // Keep each caption on its own final leg, with one rail per publisher.
  if (!layout.frames.length && routes.length >= 4 && routes.length <= 16 &&
    routes.every(r => r.label?.textContent) && layout.cards.every(c => c.group.querySelector(':scope > rect.basic'))) {
    const cards = layout.cards;
    const edges = routes.map(route => ({
      route, label: route.label!.getBBox(),
      from: cards.find(c => contains(c.box, route.points[0])),
      to: cards.find(c => contains(c.box, route.points.at(-1)!)),
    }));
    const sources = cards.filter(c => edges.some(e => e.from === c));
    const targets = cards.filter(c => !sources.includes(c));
    if (sources.length !== 2 || targets.length * 2 !== routes.length || sources.some(from =>
      targets.some(to => !edges.some(e => e.from === from && e.to === to)))) return false;
    const rail = Math.max(...sources.map(s => s.box[span] / 2 + 16),
      Math.max(...targets.map(t => t.box[span])) / 2 + Math.max(...edges.map(e => e.label[span])) + 38);
    const step = Math.max(...targets.map(t => t.box[size] + 30), ...edges.map(e => e.label[size] * 2 + 36));
    const lead = Math.max(...sources.map(s => s.box[size])) / 2 + step / 2 + 16;
    targets.forEach((t,i) => t.group.setAttribute('transform', translate(point(lead + step*i, 0))));
    for (const [i, from] of sources.entries()) {
      const side = i ? 1 : -1;
      const v = side * rail;
      from.group.setAttribute('transform', translate(point(0, v)));
      for (const [j, to] of targets.entries()) {
        const {route} = edges.find(e => e.from === from && e.to === to)!;
        const u = lead + step*j, end = side * to.box[span] / 2;
        route.points = [point(from.box[size] / 2, v), point(u, v), point(u, end)];
        route.label!.setAttribute('transform', translate(point(u, (v + end) / 2)));
        route.changed = route.independent = true;
      }
    }
    return true;
  }
  const frames = [...parent.querySelectorAll<SVGRectElement>(':scope > g.clusters > g.cluster > rect')];
  if (!frames.length || frames.length !== layout.frames.length ||
    layout.cards.some(c => !c.group.querySelector(':scope > rect.basic') || c.group.transform.baseVal.numberOfItems !== 1)) return false;
  const cards = layout.cards.map(card => ({
    ...card, u: sign * card[axis], v: card[cross], half: card.box[size] / 2, radius: card.box[span] / 2,
    containers: layout.frames.flatMap((f, i) => contains(f, card) ? [i] : []).join(','), rank: 0,
  }));
  type Card = typeof cards[number];
  const edges: { from: Card; to: Card; route: Route }[] = [];
  for (const route of routes) {
    const from = cards.find(c => contains(c.box, route.points[0]));
    const to = cards.find(c => contains(c.box, route.points.at(-1)!));
    if (!from || !to || from === to || Math.abs(from.u - to.u) <= from.half + to.half ||
      edges.some(e => e.from === from && e.to === to)) return false;
    edges.push({from, to, route});
  }
  const levels: number[] = [];
  for (const c of [...cards].sort((a, b) => a.u - b.u)) {
    if (!levels.length || c.u - levels.at(-1)! > c.half) levels.push(c.u);
    c.rank = levels.length - 1;
  }
  const outgoing = (c: Card) => edges.filter(e => e.from === c);
  const incoming = (c: Card) => edges.filter(e => e.to === c);
  const staggered = cards.some(c => new Set(outgoing(c).map(e => e.to.rank)).size > 1);
  const detached = cards.some(c => !outgoing(c).length && !incoming(c).length);
  const skips = edges.some(e => Math.abs(e.from.rank - e.to.rank) > 1);
  if (!skips || (!staggered && !detached)) return false;

  // Only collapse artificial ranks in a forward DAG. A layer with
  // disconnected nodes still occupies space, even on a return path.
  if (staggered && !detached && edges.every(e => e.from.rank < e.to.rank)) {
    for (const c of [...cards].sort((a, b) => a.rank - b.rank)) {
      const rank = Math.max(0, ...incoming(c).map(e => e.from.rank + 1));
      if (rank !== c.rank && c.containers) return false;
      c.rank = rank;
      c.u = levels[rank];
    }
  }
  const rows = levels.map((_, i) => cards.filter(c => c.rank === i)).filter(row => row.length);
  if (rows.some(row => row.some(c => c.containers !== row[0].containers))) return false;
  const gap = 40;
  const width = (row: Card[]) => row.reduce((sum, c) => sum + c.radius * 2 + gap, -gap);
  const anchor = rows.reduce((a, b) => width(a) >= width(b) ? a : b);
  const middle = (Math.max(...anchor.map(c => c.v + c.radius)) + Math.min(...anchor.map(c => c.v - c.radius))) / 2;
  for (const row of rows) {
    let start = middle - width(row) / 2;
    for (const c of row) {
      c.v = start + c.radius;
      start += c.radius * 2 + gap;
    }
  }
  // Align single continuations with their parent and a fork with the
  // middle of its children. Never swap two different model entries.
  const pivot = rows.indexOf(anchor);
  for (const step of [-1, 1]) {
    for (let i = pivot + step; rows[i]; i += step) {
      const row = rows[i];
      for (const c of row) {
        const neighbors = edges.flatMap(({from, to}) => from === c ? [to] : to === c ? [from] : [])
          .filter(n => n.rank === c.rank - step);
        if (neighbors.length) c.v = neighbors.reduce((sum, n) => sum + n.v, 0) / neighbors.length;
      }
      for (let j = 1; j < row.length; j++) {
        const a = row[j - 1], b = row[j];
        if (b.v < a.v) return false;
        b.v = Math.max(b.v, a.v + a.radius + gap + b.radius);
      }
    }
  }
  // Keep ELK's lanes for crossings and overlapping independent runs.
  const adjacent = edges.filter(e => e.to.rank === e.from.rank + 1);
  for (const {from, to} of adjacent) {
    if (adjacent.some(e => e.from.rank === from.rank && e.from !== from && e.to !== to &&
      Math.min(e.from.v, e.to.v) <= Math.max(from.v, to.v) &&
      Math.max(e.from.v, e.to.v) >= Math.min(from.v, to.v))) return false;
  }
  const bounds = (row: Card[]) => [Math.min(...row.map(c => c.v - c.radius)), Math.max(...row.map(c => c.v + c.radius))];
  const updates: (() => void)[] = [];
  for (const [i, rect] of frames.entries()) {
    const frame = layout.frames[i];
    const inside = cards.filter(c => contains(frame, c));
    if (!inside.length || inside.some(c => !contains(frame, point(c.u, c[cross])))) return false;
    const [left, right] = bounds(inside);
    const title = rect.parentElement?.querySelector<SVGGElement>(':scope > g.cluster-label');
    const header = horizontal && title ? title.getBBox().height + 6 : 0;
    const extent = Math.max(right - left + 48, (title?.getBBox()[span] ?? 0) + 32) + header;
    const center = (left + right) / 2;
    const origin = center - (extent + header) / 2;
    const next = { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
    next[cross] = origin;
    next[span] = extent;
    if (cards.some(c => !inside.includes(c) && contains(next, point(c.u, c.v)))) return false;
    updates.push(() => {
      rect.setAttribute(cross, String(origin));
      rect.setAttribute(span, String(extent));
      if (title?.transform.baseVal.numberOfItems === 1) {
        const bounds = title.getBBox();
        title.setAttribute('transform', translate({
          x: next.x + (next.width - bounds.width) / 2 - bounds.x,
          y: next.y + 5 - bounds.y,
        }));
      }
    });
  }
  const bypass = new Set<number>();
  for (const {from, to, route} of edges) {
    const forward = from.rank < to.rank;
    const a = forward ? from : to, b = forward ? to : from;
    const start = a.u + a.half, end = b.u - b.half;
    if (end - start < 28) return false;
    let points: Point[], label: Point;
    if (b.rank === a.rank + 1) {
      if (!forward) return false;
      const peers = incoming(b).sort((e, f) => e.from.v - f.from.v);
      const distinct = peers.length > 1 && peers.some(e => e.route.label?.textContent !== route.label?.textContent);
      const port = b.v + (distinct ? (peers.findIndex(e => e.route === route) / (peers.length - 1) - 0.5) * b.radius * 0.8 : 0);
      const exit = outgoing(a).length === 1 && Math.abs(a.v - port) < a.radius - 10 ? port : a.v;
      const turn = (start + end) / 2;
      points = [point(start, exit), point(end, port)];
      if (exit !== port) points.splice(1, 0, point(turn, exit), point(turn, port));
      label = point(exit === port ? turn : (turn + end) / 2, port);
      // A condition belongs to its own inlet when the other inlet is
      // itself part of a fan-out. Merging both ends loses the condition.
      if (distinct) updates.push(() => { route.separateInlet = true; });
    } else {
      // Route long edges through free gaps outside the intervening fan.
      // Approach the outer card from its side, away from the shared arrow.
      const side = b.v < middle ? -1 : 1;
      if (bypass.has(side) || b.rank !== a.rank + 2 || rows[a.rank].length !== 1) return false;
      bypass.add(side);
      const between = rows[a.rank + 1];
      if (rows[b.rank].some(c => side * (c.v - b.v) > 0)) return false;
      const limit = Math.max(side * b.v + b.radius + 40,
        ...between.filter(c => incoming(c).length || outgoing(c).length).map(c => side * c.v + 24));
      const lanes = between.slice(1).map((c, j) => (between[j].v + between[j].radius + c.v - c.radius) / 2);
      const port = a.v + side * a.radius / 3;
      const lane = lanes.filter(v => side * v >= limit && side * (v - port) > (route.label?.getBBox()[span] ?? 0) + 16)
        .sort((x, y) => side * (x-y))[0];
      if (lane === undefined) return false;
      const turn = (start + between[0].u - between[0].half) / 2;
      points = [point(start, port), point(turn, port), point(turn, lane), point(b.u, lane), point(b.u, b.v + side * b.radius)];
      if (!forward) points.reverse();
      label = point(turn, (port + lane) / 2);
    }
    updates.push(() => {
      route.changed = true;
      route.points = points;
      route.label?.setAttribute('transform', translate(label));
    });
  }
  for (const update of updates) update();
  for (const c of cards) c.group.setAttribute('transform', translate(point(c.u, c.v)));
  return true;
}
