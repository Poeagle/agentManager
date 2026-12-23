import { hierarchy, tree } from 'd3-hierarchy';
import type { Point, Route } from './mermaid-joins';
import { contains, type measureLayout } from './mermaid-ranks';
import { intersects, segments } from './mermaid-labels';

type Card = ReturnType<typeof measureLayout>['cards'][number] & {
  frame: number; depth: number; span: number; u: number; v: number;
};
type Edge = { from: Card; to: Card; route: Route };
type Position = (u: number, v: number) => Point;

// Pairs that share an endpoint form a path. Walking it places every pair
// in adjacent slots. A cycle, branch or repeated pair needs a different plan.
function pairOrder(cards: Card[], pairs: Card[][]) {
  if (pairs.length !== cards.length - 1 || pairs.some(p => p.length !== 2)) return;
  const neighbors = (c: Card) => pairs.filter(p => p.includes(c)).map(([a, b]) => a === c ? b : a);
  const first = cards.find(c => neighbors(c).length === 1);
  if (!first) return;
  const order = [first];
  while (order.length < cards.length) {
    const next = neighbors(order.at(-1)!).filter(c => !order.includes(c));
    if (next.length !== 1) return;
    order.push(next[0]);
  }
  return order;
}

const maximum = (cards: Card[], key: 'depth' | 'span') => Math.max(...cards.map(c => c[key]));
const port = (c: Card, side: number) => c.v + Math.sign(side) * Math.min(c.span / 4, 32);
const exit = (c: Card) => c.u + c.depth / 2;
const entry = (c: Card) => c.u - c.depth / 2;

// For a pair of adjacent inputs, offset the receiving ports in the same
// order. Independent edges must not appear to touch at the intermediate row.
function connect(point: Position, edge: Edge, turn: number, a = edge.from.v, b = edge.to.v) {
  const start = point(exit(edge.from), a), end = point(entry(edge.to), b);
  return a === b ? [start, end] : [start, point(turn, a), point(turn, b), end];
}

