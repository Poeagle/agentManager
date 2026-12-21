import { alignHub } from './mermaid-hub';
import type { Point, Route } from './mermaid-joins';
import { intersects, segments } from './mermaid-labels';
import { contains, type measureLayout } from './mermaid-ranks';

const translate = (x: number, y: number) => 'translate(' + x + ',' + y + ')';

type Card = ReturnType<typeof measureLayout>['cards'][number];

// Only change a single flat group when every crossing can be accounted
// for. Resolve membership before changing any card positions.
export function alignGroup(parent: Element, layout: ReturnType<typeof measureLayout>, routes: Route[], direction: string) {
  if (layout.frames.length !== 1) return alignHub(parent, layout, routes, direction);
  if (!['TD', 'TB'].includes(direction)) return false;
  const frame = layout.frames[0];
  const rect = parent.querySelector<SVGRectElement>(':scope > g.clusters > g.cluster > rect');
  const title = rect?.parentElement?.querySelector<SVGGElement>(':scope > g.cluster-label');
  if (!rect || !title || parent.querySelectorAll('g.cluster').length !== 1) return false;
  if (layout.cards.some(c => c.group.transform.baseVal.numberOfItems !== 1)) return false;
  const members = layout.cards.filter(c => contains(frame, c));
  const edges = routes.map(route => ({
    route, from: members.find(c => contains(c.box, route.points[0])),
    to: members.find(c => contains(c.box, route.points.at(-1)!)),
  }));
  const internal = edges.filter(e => e.from && e.to);
  if (internal.length === members.length - 1 && internal.length >= 2 &&
    internal.every(e => e.from === internal[0].from)) {
    return alignFork(layout.cards, members, rect, title, routes, internal[0].from!);
  }
  return alignSharedSink(layout.cards, members, rect, title, routes, edges);
}

type GroupEdge = { route: Route; from?: Card; to?: Card };

