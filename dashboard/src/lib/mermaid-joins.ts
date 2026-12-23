import { routeLongReturns, shortenRoutes } from './mermaid-shortcuts';
import { alignGroup } from './mermaid-group';
import { intersects, measure, segments } from './mermaid-labels';
import { alignParallel } from './mermaid-parallel';
import { alignLayers } from './mermaid-layers';
import { contains, flowAxes, joinRank, measureLayout, orderPeers, straighten, type Layout } from './mermaid-ranks';
import { fitDecisions } from './mermaid-decisions';
import { shortenBypasses } from './mermaid-bypasses';
import { routeFeedback } from './mermaid-feedback';

export type Point = { x: number; y: number };
type Endpoint = 'source' | 'target';
type Side = [horizontal: boolean, direction: number, face: number, center: number, halfSpan: number];
export type Route = {
  path: SVGPathElement;
  points: Point[];
  label?: SVGGElement;
  plain?: boolean;
  twoWay?: boolean;
  changed?: boolean;
  separateInlet?: boolean;
  independent?: boolean;
  outside?: boolean;
  bundled?: boolean;
  source?: Route;
  target?: Route;
};
const near = (a: number, b: number) => Math.abs(a - b) < 0.1;
const length = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function plainStyle(path: SVGPathElement, bidirectional = false) {
  // Neo uses a length-dependent dash pattern even on solid lines. Preserve
  // custom styles, animations, bidirectional edges and special markers.
  return (bidirectional ? path.getAttribute('marker-start')?.endsWith('_flowchart-v2-pointStart-margin)') : !path.hasAttribute('marker-start'))
    && path.getAttribute('marker-end')?.endsWith('_flowchart-v2-pointEnd-margin)')
    && [...path.classList].every(name => ['flowchart-link', 'edge-thickness-normal', 'edge-pattern-solid'].includes(name))
    && /^stroke-dasharray: 0 [04] [\d.]+ 4; stroke-dashoffset: 0;+$/.test(path.getAttribute('style') ?? '');
}

function plainArrow({ path, points }: Route, bidirectional = false) {
  return plainStyle(path, bidirectional) && points.every((p, i) => !i || near(points[i - 1].x, p.x) || near(points[i - 1].y, p.y));
}

// Joining both ends of a many-to-many edge makes an unrelated crossing
// look like a junction. Identify these edges before either pass moves ports.
function preservePorts({ nodes }: Layout, routes: Route[]) {
  type Card = Layout['nodes'][number];
  const outgoing = new Map<Card, Map<Card, Route[]>>();
  for (const route of routes) {
    const from = nodes.find(node => contains(node, route.points[0]));
    const to = nodes.find(node => contains(node, route.points.at(-1)!));
    if (!from || !to || from === to) continue;
    const targets = outgoing.get(from) ?? new Map<Card, Route[]>();
    const edges = targets.get(to) ?? [];
    edges.push(route);
    targets.set(to, edges);
    outgoing.set(from, targets);
  }
  // Independent operations between the same endpoints must not collapse
  // into a single arrow when another branch happens to share their port.
  for (const targets of outgoing.values()) {
    for (const edges of targets.values()) {
      if (new Set(edges.map(e => e.label?.textContent)).size > 1) {
        for (const edge of edges) edge.independent = true;
      }
    }
  }
  const fans = [...outgoing.values()].filter(targets => targets.size > 1);
  for (const [i, fan] of fans.entries()) {
    for (const other of fans.slice(0, i)) {
      const shared = [...fan.keys()].filter(to => other.has(to));
      if (shared.length < 2) continue;
      for (const to of shared) {
        for (const route of [...fan.get(to)!, ...other.get(to)!]) route.independent = true;
      }
    }
  }
  // Only identical, complete fan-outs can share a trunk without adding
  // a new connection. Leave repeated operations and annotated edges alone.
  const bundles: Route[][] = [];
  const seen = new Set<(typeof fans)[number]>();
  for (const fan of fans) {
    if (seen.has(fan)) continue;
    const group = fans.filter(f => f.size === fan.size && [...f.keys()].every(to => fan.has(to)));
    group.forEach(f => seen.add(f));
    if (group.length < 2) continue;
    const pairs = group.flatMap(f => [...f.values()]);
    if (pairs.every(([r, ...rest]) => !rest.length && r.plain && !r.label?.textContent && !r.changed)) {
      bundles.push(pairs.flat());
    }
  }
  return bundles;
}