function lineage(rows: Card[][], edges: Edge[], point: Position, feedback?: Edge) {
  if (rows.length !== 4 || edges.some(e => e.route.label?.textContent || e.route.twoWay)) return;
  const [sources, fields, allOutputs, sinks] = rows;
  const outputs = allOutputs.filter(c => c !== feedback?.from);
  if (fields.length < 3 || sinks.length !== 1 || sources.length !== fields.length) return;
  const parents = (c: Card) => edges.filter(e => e.to === c).map(e => e.from);
  const children = (c: Card) => edges.filter(e => e.from === c).map(e => e.to);
  const pairs = outputs.map(parents);
  const order = pairOrder(fields, pairs.filter(p => p.length === 2));
  if (!order || pairs.some(p => !p.length || p.length > 2 || p.some(c => !fields.includes(c))) ||
    outputs.some(o => children(o)[0] !== sinks[0]) || edges.some(e =>
      rows.findIndex(r => r.includes(e.to)) !== rows.findIndex(r => r.includes(e.from)) + 1)) return;

  // The one source reaching both outer fields goes one rank further
  // upstream. Its arms wrap around the other sources, never through them.
  const step = Math.max(...rows.map(r => maximum(r, 'span'))) + 38;
  const lane = (i: number) => (i - (order.length - 1) / 2) * step;
  const wrap = sources.find(s => children(s).includes(order[0]) && children(s).includes(order.at(-1)!));
  if (!wrap || sources.some(s => children(s).length !== 2)) return;
  const inner = sources.filter(s => s !== wrap);
  const slots = inner.map(s => children(s).map(c => order.indexOf(c)).sort((a, b) => a - b));
  if (slots.some(([a, b]) => b !== a + 1) || new Set(slots.map(p => p[0])).size !== inner.length) return;
  const depth = Math.max(...rows.map(r => maximum(r, 'depth')));
  const pitch = depth + 68;
  wrap.u = -depth - 32;
  inner.forEach((s, i) => { s.v = lane(slots[i][0] + 0.5); });
  order.forEach((c, i) => { c.u = pitch; c.v = lane(i); });
  outputs.forEach((o, i) => {
    o.u = 2 * pitch;
    o.v = pairs[i].reduce((v, c) => v + c.v, 0) / pairs[i].length;
  });
  // Allow one extra output from an end field beside the pair reductions.
  for (const o of outputs) {
    if (parents(o).length !== 1) continue;
    const field = parents(o)[0];
    if (field !== order[0] && field !== order.at(-1)) return;
    o.v += Math.sign(field.v) * step / 2;
  }
  sinks[0].u = 3 * pitch;
  const positions = outputs.map(o => o.v);
  sinks[0].v = (Math.min(...positions) + Math.max(...positions)) / 2;
  for (const edge of edges) {
    const { from, to } = edge;
    if (from === wrap) {
      const outside = to.v + Math.sign(to.v) * step / 2;
      edge.route.points = [point(from.u, Math.sign(to.v) * from.span / 2), point(from.u, outside),
        point(to.u, outside), point(to.u, to.v + Math.sign(to.v) * to.span / 2)];
    } else if (to === sinks[0]) {
      edge.route.points = connect(point, edge, 2.5 * pitch);
    } else {
      const side = to.v - from.v;
      edge.route.points = connect(point, edge, from.u + pitch / 2, port(from, side), port(to, -side));
    }
  }
  if (!feedback) return true;
  // The last pair closes the chain. Its return to an interior field must
  // pass the output collector. Put the sink off-centre so the two lines
  // cross once, away from every arrowhead, card and branch junction.
  const {from: loop, to: field, route} = feedback;
  const inputs = parents(loop);
  if (inputs.length !== 2 || !inputs.includes(order[0]) || !inputs.includes(order.at(-1)!) ||
    !order.includes(field) || inputs.includes(field) || outputs.some(o => parents(o).length !== 2)) return;
  loop.u = 4 * pitch;
  loop.v = field.v;
  const sink = sinks[0];
  sink.v = loop.v - step / 2;
  for (const e of edges) {
    if (e.to === loop) {
      const side = Math.sign(e.from.v - loop.v);
      e.route.points = [point(exit(e.from), e.from.v), point(loop.u, e.from.v),
        point(loop.u, loop.v + side * loop.span / 2)];
    } else if (e.to === sink) {
      if (e.from === loop) {
        const x = port(loop,-1);
        e.route.points = [point(entry(loop), x), point(3.5 * pitch,x),
          point(3.5 * pitch,sink.v),point(exit(sink),sink.v)];
      } else e.route.points = connect(point,e,2.5 * pitch);
    }
  }
  route.points = [point(entry(loop),loop.v),point(exit(field),loop.v)];
  return new Map([[route,point(3 * pitch,loop.v)]]);
}

