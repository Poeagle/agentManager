import { alignHub } from './mermaid-hub';
import type { Point, Route } from './mermaid-joins';
import { intersects, segments } from './mermaid-labels';
import { contains, type measureLayout } from './mermaid-ranks';

const translate = (x: number, y: number) => 'translate(' + x + ',' + y + ')';

type Card = ReturnType<typeof measureLayout>['cards'][number];

// Only change a single flat group when every crossing can be accounted
// for. Resolve membership before changing any card positions.
export function alignGroup(parent: Element, layout: ReturnType<typeof measureLayout>, routes: Route[], direction: string) {
  if (layout.frames.length === 4) return foldStages(parent, layout, routes, direction);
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

// A -> B -> C -> D with a direct A -> D bypass forms a cycle in the
// undirected layout. Put its four stages at the corners of a rectangle.
// This leaves the outer faces free for local inputs, outputs and a caller.
function foldStages(parent: Element, layout: ReturnType<typeof measureLayout>, routes: Route[], direction: string) {
  const {cards, frames} = layout;
  if (frames.length !== 4 || !['LR', 'RL'].includes(direction) || cards.length > 16 ||
    cards.some(c => !c.group.querySelector(':scope > rect.basic, :scope > path.outer-path')
      || frames.filter(frame => contains(frame, c)).length > 1)) return false;
  const rects = [...parent.querySelectorAll<SVGRectElement>(':scope > g.clusters > g.cluster > rect')];
  if (rects.length !== frames.length || parent.querySelectorAll('g.cluster').length !== frames.length) return false;
  const group = (c: Card) => frames.findIndex(frame => contains(frame, c));
  const edges: Required<GroupEdge>[] = [];
  for (const route of routes) {
    const from = cards.find(c => contains(c.box, route.points[0]));
    const to = cards.find(c => contains(c.box, route.points.at(-1)!));
    if (!from || !to || from === to) return false;
    edges.push({from, to, route});
  }
  const external = edges.filter(e => group(e.from) !== group(e.to));
  const chain = external.filter(e => group(e.from) >= 0);
  const bypass = chain.find(e => chain.some(f => f !== e && f.from === e.from)
    && chain.some(f => f !== e && f.to === e.to));
  if (!bypass || chain.length !== 4) return false;
  const {from: a, to: d} = bypass;
  const first = chain.find(e => e !== bypass && e.from === a)!;
  const last = chain.find(e => e !== bypass && e.to === d)!;
  const b = first.to, c = last.from;
  const core = [a,b,c,d];
  if (new Set(core.map(group)).size !== 4 || core.some(node => group(node) < 0) ||
    !chain.some(e => e.from === b && e.to === c)) return false;
  const local = edges.filter(e => group(e.from) === group(e.to));
  const inputs = local.filter(e => e.to === a);
  const side = local.filter(e => e.from === b);
  const results = local.filter(e => e.from === d);
  const callers = external.filter(e => group(e.from) < 0);
  if (side.length > 1 || results.length > 1 || callers.length > 1 || callers.some(e => e.to !== d) ||
    inputs.some(e => e.route.label?.textContent) || local.length !== inputs.length + side.length + results.length ||
    new Set([...core, ...inputs.map(e => e.from), ...callers.map(e => e.from), ...side.map(e => e.to),
      ...results.map(e => e.to)]).size !== cards.length || edges.length !== cards.length) return false;

  const headers = rects.map(rect => rect.parentElement!.querySelector<SVGGElement>(':scope > .cluster-label'));
  if (headers.some(h => !h)) return false;
  const sign = direction === 'LR' ? 1 : -1;
  const pos = new Map<Card, Point>();
  const put = (node: Card, x: number, y: number) => pos.set(node, {x: sign * x, y});
  const width = (e: Required<GroupEdge>) => e.route.label?.getBBox().width ?? 0;
  const half = (node: Card) => node.box.width / 2;
  const header = Math.max(...headers.map(h => h!.getBBox().height)) + 22;
  const pad = 20;
  const margin = (node: Card) => Math.max(half(node), headers[group(node)]!.getBBox().width + 16);
  const left = Math.max(margin(a), margin(d));
  const right = Math.max(margin(b), margin(c));
  const col = left + right + 2 * pad + Math.max(width(first), width(last)) + 40;
  const pitch = Math.max(40, ...inputs.map(e => e.from.box.height)) + 22;
  const spread = (inputs.length - 1) * pitch / 2;
  const row = Math.max(spread + pitch / 2, a.box.height / 2, b.box.height / 2, ...side.map(e => e.to.box.height / 2))
    + 2 * pad + header + Math.max(c.box.height, d.box.height) / 2 + 58;
  put(a, 0, 0);
  put(b, col, 0);
  put(c, col, row);
  put(d, 0, row);
  const inputX = left + 60 + Math.max(0, ...inputs.map(e => half(e.from)));
  inputs.forEach((e, i) => put(e.from, -inputX, i * pitch - spread));
  for (const e of side) put(e.to, col + half(b) + width(e) + 42 + half(e.to), 0);
  for (const e of callers) put(e.from, -Math.max(inputX, left + pad + width(e) + 36 + half(e.from)), row);
  for (const e of results) put(e.to, 0, row + d.box.height / 2 + e.to.box.height / 2 + 56);

  // Size frames from their members. Leave the center of each upper edge
  // clear for vertical inputs, even with a long or translated heading.
  const boxes = frames.map((_, i) => {
    const members = cards.filter(node => group(node) === i);
    const x = Math.min(...members.map(n => pos.get(n)!.x - margin(n))) - pad;
    const y = Math.min(...members.map(n => pos.get(n)!.y - n.box.height / 2)) - header;
    const end = Math.max(...members.map(n => pos.get(n)!.x + margin(n))) + pad;
    const bottom = Math.max(...members.map(n => pos.get(n)!.y + n.box.height / 2)) + pad;
    return {x, y, width:end-x, height:bottom-y};
  });
  for (const pair of [[a,b], [c,d]]) {
    const rowBoxes = pair.map(node => boxes[group(node)]);
    const top = Math.min(...rowBoxes.map(box => box.y));
    for (const box of rowBoxes) {
      box.height += box.y - top;
      box.y = top;
    }
  }
  if (boxes.some((box, i) => boxes.slice(0,i).some(other => intersects(box, other)))) return false;
  for (const [i, rect] of rects.entries()) {
    const box = boxes[i], title = headers[i]!, bounds = title.getBBox();
    for (const [key, value] of Object.entries(box)) rect.setAttribute(key, String(value));
    title.setAttribute('transform', translate(box.x + 12 - bounds.x, box.y + 10 - bounds.y));
  }
  for (const [node, p] of pos) node.group.setAttribute('transform', translate(p.x, p.y));
  for (const {from, to, route} of edges) {
    const p = pos.get(from)!, q = pos.get(to)!;
    const vertical = p.x === q.x;
    const start = vertical ? {x:p.x, y:p.y + from.box.height / 2} : {x:p.x + Math.sign(q.x-p.x) * half(from), y:p.y};
    const end = vertical ? {x:q.x, y:q.y - to.box.height / 2} : {x:q.x - Math.sign(q.x-p.x) * half(to), y:q.y};
    const x = (start.x + end.x) / 2;
    route.points = start.y === end.y || vertical ? [start,end] : [start,{x,y:start.y},{x,y:end.y},end];
    route.changed = true;
    route.separateInlet = to === d;
    let y = (start.y + end.y) / 2;
    if (vertical && group(from) !== group(to)) {
      const top = boxes[group(from)];
      y = (top.y + top.height + boxes[group(to)].y) / 2;
    }
    route.label?.setAttribute('transform', translate(x,y));
  }
  return true;
}
