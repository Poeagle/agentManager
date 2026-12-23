import type { Point, Route } from './mermaid-joins';
import { intersects, measure, segments } from './mermaid-labels';

type Box = Point & { width: number; height: number };
export type Layout = { nodes: Box[]; frames: Box[] };

// All routers measure downstream distance along the same signed axis.
// The transverse axis stays in screen order, including for RL and BT.
export function flowAxes(direction: string) {
  const horizontal = direction === 'LR' || direction === 'RL';
  const sign = direction === 'RL' || direction === 'BT' ? -1 : 1;
  const point = (u: number, v: number) => horizontal ? { x: sign * u, y: v } : { x: v, y: sign * u };
  return { horizontal, sign, point, axis: horizontal ? 'x' : 'y', cross: horizontal ? 'y' : 'x',
    size: horizontal ? 'width' : 'height', span: horizontal ? 'height' : 'width' } as const;
}

// Only hand off a complete graph to a layout. Partial endpoint matches
// could otherwise move a card while leaving one of its paths behind.
export function resolveEdges<T extends {box: Box}>(cards: T[], routes: Route[], tolerance = 0.1) {
  const edges: {from: T; to: T; route: Route}[] = [];
  for (const route of routes) {
    const from = cards.find(c => contains(c.box, route.points[0], tolerance));
    const to = cards.find(c => contains(c.box, route.points.at(-1)!, tolerance));
    if (!from || !to || from === to) return;
    edges.push({from, to, route});
  }
  return edges;
}

export function measureLayout(parent: Element) {
  const cards = [...parent.querySelectorAll<SVGGElement>(':scope > g.nodes > g.node[transform]')].map(measure);
  const frames = [...parent.querySelectorAll<SVGRectElement>(':scope > g.clusters > g.cluster:not([transform]) > rect')]
    .map(rect => rect.getBBox());
  return { cards, nodes: cards.map(card => card.box), frames };
}

export function contains(box: Box, p: Point, tolerance = 0.1) {
  return p.x >= box.x - tolerance && p.x <= box.x + box.width + tolerance
    && p.y >= box.y - tolerance && p.y <= box.y + box.height + tolerance;
}

// ELK may rotate a rank of interchangeable siblings inside a subgraph.
// Reuse the exact slots (including their paths and captions) in SVG model
// order only for equal cards with identical predecessors and successors.
export function orderPeers({cards, frames}: ReturnType<typeof measureLayout>, routes: Route[], horizontal: boolean) {
  const axis = horizontal ? 'x' : 'y', cross = horizontal ? 'y' : 'x';
  const peers = new Map<string, { index: number; edges: Route[] }[]>();
  const ends = routes.map(route => [route.points[0], route.points.at(-1)!].map(p =>
    cards.findIndex(card => contains(card.box, p))));
  for (const [index, card] of cards.entries()) {
    if (!card.group.querySelector(':scope > rect.basic')) continue;
    const incident = routes.flatMap((route, i) => {
      const end = ends[i].indexOf(index);
      return end < 0 ? [] : [{route, end, other: ends[i][1 - end]}];
    });
    if (!incident.length || incident.length > 2 || incident.some(({route, other}) =>
      !route.plain || other < 0 || other === index) || (incident.length === 2 && incident[0].end === incident[1].end)) continue;
    incident.sort((a, b) => a.end - b.end);
    const key = JSON.stringify([card[axis], card.box.width, card.box.height, frames.map(f => contains(f, card)),
      incident.map(({end, other, route}) => [end, other, route.label?.textContent])]);
    const group = peers.get(key) ?? [];
    group.push({index, edges: incident.map(i => i.route)});
    peers.set(key, group);
  }
  for (const group of peers.values()) {
    if (group.length < 2) continue;
    const slots = [...group].sort((a, b) => cards[a.index][cross] - cards[b.index][cross]).map(({index, edges}) => ({
      index, transform: cards[index].group.getAttribute('transform')!,
      paths: edges.map(edge => ({points: edge.points, label: edge.label?.getAttribute('transform')})),
    }));
    group.forEach(({index, edges}, i) => {
      const slot = slots[i];
      if (index === slot.index) return;
      cards[index].group.setAttribute('transform', slot.transform);
      edges.forEach((edge, j) => {
        edge.points = slot.paths[j].points;
        edge.changed = true;
        const label = slot.paths[j].label;
        if (label) edge.label?.setAttribute('transform', label);
      });
    });
  }
}