function replicas(rows: Card[][], edges: Edge[], point: Position, header: number) {
  if (rows.length < 5 || rows[0].length !== 1 || rows.at(-1)!.length !== 1 ||
    rows[0][0].frame >= 0 || rows.at(-1)![0].frame >= 0 || edges.some(e => e.route.label?.textContent)) return;
  const stages = rows.slice(1, -1);
  const count = stages[0].length;
  if (count < 2 || stages.some(row => row.length !== count || row.some(c => c.frame < 0)
    || new Set(row.map(c => c.frame)).size !== count)) return;
  const rank = (c: Card) => rows.findIndex(row => row.includes(c));
  const sync = edges.filter(e => e.route.twoWay);
  if (!sync.length || sync.some(({ from, to }) => rank(from) !== rank(to))) return;
  // Consecutive replicas can be declared in a different order from their
  // synchronization chain. Each synchronization needs two adjacent lanes.
  const firstRow = stages[0];
  const peer = (c: Card) => firstRow.find(node => node.frame === c.frame);
  if (stages.some(row => row.some(c => !peer(c)))) return;
  const pairs = sync.map(({ from, to }) => [peer(from)!, peer(to)!]);
  const lanes = pairOrder(firstRow, pairs) ?? firstRow;
  const lane = (c: Card) => lanes.findIndex(node => node.frame === c.frame);
  if (sync.some(({ from, to }) => Math.abs(lane(from) - lane(to)) !== 1)) return;
  const forward = edges.filter(e => !e.route.twoWay);
  if (forward.some(({ from, to }) => rank(to) !== rank(from) + 1)) return;
  const step = Math.max(...stages.map(r => maximum(r, 'span'))) + header + 84;
  let u = 0;
  for (const [i, row] of rows.entries()) {
    if (i) {
      const prev = rows[i - 1];
      const links = forward.filter(e => row.includes(e.to));
      const full = links.length === row.length * prev.length;
      if (!full && (links.length !== count || links.some(e => e.from.frame !== e.to.frame))) return;
      const gap = i === 1 || i === rows.length - 1 ? header + 88 : full ? 86 : 42;
      u += (maximum(row, 'depth') + maximum(prev, 'depth')) / 2 + gap;
    }
    for (const card of row) {
      card.u = u;
      card.v = row.length === 1 ? 0 : (lane(card) - (count - 1) / 2) * step;
    }
  }
  for (const edge of edges) {
    const { from, to, route } = edge;
    if (route.twoWay) {
      const side = Math.sign(to.v - from.v);
      route.points = [point(from.u, from.v + side * from.span / 2), point(to.u, to.v - side * to.span / 2)];
    } else if (rank(from) === 0 || rank(to) === rows.length - 1) {
      const turn = rank(from) === 0 ? exit(from) + 30 : entry(to) - 30;
      route.points = connect(point, edge, turn);
    } else if (forward.filter(e => e.from === from).length > 1) {
      const first = from.u + maximum(rows[rank(from)], 'depth') / 2 + 24;
      const last = to.u - maximum(rows[rank(to)], 'depth') / 2 - 24;
      const middle = count % 2 ? 18 : 0;
      route.points = [point(exit(from), from.v), point(first, from.v), point(first, middle),
        point(last, middle), point(last, to.v), point(entry(to), to.v)];
      route.bundled = true;
    } else route.points = connect(point, edge, (from.u + to.u) / 2);
  }
  return true;
}

function broadcast(rows: Card[][], edges: Edge[], point: Position, header: number, horizontal: boolean) {
  const targets = rows.at(-1)!, sources = rows.at(-2)!;
  if (rows.length < 3 || targets.length < 3 || rows.slice(0, -2).some(r => r.length !== 1)
    || edges.some(e => e.route.twoWay || rows.findIndex(r => r.includes(e.to)) !== rows.findIndex(r => r.includes(e.from)) + 1)) return;
  const outputs = (c: Card) => edges.filter(e => e.from === c);
  const hub = sources.find(c => outputs(c).length === targets.length);
  if (!hub || edges.some(e => e.to === hub || (!sources.includes(e.from) && e.route.label?.textContent))) return;
  const peers = sources.filter(c => c !== hub);
  const order = pairOrder(targets, peers.map(c => outputs(c).map(e => e.to)));
  if (!order || rows.some(r => r.some(c => c.frame !== r[0].frame)) ||
    sources[0].frame === targets[0].frame || rows.slice(0, -2).some(r =>
      r[0].frame === targets[0].frame || r[0].frame === sources[0].frame)) return;
  const captions = edges.map(e => e.route.label?.getBBox());
  const length = Math.max(0, ...captions.map(box => (horizontal ? box?.width : box?.height) ?? 0));
  const span = Math.max(0, ...captions.map(box => (horizontal ? box?.height : box?.width) ?? 0));
  const step = Math.max(maximum(targets, 'span') + 40, maximum(sources, 'span') + 36, span + 32);
  const gap = header + 88;
  let u = 0;
  for (const [i, row] of rows.entries()) {
    if (i) {
      const prev = rows[i - 1];
      const space = row === targets ? gap + length + 30 : row[0].frame === prev[0].frame ? 40 : gap;
      u += (maximum(row, 'depth') + maximum(prev, 'depth')) / 2 + space;
    }
    for (const card of row) card.u = u;
  }
  order.forEach((c, i) => { c.v = (i - (order.length - 1) / 2) * step; });
  for (const c of peers) c.v = outputs(c).reduce((v, e) => v + e.to.v / 2, 0);
  // Feed all destinations from the far side. The near side is reserved
  // for the distinct paired writes, with a separate port for each copy.
  hub.v = order.at(-1)!.v + Math.max(span + 24, step / 2, maximum(targets, 'span') / 2 + header + 32);
  const boundary = u + maximum(targets, 'depth') / 2;
  const rail = boundary + length + header + 54;
  const plans = new Map<Route, Point>();
  for (const edge of edges) {
    const { from, to, route } = edge;
    if (from === hub) {
      route.points = [point(exit(from), from.v), point(rail, from.v), point(rail, to.v), point(exit(to), to.v)];
      plans.set(route, point(rail - length / 2 - 18, to.v));
    } else if (sources.includes(from)) {
      const side = to.v - from.v;
      const v = port(to, -side);
      const turn = from.u + maximum(sources, 'depth') / 2 + header + 32;
      route.points = connect(point, edge, turn, port(from, side), v);
      plans.set(route, point(turn + length / 2 + 16, v));
    } else {
      route.points = connect(point, edge, exit(from) + header + 18);
    }
  }
  return plans;
}