// Draw a collector and a distributor in the free space between adjacent
// ranks. Each SVG path still runs all the way from its own source to its
// own target, so selection and export retain the original connections.
function bundleFan(parent: Element, layout: ReturnType<typeof measureLayout>, routes: Route[], bundle: Route[], horizontal: boolean) {
  const along = horizontal ? 'x' : 'y', across = horizontal ? 'y' : 'x';
  const size = horizontal ? 'width' : 'height';
  const card = (p: Point) => layout.cards.find(c => contains(c.box, p));
  const start = bundle[0].points[0][along], end = bundle[0].points.at(-1)![along];
  const gap = end - start;
  if (Math.abs(gap) < 40) return;
  const plans = [];
  for (const route of bundle) {
    const a = route.points[0], b = route.points.at(-1)!;
    const from = card(a), to = card(b);
    if (!from || !to || route.source || route.target ||
      ![from, to].every(c => c.group.querySelector(':scope > rect.basic, :scope > path.outer-path')) ||
      Math.abs(from[along] + Math.sign(gap) * from.box[size] / 2 - start) > 1 ||
      Math.abs(to[along] - Math.sign(gap) * to.box[size] / 2 - end) > 1 ||
      !near(a[along], start) || !near(b[along], end)) return;
    plans.push({route, u: from[across], v: to[across]});
  }
  const ports = plans.flatMap(p => [p.u, p.v]);
  const low = Math.min(...ports), high = Math.max(...ports);
  // Stagger a center port so the two T-junctions do not read as a crossing.
  const center = (low + high) / 2;
  const mid = [center, center + 16, center - 16].find(v =>
    v > low && v < high && ports.every(port => Math.abs(port - v) >= 12));
  if (mid === undefined) return;
  const inset = Math.min(start, end) + 6, depth = Math.abs(gap) - 12;
  const space = horizontal ? {x:inset, y:low, width:depth, height:high-low}
    : {x:low, y:inset, width:high-low, height:depth};
  if (layout.nodes.some(box => intersects(space, box))) return;
  const headings = [...parent.querySelectorAll<SVGGElement>('.cluster-label[transform]')].map(t => measure(t).box);
  for (const other of routes) {
    if (bundle.includes(other)) continue;
    if (other.label?.isConnected && intersects(space, measure(other.label).box)) return;
    if (segments(other.points).some(line => intersects(space, line))) return;
  }
  const point = (a: number, b: number) => horizontal ? {x:a,y:b} : {x:b,y:a};
  // Reserve only the actual tracks. A group title between the incoming
  // ports need not disqualify the entire corridor.
  for (const [a,b] of [[0.3,0.7],[0.18,0.44],[0.56,0.82]]) {
    const left = start + gap * a, right = start + gap * b;
    const paths = plans.map(({u,v}) =>
      [point(start,u), point(left,u), point(left,mid), point(right,mid), point(right,v), point(end,v)]);
    if (paths.some(p => segments(p).some(line => headings.some(h => intersects(line,h))))) continue;
    plans.forEach(({route},i) => {
      route.points = paths[i];
      route.changed = route.bundled = true;
    });
    return;
  }
}