// Work from the shared node outwards. Find the space between group frames,
// then try a single crossbar there, even if ELK took several detours.
export function joinRank(layout: Layout, routes: Route[], branches: Route[], endpoint: 'source' | 'target',
  horizontal: boolean, direction: number, face: number, center: number, halfSpan: number) {
  const along = horizontal ? 'x' : 'y', across = horizontal ? 'y' : 'x';
  const depth = (p: Point) => direction * (face - p[along]);
  const point = (d: number, v: number) => horizontal
    ? { x: face - direction * d, y: v } : { x: v, y: face - direction * d };

  // Unequal cards in one rank can share a centerline but not a face.
  // Fit the bar before the nearest card and check each arm to its own face.
  const rank = Math.min(...branches.map(r => depth(r.points[0])));
  const span = horizontal ? 'width' : 'height';
  const caption = branches[0].label?.textContent;
  const shared = branches.every(r => r.label?.textContent === caption);
  // When labelled inlets already turn on one line, reuse that line as
  // a shared bar. Keep every upstream turn and its label in place.
  const inlets = !shared && endpoint === 'target';
  const turn = depth(branches[0].points.at(-2)!);
  if (inlets && (!layout.frames.length || !branches.every(({points, label}) => label?.textContent
    && points.length >= 4 && Math.abs(depth(points.at(-2)!) - turn) < 0.1
    && Math.abs(depth(points.at(-3)!) - turn) < 0.1 && depth(points.at(-4)!) > turn + 12))) return false;
  // Distinct captions stay on their own arms, so a staggered decision
  // can use the same bar when every corridor to its endpoint is clear.
  if (shared && branches.some(r => depth(r.points[0]) - rank >= 0.1)) {
    const centers = branches.map(r => {
      const card = layout.nodes.find(box => contains(box, r.points[0]));
      return card ? card[along] + card[span] / 2 : NaN;
    });
    if (!centers.every(v => Math.abs(v - centers[0]) < 0.1)) return false;
  }
  if (rank < 39.9 || !branches.every(({points, target}) => !target
    && Math.abs(points[0][across] - points[1][across]) < 0.1
    && points.every((p, i) => !i || depth(p) <= depth(points[i - 1]) + 0.1))) return false;
  const offset = (r: Route) => r.points[inlets ? r.points.length - 3 : 0][across];
  branches.sort((a, b) => offset(a) - offset(b));
  if (branches.some((r, i) => i && offset(r) - offset(branches[i - 1]) < 8)) return false;
  const first = branches[0], last = branches.at(-1)!;
  const obstacles = [...layout.nodes];
  let near = 0, far = rank;
  for (const frame of layout.frames) {
    const atFace = contains(frame, point(0, center));
    const arms = branches.filter(r => contains(frame, r.points[0])).length;
    if (inlets && !atFace) {
      obstacles.push(frame);
      continue;
    }
    if (inlets) {
      const edge = depth(frame);
      far = Math.min(far, Math.max(edge, edge - direction * frame[span]));
      continue;
    }
    if (arms && arms !== branches.length) return false;
    if (!atFace && !arms) obstacles.push(frame);
    if (atFace === !!arms) continue;
    const start = depth(frame), end = start - direction * (horizontal ? frame.width : frame.height);
    if (atFace) near = Math.max(near, start, end);
    else far = Math.min(far, start, end);
  }
  const space = Math.max(...branches.map(r => r.label?.getBBox()[span] ?? 0)) + 12;
  const middleDepth = (near + far) / 2;
  let bend = Math.min(middleDepth, far - space);
  if (shared) bend = Math.max(middleDepth, near + (caption ? space : 0));
  if (inlets) bend = turn;
  if (!shared && bend < near + 6) return false;
  if (bend < 14 || far - bend < 12 || rank - bend < 16) return false;

  for (const route of routes) {
    if (branches.includes(route)) {
      if (inlets) obstacles.push(measure(route.label!).box);
      continue;
    }
    obstacles.push(...segments(route.points));
    if (route.label?.isConnected) obstacles.push(measure(route.label).box);
  }
  const clear = (a: Point, b: Point) => {
    const [line] = segments([a, b]);
    return !obstacles.some(box => intersects(line, box));
  };
  const middle = branches.length % 2 ? offset(branches[Math.floor(branches.length / 2)]) : center;
  const candidates = [middle, center, ...branches.map(r => r.points.at(-1)![across])];
  const port = candidates.find(v => Math.abs(v - center) <= halfSpan - 8
    && branches.every(r => Math.abs(offset(r) - v) < 0.1 || Math.abs(offset(r) - v) >= 10)
    && clear(point(6, v), point(bend, v))
    && clear(point(bend, Math.min(v, offset(first))), point(bend, Math.max(v, offset(last)))));
  if (port === undefined) return false;
  if (!inlets && branches.some(r => !clear(point(bend, offset(r)), point(depth(r.points[0]) - 6, offset(r))))) return false;

  // Only the outer arms draw the bar. Prefer a straight path through the
  // junction so a small port offset never creates a kink in the shaft.
  const through = branches.find(r => Math.abs(offset(r) - port) < 0.1);
  const owner = through ?? (offset(first) < port ? first : last);
  for (const route of branches) {
    const points = inlets ? route.points.slice(0, -3) : [route.points[0]];
    if (route !== through) {
      points.push(point(bend, offset(route)));
      if ((route === first && offset(route) < port) || (route === last && offset(route) > port)) points.push(point(bend, port));
    }
    if (route === owner) points.push(point(0, port));
    if (!inlets && !shared && route.label) {
      const p = point((bend + far) / 2, offset(route));
      route.label.setAttribute('transform', 'translate(' + p.x + ',' + p.y + ')');
    } else if (shared && caption && route.label) {
      route.path.setAttribute('aria-label', caption);
      if (route !== owner) route.label.remove();
      else {
        const p = point((near + bend) / 2, port);
        route.label.setAttribute('transform', 'translate(' + p.x + ',' + p.y + ')');
      }
    }
    route[endpoint] = owner;
    route.points = points;
  }
  return true;
}