const translate = (p: Point) => 'translate(' + p.x + ',' + p.y + ')';

// A column contains a chain of cards and any forks along it. Branches can
// end independently or meet again. Only edges to an active ancestor are
// returns, so a dependency between siblings cannot be mistaken for a loop.
function alignColumns(cards: Card[], edges: Edge[], point: Position, horizontal: boolean) {
  if (edges.some(e => e.route.twoWay || e.route.label?.textContent) ||
    cards.some(c => !c.group.querySelector(':scope > rect.basic.label-container'))) return false;
  const roots = cards.filter(c => !edges.some(e => e.to === c));
  // A simple cycle has no natural root. Start at the first card in model
  // order. The traversal below still rejects disconnected cycles.
  if (!roots.length && edges.length === cards.length && new Set(edges.map(e => e.from)).size === cards.length) {
    roots.push(cards[0]);
  }
  if (roots.length !== 1) return false;
  const visited = new Set<Card>(), active = new Set<Card>();
  const returns = new Set<Edge>();
  function visit(c: Card) {
    visited.add(c);
    active.add(c);
    for (const e of edges) {
      if (e.from !== c) continue;
      if (active.has(e.to)) returns.add(e);
      else if (!visited.has(e.to)) visit(e.to);
    }
    active.delete(c);
  }
  visit(roots[0]);
  if (visited.size !== cards.length) return false;

  const forward = edges.filter(e => !returns.has(e));
  const children = (c: Card) => forward.filter(e => e.from === c).map(e => e.to);
  const joins = new Set(cards.filter(c => forward.filter(e => e.to === c).length > 1));
  // Split at joins so each D3 tree has exactly one parent per node.
  // The continuation of a fork starts on its axis after the longest arm.
  const anchors = new Map<Card, Card>();
  const rows: Card[][] = [];
  const span = new Map<Card, number>();
  const lanes = new Map<Edge, number>();
  const clearance = new Map<Card, number>();
  const placed = new Set<Card>();
  type Column = { chain: Card[]; next?: Card; end: number };
  function column(start: Card, rank: number): Column | undefined {
    const chain: Card[] = [];
    let c: Card | undefined = start;
    while (c) {
      if (placed.has(c)) return;
      placed.add(c);
      chain.push(c);
      (rows[rank++] ??= []).push(c);
      const next = children(c);
      if (next.length <= 1) {
        c = next[0];
        if (!c || joins.has(c)) break;
        continue;
      }
      const branches: Column[] = [];
      for (const child of next) {
        if (joins.has(child)) return;
        const branch = column(child, rank);
        if (!branch || (branches.length && branch.next !== branches[0].next)) return;
        branches.push(branch);
      }
      const width = Math.max(...branches.map(b => maximum(b.chain, 'span')));
      for (const branch of branches) for (const card of branch.chain) span.set(card, width);
      rank = Math.max(...branches.map(b => b.end));
      const join = branches[0].next;
      if (join) anchors.set(join, c);
      c = join;
    }
    // Keep a local loop beside its own column. Cross-branch dependencies
    // or two loops sharing a port need the general router.
    const loops = [...returns].filter(e => chain.includes(e.from));
    const distance = (e: Edge) => chain.indexOf(e.from) - chain.indexOf(e.to);
    loops.sort((a, b) => distance(a) - distance(b));
    for (const e of loops) {
      if (!chain.includes(e.to)) return;
      const path = chain.slice(chain.indexOf(e.to), chain.indexOf(e.from));
      if (!path.length || path.some(n => children(n).length > 1) ||
        loops.some(other => other !== e && (other.to === e.to || other.from === e.from))) return;
      path.push(e.from);
      const lane = 44 + 28 * loops.indexOf(e);
      lanes.set(e, lane);
      for (const node of path) clearance.set(node, 2 * lane);
    }
    return { chain, next: c, end: rank };
  }
  const root = column(roots[0], 0);
  if (!root || root.next || placed.size !== cards.length ||
    (!returns.size && rows.every(row => row.length === 1))) return false;
  const width = maximum(root.chain, 'span');
  for (const c of root.chain) span.set(c, width);
  if (!horizontal) for (const c of cards) c.box.width = c.span = span.get(c)!;

  // D3's tidy tree centers parents over the outermost children and
  // separates neighboring subtree contours. Use actual card sizes and
  // reserve the return corridor at every rank it passes.
  const layout = tree<Card>().nodeSize([1, 1]).separation((a, b) =>
    (a.data.span + b.data.span) / 2 + Math.max(24, clearance.get(a.data) ?? 0, clearance.get(b.data) ?? 0));
  for (const row of rows) for (const start of row) {
    const anchor = anchors.get(start);
    if (start !== roots[0] && !anchor) continue;
    const subtree = hierarchy(start, c => children(c).filter(child => !joins.has(child)));
    for (const node of layout(subtree)) node.data.v = (anchor?.v ?? 0) + node.x;
  }

  let u = 0;
  for (const [i, row] of rows.entries()) {
    const depth = maximum(row, 'depth');
    if (i) u += row.some(c => joins.has(c)) || rows[i-1].some(c => children(c).length > 1) ? 48 : 36;
    for (const c of row) c.u = u + depth / 2;
    u += depth;
  }
  for (const edge of edges) {
    const { from, to } = edge;
    const lane = lanes.get(edge);
    const turn = joins.has(to) ? entry(to) - 24 : exit(from) + 24;
    edge.route.points = lane === undefined ? connect(point, edge, turn)
      : [point(from.u, from.v + from.span / 2), point(from.u, from.v + from.span / 2 + lane),
         point(to.u, from.v + from.span / 2 + lane), point(to.u, to.v + to.span / 2)];
  }
  return true;
}