// In a clear two-by-two corridor, cross once in the middle instead of
// bending near the opposite arrowheads. Keep short, perpendicular ends.
function spreadCrossings(layout: ReturnType<typeof measureLayout>, routes: Route[], horizontal: boolean) {
  const along = horizontal ? 'x' : 'y', across = horizontal ? 'y' : 'x';
  const span = horizontal ? 'height' : 'width';
  const mesh = routes.filter(r => r.independent);
  if (mesh.length !== 4 || mesh.some(r => r.label?.textContent)) return;
  const bends = mesh.filter(r => r.points.length > 2);
  if (bends.length !== 2) return;
  const startFace = mesh[0].points[0][along], endFace = mesh[0].points.at(-1)![along];
  const gap = endFace - startFace;
  if (Math.abs(gap) < 32 || mesh.some(({ points }) => !near(points[0][along], startFace)
    || !near(points.at(-1)![along], endFace))) return;
  const ports = mesh.flatMap(r => [r.points[0][across], r.points.at(-1)![across]]);
  const inset = Math.min(startFace, endFace) + 4, offset = Math.min(...ports) - 8;
  const depth = Math.abs(gap) - 8, extent = Math.max(...ports) - offset + 8;
  const corridor = horizontal ? { x: inset, y: offset, width: depth, height: extent }
    : { x: offset, y: inset, width: extent, height: depth };
  if (layout.nodes.some(node => intersects(corridor, node))) return;
  for (const route of routes) {
    if (route.independent) continue;
    if (route.label?.textContent && intersects(corridor, measure(route.label).box)) return;
    if (segments(route.points).some(segment => intersects(corridor, segment))) return;
  }
  const cards = layout.cards.filter(card => card.group.querySelector(':scope > rect.basic'));
  const plans = [];
  for (const route of bends) {
    const [start, first] = route.points;
    const last = route.points.at(-2)!, end = route.points.at(-1)!;
    if (!near(start[across], first[across]) || !near(last[across], end[across])) return;
    const from = cards.find(card => contains(card.box, start))?.box;
    const to = cards.find(card => contains(card.box, end))?.box;
    if (!from || !to || Math.min(from[span], to[span]) < 36) return;
    const direction = Math.sign(end[across] - start[across]);
    const exit = from[across] + from[span] / 2 + direction * Math.min(from[span] / 4, 36);
    const entry = to[across] + to[span] / 2 - direction * Math.min(to[span] / 4, 36);
    if (direction * (entry - exit) < 16) return;
    const stub = Math.sign(gap) * Math.min(15, Math.abs(gap) * 0.3);
    const a = { ...start, [across]: exit }, b = { ...end, [across]: entry };
    plans.push({ route, points: [a, { ...a, [along]: startFace + stub }, { ...b, [along]: endFace - stub }, b] });
  }
  for (const {route, points} of plans) {
    route.points = points;
    route.changed = true;
  }
}