// A dependency between clients of one sink can split a row. Place
// short chains side by side, keeping the existing lanes above the group.
function alignSharedSink(cards: Card[], members: Card[], rect: SVGRectElement, title: SVGGElement, routes: Route[], edges: GroupEdge[]) {
  const frame = rect.getBBox();
  const internal = edges.filter((e): e is Required<GroupEdge> => !!e.from && !!e.to);
  const sink = members.find(c => internal.filter(e => e.to === c).length >= 2 && !edges.some(e => e.from === c));
  if (!sink || !sink.group.querySelector(':scope > rect.basic, :scope > path.outer-path')
    || internal.some(e => e.route.label?.textContent || e.from === e.to)) return false;
  const peers = members.filter(c => c !== sink);
  const lateral = internal.filter(e => e.to !== sink);
  const storage = internal.filter(e => e.to === sink);
  if (!lateral.length || peers.length > 8 || peers.some(c => !c.group.querySelector(':scope > rect.basic')
    || internal.filter(e => e.to === c).length > 1 || lateral.filter(e => e.from === c).length > 1
    || storage.filter(e => e.from === c).length > 1)) return false;

  const row: Card[] = [];
  const heads = peers.filter(c => !lateral.some(e => e.to === c));
  const startsChain = (c: Card) => Number(lateral.some(e => e.from === c));
  for (const head of heads.sort((a, b) => startsChain(a) - startsChain(b))) {
    for (let card: Card | undefined = head; card; card = lateral.find(e => e.from === card)?.to) row.push(card);
  }
  if (row.length !== peers.length) return false;
  const inputs = edges.filter(e => !e.from && e.to);
  const outputs = edges.filter((e): e is GroupEdge & {from: Card} => !!e.from && !e.to);
  const boundary = edges.filter(e => !e.from && !e.to && Math.abs(e.route.points.at(-1)!.y - frame.y) < 0.1
    && contains(frame, e.route.points.at(-1)!));
  const above = cards.filter(c => c.box.y + c.box.height < frame.y);
  const below = cards.filter(c => c.box.y > frame.y + frame.height);
  if (above.length + below.length + members.length !== cards.length || boundary.length > 1
    || inputs.some(e => e.to === sink) || outputs.length > 1 || !!below.length !== !!outputs.length) return false;
  // Other paths must lie wholly in an unchanged part of the diagram.
  const lower = edges.filter(e => e.route.points.every(p => p.y > frame.y + frame.height));
  for (const e of edges) {
    if (!e.from && !e.to && !boundary.includes(e) && !lower.includes(e) && e.route.points.some(p => p.y >= frame.y)) return false;
  }
  const top = Math.max(0, ...above.map(c => c.box.y + c.box.height));
  const header = title.getBBox();
  const gap = 40, padding = 24;
  const width = row.reduce((sum, c) => sum + c.box.width + gap, 2 * padding - gap);
  if (width < Math.max(sink.box.width, header.width) + 48 || width > frame.width * 1.5) return false;

  // Retain the last vertical run above the group. A link to the frame
  // itself can terminate right there instead of going around the title.
  const entries = [...boundary, ...inputs].map(({route, to}) => {
    const points = route.points;
    const i = points.findIndex((p, i) => i > 0 && p.y > top + 10 && points[i-1].y <= top + 10);
    return {route, to, prefix: points.slice(0, i), lane: points[i]?.x, start: points[i - 1]?.y};
  });
  if (entries.some(e => e.lane === undefined || e.prefix.at(-1)?.x !== e.lane
    || !above.some(c => contains(c.box, e.prefix[0])) || e.prefix.some(p => p.y >= frame.y))) return false;
  const lanes = entries.map(e => e.lane);
  // Allow a trailing column to sit beside the group instead of reserving
  // another full-width rank below the shared target.
  const output = outputs[0];
  const side = output?.from === row[0] ? -1 : output?.from === row.at(-1) ? 1 : 0;
  const span = Math.max(108, (output?.route.label?.getBBox().width ?? 0) + 64);
  const middle = lanes.length ? (Math.min(...lanes) + Math.max(...lanes)) / 2 : frame.x + frame.width / 2;
  const center = middle - side * (span + (below[0]?.box.width ?? 0) + gap) / 2;
  const left = center - width / 2;
  const positions = new Map<Card, Point>();
  const rowHeight = Math.max(...row.map(c => c.box.height));
  const y = frame.y + header.height + 28 + rowHeight / 2;
  let x = left + padding;
  for (const c of row) {
    positions.set(c, {x: x + c.box.width / 2, y});
    x += c.box.width + gap;
  }
  const rowBottom = y + rowHeight / 2;
  const base = rowBottom + 56;
  positions.set(sink, {x: center, y: base + sink.box.height / 2});
  const bottom = base + sink.box.height + padding;
  const plans = new Map<Route, Point[]>();
  let dx = 0, dy = 0;
  if (output) {
    const {from, route} = output;
    const end = route.points.at(-1)!;
    const dest = below.find(c => Math.abs(c.box.y - end.y) < 0.1 && contains(c.box, end));
    if (!side || !dest || !dest.group.querySelector(':scope > rect.basic') ||
      below.some(c => c.box.y < dest.box.y || Math.abs(c.x - dest.x) > 0.1)) return false;
    const start = positions.get(from)!.x + side * from.box.width / 2;
    const column = start + side * (span + dest.box.width / 2);
    dx = column - dest.x;
    dy = y - dest.y;
    if (below.some(c => c.box.width / 2 + width / 2 + 16 > Math.abs(column - center))) return false;
    plans.set(route, [{x: start, y}, {x: start + side * span, y}]);
    // A free-standing caller can use that column too. Only slide a leaf
    // further outwards, never move an endpoint of a different path.
    for (const e of entries) {
      if (!e.to || e.prefix.length !== 1 || side * (column - e.lane) <= 0) continue;
      const caller = above.find(c => contains(c.box, e.prefix[0]));
      if (!caller || !caller.group.querySelector(':scope > rect.basic') ||
        above.some(c => c !== caller && side * (c.x - caller.x) >= 0) ||
        routes.some(r => r !== e.route && r.points.some(p => contains(caller.box, p) || side * (p.x - caller.x) >= 0))) continue;
      e.lane = column;
      e.prefix[0] = {...e.prefix[0], x: column};
      positions.set(caller, {x: column, y: caller.y});
    }
  }
  const ordered = entries.sort((a, b) => a.lane - b.lane);
  let limit = -Infinity;
  for (const {route, to, prefix, lane} of ordered) {
    const siblings = ordered.filter(e => e.to === to);
    const index = siblings.findIndex(e => e.route === route);
    const target = to ? positions.get(to)!.x : lane;
    const offset = (index - (siblings.length - 1) / 2) * 40;
    const port = Math.abs(target + offset - lane) < 12 ? lane : target + offset;
    if (Math.min(port, lane) < limit + 12 || Math.abs(port - center) > width / 2 - 16
      || (to && Math.abs(port - positions.get(to)!.x) > to.box.width / 2 - 12)) return false;
    limit = Math.max(port, lane);
    const turn = (top + frame.y) / 2;
    if (Math.abs(port - lane) > 0.1) {
      if (turn - prefix.at(-1)!.y < 14 || frame.y - turn < 14) return false;
      prefix.push({x: lane, y: turn}, {x: port, y: turn});
    }
    plans.set(route, [...prefix, {x: port, y: to ? y - to.box.height / 2 : frame.y}]);
  }
  for (const {from, to, route} of lateral) {
    plans.set(route, [{x: positions.get(from)!.x + from.box.width / 2, y},
      {x: positions.get(to)!.x - to.box.width / 2, y}]);
  }
  for (const {from, route} of storage) {
    const port = positions.get(from)!.x;
    const start = {x: port, y: y + from.box.height / 2};
    const end = {x: center, y: base};
    plans.set(route, port === center ? [start, end] :
      [start, {x: port, y: base - 28}, {x: center, y: base - 28}, end]);
  }
  const other = edges.filter(e => !plans.has(e.route) && !lower.includes(e));
  if (other.some(e => segments(e.route.points).some(s => intersects(s, {x: left, y: frame.y, width, height: bottom - frame.y})))) return false;

  // Commit only after validating the complete group and both boundaries.
  rect.setAttribute('x', String(left));
  rect.setAttribute('width', String(width));
  rect.setAttribute('height', String(bottom - frame.y));
  title.setAttribute('transform', translate(center - header.width / 2 - header.x, frame.y + 10 - header.y));
  for (const [c, pos] of positions) c.group.setAttribute('transform', translate(pos.x, pos.y));
  for (const c of below) c.group.setAttribute('transform', translate(c.x + dx, c.y + dy));
  for (const {route} of lower) {
    route.points = route.points.map(p => ({x:p.x + dx, y:p.y + dy}));
    if (route.label) {
      const {e, f} = route.label.transform.baseVal.getItem(0).matrix;
      route.label.setAttribute('transform', translate(e + dx, f + dy));
    }
    route.changed = true;
  }
  for (const [route, points] of plans) {
    route.changed = true;
    route.points = points;
    route.separateInlet = inputs.some(e => e.route === route);
  }
  for (const {route, start, lane, to} of entries) {
    const turn = (top + frame.y) / 2;
    const anchor = Math.min(turn - 8, Math.max(start + 8, to ? top - 24 : start + 30));
    route.label?.setAttribute('transform', translate(lane, anchor));
  }
  for (const {route} of outputs) {
    route.label?.setAttribute('transform', translate((route.points[0].x + route.points[1].x) / 2 + side * 12, y));
  }
  return true;
}