// Reject extra dependencies, nested frames and unsupported shapes before
// touching the live paths. A declined layout leaves ELK's routes intact.
export function alignParallel(parent: Element, layout: ReturnType<typeof measureLayout>, routes: Route[], direction: string) {
  const { frames } = layout;
  if (routes.length < 3 || routes.length > 80 || layout.cards.length > 36 ||
    routes.some(r => !r.plain && !r.twoWay) || layout.cards.some(c => c.group.transform.baseVal.numberOfItems !== 1 ||
      !c.group.querySelector(':scope > rect.basic, :scope > path.outer-path') ||
      frames.filter(frame => contains(frame, c)).length > 1)) return false;
  const horizontal = direction === 'LR' || direction === 'RL';
  const sign = direction === 'RL' || direction === 'BT' ? -1 : 1;
  const point = (u: number, v: number) => horizontal ? { x: sign * u, y: v } : { x: v, y: sign * u };
  const cards = layout.cards.map(c => ({
    ...c, box: { ...c.box }, u: 0, v: 0, frame: frames.findIndex(f => contains(f, c)),
    depth: horizontal ? c.box.width : c.box.height, span: horizontal ? c.box.height : c.box.width,
  }));
  const edges: Edge[] = [];
  for (const route of routes) {
    const from = cards.find(c => contains(c.box, route.points[0]));
    const to = cards.find(c => contains(c.box, route.points.at(-1)!));
    if (!from || !to || from === to || edges.some(e => e.from === from && e.to === to)) return false;
    edges.push({ from, to, route: { ...route } });
  }
  // A single annotated return can close an otherwise acyclic fan.
  // Remove it only for ranking. The pair-chain validation below must
  // account for both endpoints and every remaining dependency.
  const annotated = edges.filter(e => e.route.label?.textContent);
  const feedback = !frames.length && annotated.length === 1 && !annotated[0].route.twoWay ? annotated[0] : undefined;
  const forward = feedback ? edges.filter(e => e !== feedback) : edges;
  const centered = !frames.length && !annotated.length && alignColumns(cards, edges, point, horizontal);
  const pending = new Set(centered ? [] : cards);
  const rows: Card[][] = [];
  while (pending.size) {
    const row = [...pending].filter(c => !forward.some(e => e.from === c && !e.route.twoWay && pending.has(e.to)));
    if (!row.length) return false;
    row.forEach(c => pending.delete(c));
    rows.unshift(row);
  }
  const rects = [...parent.querySelectorAll<SVGRectElement>(':scope > g.clusters > g.cluster > rect')];
  const titles = rects.map(rect => rect.parentElement!.querySelector<SVGGElement>(':scope > .cluster-label'));
  if (rects.length !== frames.length || titles.some(t => !t) || parent.querySelectorAll('g.cluster').length !== frames.length) return false;
  const header = Math.max(0, ...titles.map(t => t!.getBBox().height)) + 22;
  if (feedback && (rows.length !== 4 || !rows[2].includes(feedback.from) || !rows[1].includes(feedback.to))) return false;
  const plan = !frames.length ? centered || lineage(rows, forward, point, feedback)
    : edges.some(e => e.route.twoWay) ? replicas(rows, edges, point, header)
      : broadcast(rows, edges, point, header, horizontal);
  if (!plan) return false;
  const boxes = cards.map(c => {
    const p = point(c.u, c.v);
    return { x: p.x - c.box.width / 2, y: p.y - c.box.height / 2, width: c.box.width, height: c.box.height };
  });
  const groups = frames.map((_, i) => {
    const members = boxes.filter((_, j) => cards[j].frame === i);
    const x = Math.min(...members.map(m => m.x)) - 22;
    const y = Math.min(...members.map(m => m.y)) - header;
    const width = Math.max(...members.map(m => m.x + m.width)) + 22 - x;
    return { x, y, width, height: Math.max(...members.map(m => m.y + m.height)) + 22 - y };
  });
  if (edges.some(({ from, to, route }) => segments(route.points).some(line =>
    boxes.some((b, i) => cards[i] !== from && cards[i] !== to && intersects(b, line))))) return false;
  if (boxes.some((b, i) => boxes.slice(0, i).some(other => intersects(b, other))) ||
    groups.some((g, i) => !Number.isFinite(g.x) || g.width < titles[i]!.getBBox().width + 24 ||
      groups.slice(0, i).some(other => intersects(g, other)) ||
      boxes.some((b, j) => cards[j].frame !== i && intersects(b, g)))) return false;

  cards.forEach(c => {
    c.group.setAttribute('transform', translate(point(c.u, c.v)));
    if (centered && !horizontal) {
      const rect = c.group.querySelector<SVGRectElement>(':scope > rect.basic.label-container')!;
      rect.setAttribute('width', String(c.span));
      rect.setAttribute('x', String(-c.span / 2));
    }
  });
  rects.forEach((rect, i) => {
    const g = groups[i], title = titles[i]!, bounds = title.getBBox();
    for (const [key, value] of Object.entries(g)) rect.setAttribute(key, String(value));
    title.setAttribute('transform', translate({ x: g.x + 12 - bounds.x, y: g.y + 10 - bounds.y }));
  });
  edges.forEach(({ route }, i) => {
    routes[i].points = route.points;
    routes[i].bundled = route.bundled;
    routes[i].changed = true;
    // Let joinRank combine the fork and collector on a centered chain.
    routes[i].independent = !centered;
    const p = plan instanceof Map && plan.get(route);
    if (p) route.label?.setAttribute('transform', translate(p));
  });
  return true;
}