function joinSide(layout: Layout, routes: Route[], endpoint: Endpoint, [horizontal, direction, face, center, halfSpan]: Side) {
  const along = horizontal ? 'x' : 'y';
  const across = horizontal ? 'y' : 'x';
  const depth = (point: Point) => direction * (face - point[along]);
  const branches = routes.filter(route => {
    const { points } = route;
    const end = points.at(-1), prev = points.at(-2);
    return !route[endpoint] && end && prev && near(depth(end), 0) && Math.abs(end[across] - center) < halfSpan
      && near(end[across], prev[across]) && depth(prev) > 0;
  });
  if (branches.length < 2 || branches.some(r => r.independent) || (endpoint === 'target' && branches.some(r => r.separateInlet))) return;
  // A return arriving between two outgoing ports must not pass through
  // the new fork. Keep the two original approaches on either side of it.
  if (endpoint === 'source') {
    const ports = branches.map(r => r.points.at(-1)![across]);
    const lo = Math.min(...ports), hi = Math.max(...ports);
    if (routes.some(({points: [p, next]}) => near(depth(p), 0) && depth(next) > 0
      && p[across] > lo && p[across] < hi)) return;
  }
  const plain = branches.filter(r => r.plain);
  if (plain.length >= 2 && joinRank(layout, routes, plain, endpoint, horizontal, direction, face, center, halfSpan)) return;
  if (plain.length !== branches.length) return;

  const straight = branches.filter(route => route.points.length === 2);
  const nearest = Math.min(...branches.map(({ points }) => depth(points.at(-2)!)));
  const through = straight.length === 1 ? straight[0] : undefined;
  // Keep long first segments separate so their labels still belong to a
  // single branch. Split close to the source before the first label.
  const fork = endpoint === 'source' && nearest >= 40;
  let bend = straight.length > 1 ? nearest / 2 : nearest;
  // Stay inside the free space before the first bend. A more distant
  // crossbar can occupy a lane reserved for a return path.
  if (fork) bend = 20;
  if (bend < 14) return;
  const reach = (route: Route) => {
    if (route === through) return depth(route.points[0]);
    return fork || route.points.length === 2 ? bend : depth(route.points.at(-2)!);
  };
  branches.sort((a, b) => reach(b) - reach(a));
  const trunk = through ?? branches[0];
  const start = reach(branches[0]);
  if (reach(trunk) < start) return;

  // Avoid overlaying an independent line or the outgoing port of a return loop.
  const occupied: number[] = [];
  for (const route of routes) {
    const limit = route.points.length - Number(branches.includes(route));
    for (let i = 1; i < limit; i++) {
      const a = route.points[i - 1], b = route.points[i];
      if (near(a[across], b[across]) && Math.max(depth(a), depth(b)) > 0 && Math.min(depth(a), depth(b)) <= start + 4)
        occupied.push(a[across]);
    }
  }
  // Extending a branch to a shared port can run through an intervening
  // card even when both original ELK paths are clear.
  const candidates = through ? [through.points[0][across]] : [center, center + halfSpan / 2, center - halfSpan / 2];
  const port = candidates.find(v => occupied.every(offset => Math.abs(offset - v) >= 10)
    && !layout.nodes.some(node => {
      const offset = node[across], distance = depth(node);
      const inner = Math.min(distance, distance - direction * (horizontal ? node.width : node.height));
      const outer = Math.max(distance, distance - direction * (horizontal ? node.width : node.height));
      return v > offset && v < offset + (horizontal ? node.height : node.width) && outer > 0.1 && inner < start - 0.1;
    }));
  if (port === undefined) return;

  const point = (u: number, v: number): Point => horizontal ? { x: u, y: v } : { x: v, y: u };
  const junction = face - direction * bend;
  const plans: { route: Route; points: Point[] }[] = [];
  for (const route of branches) {
    const points = route.points.slice(0, -1);
    const turn = points.at(-1)!;
    if (route !== through && (fork || points.length === 1)) {
      if (!near(turn[across], port)) {
        points.push(point(junction, turn[across]), point(junction, port));
      } else if (route !== trunk) {
        points.push(point(junction, port));
      }
    } else if (points.length > 1) {
      const prev = points.at(-2)!;
      // Do not reverse the last leg or double back over another branch.
      if (!near(prev[along], turn[along]) || (port - prev[across]) * (turn[across] - prev[across]) <= 0) return;
      points[points.length - 1] = point(turn[along], port);
    }
    if (route === trunk) points.push(point(face, port));
    plans.push({ route, points });
  }
  for (const { route, points } of plans) {
    route[endpoint] = trunk;
    route.points = points;
  }
}

type Segment = { from: Point; to: Point; route: Route; jumps?: number[] };

// Choose a single carrier at each proper crossing. Prefer the horizontal
// path, but use the vertical one near a corner. Never bridge a T or a
// shared trunk. Coordinate comparisons stay local to this path layer.
function reserveBridges(segments: Segment[]) {
  const horizontal = segments.filter(s => near(s.from.y,s.to.y));
  const vertical = segments.filter(s => near(s.from.x,s.to.x));
  for (const h of horizontal) {
    for (const v of vertical) {
      const a = h.route, b = v.route;
      if (a === b || (a.source && a.source === b.source) || (a.target && a.target === b.target)) continue;
      const x = v.from.x, y = h.from.y;
      const roomX = Math.min(x - Math.min(h.from.x,h.to.x), Math.max(h.from.x,h.to.x) - x);
      if (roomX <= 4) continue;
      const roomY = Math.min(y - Math.min(v.from.y,v.to.y), Math.max(v.from.y,v.to.y) - y);
      if (roomY <= 4) continue;
      const carrier = roomX >= 13 || roomX >= roomY ? h : v;
      (carrier.jumps ??= []).push(carrier === h ? x : y);
      a.changed = b.changed = true;
    }
  }
}