// Independent paths may use different ports on two overlapping card faces.
// Slide the ports into alignment only inside an unobstructed corridor.
export function straighten(layout: ReturnType<typeof measureLayout>, routes: Route[], horizontal: boolean, labelledOnly = false) {
  const axis = horizontal ? 'x' : 'y', cross = horizontal ? 'y' : 'x';
  const span = horizontal ? 'height' : 'width';
  const cards = layout.cards.filter(c => c.group.querySelector(':scope > rect.basic'));
  for (const route of routes) {
    const { points, label } = route;
    if (labelledOnly && !label?.textContent) continue;
    if (route.source || route.target || (!route.plain && !route.twoWay) || points.length < 4) continue;
    const a = points[0], b = points.at(-1)!;
    const sign = Math.sign(b[axis] - a[axis]);
    if (Math.abs(b[axis] - a[axis]) < 32 || a[cross] !== points[1][cross] || b[cross] !== points.at(-2)![cross]
      || sign * (points[1][axis] - a[axis]) <= 0 || sign * (b[axis] - points.at(-2)![axis]) <= 0) continue;
    const from = cards.find(card => contains(card.box, a))?.box;
    const to = cards.find(card => contains(card.box, b))?.box;
    if (!from || !to || from === to || layout.frames.some(f => contains(f, a) !== contains(f, b))) continue;
    const lo = Math.max(from[cross], to[cross]) + 12;
    const hi = Math.min(from[cross] + from[span], to[cross] + to[span]) - 12;
    if (lo > hi) continue;
    const obstacles = layout.nodes.filter(box => box !== from && box !== to);
    obstacles.push(...layout.frames.filter(f => !contains(f, a)));
    for (const other of routes) {
      if (other === route) continue;
      obstacles.push(...segments(other.points));
      if (other.label?.isConnected) obstacles.push(measure(other.label).box);
    }
    const port = [a[cross], b[cross], (lo + hi) / 2, ...points.slice(1, -1).map(p => p[cross]), lo, hi].find(v => {
      if (v < lo || v > hi) return false;
      const [line] = segments([{...a, [cross]: v}, {...b, [cross]: v}]);
      line[cross] -= 8;
      line[span] += 16;
      return !obstacles.some(box => intersects(line, box));
    });
    if (port === undefined) continue;
    const start = {...a, [cross]: port}, end = {...b, [cross]: port};
    route.points = [start, end];
    route.changed = true;
    label?.setAttribute('transform', 'translate(' + (start.x + end.x) / 2 + ',' + (start.y + end.y) / 2 + ')');
  }
}