// A parent can both launch a set of peers and send several distinct
// messages to an external node. Put these on opposite faces of the parent
// so a message cannot follow the launch fork or another message's arrow.
function alignFork(cards: Card[], members: Card[], rect: SVGRectElement, title: SVGGElement, routes: Route[], head: Card) {
  const edges: Required<GroupEdge>[] = [];
  for (const route of routes) {
    const from = cards.find(c => contains(c.box, route.points[0]));
    const to = cards.find(c => contains(c.box, route.points.at(-1)!));
    if (!from || !to || from === to) return false;
    edges.push({route, from, to});
  }
  const peers = members.filter(c => c !== head);
  const fork = edges.filter(e => e.from === head && members.includes(e.to));
  const calls = edges.filter(e => e.from === head && !members.includes(e.to));
  const target = calls[0]?.to;
  if (calls.length < 2 || calls.length > 4 || calls.some(e => e.to !== target || !e.route.label?.textContent)
    || members.some(c => !c.group.querySelector(':scope > rect.basic')) || new Set(fork.map(e => e.to)).size !== peers.length
    || fork.some(e => e.route.label?.textContent !== fork[0].route.label?.textContent)) return false;
  const outputs = edges.filter(e => peers.includes(e.from));
  const feed = edges.filter(e => !members.includes(e.from));
  if (outputs.some(e => members.includes(e.to) || e.to === target || e.route.label?.textContent)
    || peers.some(c => outputs.filter(e => e.from === c).length > 1)
    || feed.some(e => members.includes(e.to) || e.route.label?.textContent)) return false;

  // Only fold a simple incoming chain into the top row.
  const chain = [target];
  for (let i = 0; i < feed.length; i++) {
    const next = feed.find(e => e.to === chain[0])?.from;
    if (!next || chain.includes(next) || outputs.some(e => e.to === next)) return false;
    chain.unshift(next);
  }
  const results = [...new Set(outputs.map(e => e.to))];
  if (chain.length + members.length + results.length !== cards.length || chain.length > 5
    || [...chain, ...results].some(c => !c.group.querySelector(':scope > rect.basic, :scope > path.outer-path'))) return false;

  const step = Math.max(...cards.map(c => c.box.width)) + 44;
  const width = step * (peers.length - 1) + Math.max(...peers.map(c => c.box.width)) + 48;
  const center = width / 2;
  const pos = new Map<Card, Point>();
  const plans = new Map<Route, Point[]>();
  const header = title.getBBox();
  const height = Math.max(...chain.map(c => c.box.height));
  const pitch = 34;
  const labelWidth = Math.max(...calls.map(e => e.route.label!.getBBox().width));
  const offset = (calls.length - 1) * pitch / 2;
  if (offset + 10 > Math.min(head.box.width, target.box.width) / 2 || header.width + 32 > center - offset
    || calls.some(e => e.route.label!.getBBox().height > pitch - 12)) return false;
  const right = (chain.length - 1) * step / 2;
  if (right < labelWidth + 28) return false;
  chain.forEach((c, i) => pos.set(c, {x: center - right + i * step, y: height / 2}));
  for (const {from, to, route} of feed) {
    plans.set(route, [{x: pos.get(from)!.x + from.box.width / 2, y: height / 2},
      {x: pos.get(to)!.x - to.box.width / 2, y: height / 2}]);
  }
  const top = height + 76 + 2 * offset;
  const start = top + header.height + 24;
  pos.set(head, {x: center, y: start + head.box.height / 2});
  for (const [i, {route}] of calls.entries()) {
    const x = center - offset + i * pitch, y = height + 38 + i * pitch;
    plans.set(route, [{x, y: start}, {x, y}, {x: x + right, y}, {x: x + right, y: (height + target.box.height) / 2}]);
  }
  const branch = start + head.box.height;
  const depth = Math.max(64, (fork[0].route.label?.getBBox().height ?? 0) * 2 + 36);
  const row = branch + depth;
  for (const [i, c] of peers.entries()) {
    const x = center + (i - (peers.length - 1) / 2) * step;
    pos.set(c, {x, y: row + c.box.height / 2});
    const route = fork.find(e => e.to === c)!.route;
    plans.set(route, x === center ? [{x, y: branch}, {x, y: row}]
      : [{x: center, y: branch}, {x: center, y: row - depth / 2}, {x, y: row - depth / 2}, {x, y: row}]);
  }
  const bottom = row + Math.max(...peers.map(c => c.box.height)) + 24;
  // A private result can sit between the arms leading to a shared result.
  // Join the outer arms below it so no line passes through the private card.
  const singles = results.filter(c => outputs.filter(e => e.to === c).length === 1);
  if (results.length - singles.length > 1) return false;
  const rail = bottom + (singles.length ? Math.max(...singles.map(c => c.box.height)) + 68 : 28);
  for (const {from, to, route} of outputs) {
    const x = pos.get(from)!.x;
    const a = {x, y: row + from.box.height};
    const single = singles.includes(to);
    const b = single ? {x, y: bottom + 28} : {x: center, y: rail + 28};
    pos.set(to, {x: b.x, y: b.y + to.box.height / 2});
    plans.set(route, x === b.x ? [a, b] : [a, {x, y: rail}, {x: b.x, y: rail}, b]);
  }
  rect.setAttribute('x', '0');
  rect.setAttribute('y', String(top));
  rect.setAttribute('width', String(width));
  rect.setAttribute('height', String(bottom - top));
  title.setAttribute('transform', translate(20 - header.x, top + 12 - header.y));
  for (const [c, p] of pos) c.group.setAttribute('transform', translate(p.x, p.y));
  for (const [route, points] of plans) {
    route.points = points;
    route.changed = true;
  }
  for (const [i, {route}] of calls.entries()) {
    // Keep both endpoints and put the first caption above the outer line.
    route.independent = true;
    const p = route.points[1];
    route.label!.setAttribute('transform', translate(p.x + right / 2, p.y - (i === 0 ? 5 : 0)));
  }
  return true;
}