function towards(a: Point, b: Point, distance: number) {
  const t = distance / (length(a, b) || 1);
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

const coord = (p: Point) => p.x + ',' + p.y;

// Rebuild jumps over unrelated lines from the final routes. Keeping Neo's
// original arcs would leave jumps over removed lines and false junctions.
function bridges(start: Point, end: Point, route: Route, segments: Segment[], redrawAll: boolean, reserved?: number[]) {
  const horizontal = near(start.y, end.y);
  if (!horizontal && !near(start.x, end.x)) return '';
  const along = horizontal ? 'x' : 'y';
  const across = horizontal ? 'y' : 'x';
  const direction = Math.sign(end[along] - start[along]);
  const span = length(start, end);
  const jumps: number[] = [];
  if (reserved) {
    for (const x of reserved) jumps.push(direction * (x-start[along]));
  } else for (const { from, to, route: other } of segments) {
    // When both paths change, put the arc only on the horizontal one.
    if ((route.source && other.source === route.source) || (route.target && other.target === route.target)) continue;
    if ((!horizontal && (redrawAll || other.source || other.target)) || !near(from[along], to[along])) continue;
    if (Math.min(from[across], to[across]) + 4 >= end[across]
      || Math.max(from[across], to[across]) - 4 <= end[across]) continue;
    const distance = direction * (from[along] - start[along]);
    if (distance > 5 && distance < span - 5) jumps.push(distance);
  }
  let d = '';
  let previous = -Infinity;
  for (const distance of jumps.sort((a, b) => a - b)) {
    const radius = Math.min(5, distance - 1, span - distance - 1, distance - previous - 1);
    if (radius < 2) continue;
    d += 'L' + coord(towards(start, end, distance - radius))
      + 'A' + radius + ',' + radius + ' 0 0 ' + Number(direction > 0) + ' ' + coord(towards(start, end, distance + radius));
    previous = distance + radius;
  }
  return d;
}

function draw(route: Route, segments: Segment[], redrawAll: boolean, planned: boolean) {
  const { points, path, source, target } = route;
  const tip = !target || target === route;
  const runs = planned ? segments.filter(s => s.route === route) : undefined;
  let last = route.twoWay ? towards(points[0], points[1], 4) : points[0];
  let d = 'M' + coord(last);
  for (let i = 1; i < points.length; i++) {
    const p = points[i], next = points[i + 1];
    // Keep the junction square so the other branches meet the trunk exactly.
    const corner = next && (!route.bundled || i === 1 || i === points.length - 2) && !(source === route && i === 1) && !(target === route && !route.outside && i === points.length - 2);
    const terminal = tip && i === points.length - 2;
    const radius = corner ? Math.min(7, length(points[i - 1], p) / 2,
      terminal ? Math.max(0, length(p, next) - 12) : length(p, next) / 2) : 0;
    const end = towards(p, points[i - 1], !next && tip ? 4 : radius);
    d += bridges(last, end, route, segments, redrawAll, runs ? runs[i-1].jumps ?? [] : undefined) + 'L' + coord(end);
    last = radius ? towards(p, next, radius) : end;
    if (radius) d += 'Q' + coord(p) + ' ' + coord(last);
  }
  path.setAttribute('d', d);
  path.setAttribute('data-points', btoa(JSON.stringify(points)));
  if (source && source !== route) path.dataset.sharedBase = source.path.dataset.id;
  if (route.twoWay) path.style.strokeDasharray = '0 4 ' + (path.getTotalLength() - 8) + ' 4';
  else if (tip) path.style.strokeDasharray = '0 0 ' + (path.getTotalLength() - 4) + ' 4';
  else {
    path.dataset.sharedTip = target.path.dataset.id;
    path.removeAttribute('marker-end');
    path.style.removeProperty('stroke-dasharray');
  }
}

// ELK fixes its base gap at 40. Target a 32-unit gap for adjacent
// nodes without scaling text, boxes or arrowheads. Only reroute when
// both ends of every path can be anchored to a known face in this layer.
function compactFlowchart(root: SVGSVGElement, routes: Route[], box: number[]) {
  if (root.querySelector('g.cluster, .flowchartTitleText') || !routes.every(r => r.points.length >= 2 && plainArrow(r))
    || root.querySelectorAll('path.flowchart-link').length !== routes.length) return false;
  const groups = [...root.querySelectorAll<SVGGElement>('g.nodes > g.node, g.edgeLabels > g.edgeLabel')];
  if (groups.some(g => g.transform.baseVal.numberOfItems !== 1 || g.transform.baseVal.getItem(0).type !== SVGTransform.SVG_TRANSFORM_TRANSLATE)) return false;
  const boxes = groups.map(group => {
    const { e: x, f: y } = group.transform.baseVal.getItem(0).matrix;
    const bounds = group.getBBox();
    return { group, x, y, width: bounds.width, height: bounds.height };
  });
  const nodes = boxes.filter(b => b.group.classList.contains('node'));
  if (!nodes.length) return false;
  const ratio = (size: 'width' | 'height') => {
    const span = Math.max(...nodes.map(b => b[size]));
    return (span + 32) / (span + 40);
  };
  const scale = { x: ratio('width'), y: ratio('height') };
  const move = (p: Point) => ({ x: p.x * scale.x, y: p.y * scale.y });
  const plans: Point[][] = [];
  for (const route of routes) {
    const { points, source, target } = route;
    // Shared junctions move with the bends. Only endpoints on a card
    // need their original distance from its center restored.
    const next = points.map(move);
    for (const i of [0, points.length - 1]) {
      const owner = i === 0 ? source : target;
      if (owner && owner !== route) continue;
      const p = points[i], neighbor = points[i === 0 ? 1 : i - 1];
      const horizontal = near(p.y, neighbor.y);
      const axis = horizontal ? 'x' : 'y';
      const sign = Math.sign(p[axis] - neighbor[axis]);
      const node = nodes.find(n => horizontal
        ? near(n.x - sign * n.width / 2, p.x) && Math.abs(p.y - n.y) < n.height / 2
        : near(n.y - sign * n.height / 2, p.y) && Math.abs(p.x - n.x) < n.width / 2);
      if (!node) return false;
      next[i][axis] = p[axis] + node[axis] * (scale[axis] - 1);
    }
    plans.push(next);
  }
  for (const b of boxes) b.group.setAttribute('transform', 'translate(' + coord(move(b)) + ')');
  routes.forEach((route, i) => { route.points = plans[i]; });
  box[2] *= scale.x;
  box[3] *= scale.y;
  root.setAttribute('viewBox', box.join(' '));
  return true;
}

// Pick exactly one placement strategy for a complete layer. Only the
// default ELK geometry needs generic shortcuts after port sharing.
function placeLayer(root: SVGSVGElement, parent: Element, layout: ReturnType<typeof measureLayout>,
  routes: Route[], direction: string, simple: boolean) {
  if (!root.querySelector('g.cluster') && root.querySelector('g.node polygon')
    && routes.every(r => r.plain || plainStyle(r.path))) {
    const attach = fitDecisions(root, routes, direction);
    if (attach) return {kind: 'decision', attach} as const;
  }
  if (simple && routeFeedback(root, layout, routes, direction)) return {kind: 'feedback'} as const;
  if (alignParallel(parent, layout, routes, direction)) return {kind: 'parallel'} as const;
  if (simple && alignGroup(parent, layout, routes, direction)) return {kind: 'group'} as const;
  if (simple && alignLayers(parent, layout, routes, direction)) return {kind: 'layers'} as const;
}

export function joinFlowchartArrows(root: SVGSVGElement, box: number[], tighten: boolean, direction?: string) {
  const labels = new Map([...root.querySelectorAll<SVGGElement>('g.edgeLabels > g.edgeLabel')]
    .map(label => [label.querySelector('g.label')?.getAttribute('data-id') ?? null, label]));
  let fixed = false;
  // Match geometry in each layer's own coordinates, independent of node IDs.
  for (const layer of root.querySelectorAll('g.edgePaths')) {
    const paths = layer.querySelectorAll<SVGPathElement>('path.flowchart-link[data-points][data-look="neo"]');
    if (!paths.length) continue;
    const routes: Route[] = [...paths].map(path => ({
      path, label: labels.get(path.getAttribute('data-id')), points: JSON.parse(atob(path.getAttribute('data-points')!)),
    }));
    for (const route of routes) {
      route.plain = !!plainArrow(route);
      route.twoWay = !!plainArrow(route, true);
      if (!route.plain) continue;
      // Subgraph boundaries add collinear waypoints. Keep actual turns
      // and reversals, but count each straight run as one segment.
      route.points = route.points.filter((p, i, points) => {
        const a = points[i - 1], b = points[i + 1];
        if (!a || !b) return true;
        return !((near(p.x,a.x) && near(p.x,b.x) && (p.y-a.y)*(p.y-b.y) <= 0)
          || (near(p.y,a.y) && near(p.y,b.y) && (p.x-a.x)*(p.x-b.x) <= 0));
      });
    }
    const parent = layer.parentElement!;
    const complete = direction && !root.querySelector('.flowchartTitleText')
      && root.querySelectorAll('path.flowchart-link').length === routes.length;
    const simple = routes.every(r => r.plain);
    let layout = measureLayout(parent);
    const placement = complete ? placeLayer(root, parent, layout, routes, direction, simple) : undefined;
    const parallel = placement?.kind === 'parallel';
    const adjustable = complete && simple && !placement;
    if (placement) layout = measureLayout(parent);
    const grouped = complete && layout.frames.length && placement?.kind !== 'feedback';
    const {horizontal} = flowAxes(direction ?? 'TD');
    if (grouped && !placement) orderPeers(layout, routes, horizontal);
    const bundles = preservePorts(layout, routes);
    const rerouted = adjustable && routeLongReturns(parent, layout, routes, direction);
    // Straighten labelled approaches before choosing a common fork.
    if (placement?.kind === 'group') straighten(layout, routes, horizontal, true);
    const sides: Side[] = [];
    for (const {group, box} of layout.cards) {
      if (group.transform.baseVal.numberOfItems !== 1) continue;
      for (const direction of [1, -1]) {
        sides.push([true, direction, box.x + (direction < 0 ? box.width : 0), box.y + box.height / 2, box.height / 2]);
        sides.push([false, direction, box.y + (direction < 0 ? box.height : 0), box.x + box.width / 2, box.width / 2]);
      }
    }
    // Both ends use the same geometry. Plan incoming arrows first, then
    // approach the sources in reverse. Restore flow direction before drawing.
    for (const endpoint of ['target', 'source'] as const) {
      for (const side of sides) joinSide(layout, routes, endpoint, side);
      for (const route of routes) route.points.reverse();
    }
    if (grouped && !parallel) straighten(layout, routes, horizontal);
    if (adjustable) shortenRoutes(parent, layout, routes);
    if (placement?.kind === 'decision') placement.attach();
    const compact = placement?.kind === 'decision' || (!parallel && tighten && compactFlowchart(root, routes, box));
    if (adjustable && routes.some(r => r.independent)) {
      const finalLayout = compact ? measureLayout(layer.parentElement!) : layout;
      for (const bundle of bundles) bundleFan(layer.parentElement!, finalLayout, routes, bundle, horizontal);
      if (!layout.frames.length && !routes.some(r => r.bundled)) spreadCrossings(finalLayout, routes, horizontal);
    }
    // Decision fitting moves the tips, but leaves ELK bypasses in place.
    const bypass = (adjustable || (simple && placement?.kind === 'decision')) && !layout.frames.length && routes.some(r => r.target && r.target !== r)
      && shortenBypasses(compact ? measureLayout(layer.parentElement!) : layout, routes);
    const segments = routes.flatMap(route => route.points.slice(1).map((to, i) => ({ route, from: route.points[i], to })));
    const planned = segments.length <= 600 && routes.every(r => r.plain || r.twoWay);
    if (planned) reserveBridges(segments);
    const redraw = compact || placement?.kind === 'feedback' || !!rerouted || parallel;
    for (const route of routes) {
      if (redraw || route.changed || route.source || route.target) draw(route, segments, redraw, planned);
    }
    if (parallel) fixed = true;
    if (placement || rerouted || bypass) {
      const bounds = root.getBBox();
      box.splice(0, 4, bounds.x - 12, bounds.y - 12, bounds.width + 24, bounds.height + 24);
      root.setAttribute('viewBox', box.join(' '));
    }
  }
  return fixed;
}
