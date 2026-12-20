import { fitDecisions } from './mermaid-decisions';
import { routeFeedback } from './mermaid-feedback';

export type Point = { x: number; y: number };
type Endpoint = 'source' | 'target';
type Side = [horizontal: boolean, direction: number, face: number, center: number, halfSpan: number];
export type Route = { outside?: boolean; path: SVGPathElement; points: Point[]; label?: SVGGElement; source?: Route; target?: Route };
const near = (a: number, b: number) => Math.abs(a - b) < 0.1;
const length = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function plainArrow({ path, points }: Route) {
  // Neo uses a length-dependent dash pattern even on solid lines. Preserve
  // custom styles, animations, bidirectional edges and special markers.
  return !path.hasAttribute('marker-start')
    && path.getAttribute('marker-end')?.endsWith('_flowchart-v2-pointEnd-margin)')
    && [...path.classList].every(name => ['flowchart-link', 'edge-thickness-normal', 'edge-pattern-solid'].includes(name))
    && /^stroke-dasharray: 0 0 [\d.]+ 4; stroke-dashoffset: 0;+$/.test(path.getAttribute('style') ?? '')
    && points.every((p, i) => !i || near(points[i - 1].x, p.x) || near(points[i - 1].y, p.y));
}

function joinSide(routes: Route[], endpoint: Endpoint, [horizontal, direction, face, center, halfSpan]: Side) {
  const along = horizontal ? 'x' : 'y';
  const across = horizontal ? 'y' : 'x';
  const depth = (point: Point) => direction * (face - point[along]);
  const branches = routes.filter(route => {
    const { points } = route;
    const end = points.at(-1), prev = points.at(-2);
    return !route[endpoint] && end && prev && near(depth(end), 0) && Math.abs(end[across] - center) < halfSpan
      && near(end[across], prev[across]) && depth(prev) > 0;
  });
  if (branches.length < 2 || !branches.every(plainArrow)) return;

  // Share a crossbar only when the branches are in one rank and need no
  // separate conditions. Keep room for a common caption and arrow shaft.
  const rank = depth(branches[0].points[0]);
  const caption = branches[0].label?.textContent;
  const shared = caption && branches.every(r => r.label?.textContent === caption);
  const size = shared ? branches[0].label!.getBBox()[horizontal ? 'width' : 'height'] : 0;
  const siblings = (endpoint === 'source' || shared) && rank + 0.1 >= size + 40
    && branches.every(({ points, label, target }) => (!label || shared) && !target
      && (points.length === 2 || points.length === 4) && near(depth(points[0]), rank));
  const straight = branches.filter(route => route.points.length === 2);
  const nearest = Math.min(...branches.map(({ points }) => depth(points.at(-2)!)));
  const through = straight.length === 1 ? straight[0] : undefined;
  // Keep long first segments separate so their labels still belong to a
  // single branch. Split close to the source before the first label.
  const fork = endpoint === 'source' && !siblings && nearest >= 40;
  let bend = straight.length > 1 ? nearest / 2 : nearest;
  // Stay inside the free space before the first bend. A more distant
  // crossbar can occupy a lane reserved for a return path.
  if (siblings) bend = shared ? Math.max(size + 16, rank / 2) : Math.min(rank / 2, nearest, rank - 25);
  if (fork) bend = 20;
  if (bend < 14) return;
  const reach = (route: Route) => {
    if (route === through) return depth(route.points[0]);
    return siblings || fork || route.points.length === 2 ? bend : depth(route.points.at(-2)!);
  };
  branches.sort((a, b) => reach(b) - reach(a));
  const trunk = through ?? branches[0];
  const start = reach(branches[0]);
  if (reach(trunk) < start) return;

  // Avoid overlaying an independent line or the outgoing port of a return loop.
  const occupied: number[] = [];
  for (const route of routes) {
    if (siblings && branches.includes(route)) continue;
    const limit = route.points.length - Number(branches.includes(route));
    for (let i = 1; i < limit; i++) {
      const a = route.points[i - 1], b = route.points[i];
      if (near(a[across], b[across]) && Math.max(depth(a), depth(b)) > 0 && Math.min(depth(a), depth(b)) <= start + 4)
        occupied.push(a[across]);
    }
  }
  const candidates = through ? [through.points[0][across]] : [center, center + halfSpan / 2, center - halfSpan / 2];
  const port = candidates.find(v => occupied.every(offset => Math.abs(offset - v) >= 10));
  if (port === undefined) return;

  const point = (u: number, v: number): Point => horizontal ? { x: u, y: v } : { x: v, y: u };
  const junction = face - direction * bend;
  if (siblings) {
    // Only the outermost arms draw the crossbar. The inner arms start
    // directly on it so no stroke is duplicated and every drop stays axial.
    const offset = (route: Route) => route.points[0][across];
    branches.sort((a, b) => offset(a) - offset(b));
    const first = branches[0], last = branches.at(-1)!;
    if (branches.some((route, i) => i && offset(route) - offset(branches[i - 1]) < 8)) return;
    const owner = through ?? (offset(first) < port ? first : last);
    for (const route of branches) {
      const edge = (route === first && offset(route) < port) || (route === last && offset(route) > port);
      const points = [route.points[0]];
      if (route !== through) {
        points.push(point(junction, offset(route)));
        if (edge) points.push(point(junction, port));
      }
      if (route === owner) points.push(point(face, port));
      if (shared && route.label) {
        route.path.setAttribute('aria-label', caption);
        if (route !== owner) route.label.remove();
        else route.label.setAttribute('transform', 'translate(' + coord(point((junction + face) / 2, port)) + ')');
      }
      route[endpoint] = owner;
      route.points = points;
    }
    return;
  }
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

type Segment = { from: Point; to: Point; route: Route };

function towards(a: Point, b: Point, distance: number) {
  const t = distance / (length(a, b) || 1);
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

const coord = (p: Point) => p.x + ',' + p.y;

// Rebuild jumps over unrelated lines from the final routes. Keeping Neo's
// original arcs would leave jumps over removed lines and false junctions.
function bridges(start: Point, end: Point, route: Route, segments: Segment[], redrawAll: boolean) {
  const horizontal = near(start.y, end.y);
  const along = horizontal ? 'x' : 'y';
  const across = horizontal ? 'y' : 'x';
  const direction = Math.sign(end[along] - start[along]);
  const span = length(start, end);
  const jumps: number[] = [];
  for (const { from, to, route: other } of segments) {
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
    if (distance - previous < 10) continue;
    d += 'L' + coord(towards(start, end, distance - 5))
      + 'A5,5 0 0 ' + Number(direction > 0) + ' ' + coord(towards(start, end, distance + 5));
    previous = distance;
  }
  return d;
}

function draw(route: Route, segments: Segment[], redrawAll: boolean) {
  const { points, path, source, target } = route;
  const tip = !target || target === route;
  let last = points[0];
  let d = 'M' + coord(last);
  for (let i = 1; i < points.length; i++) {
    const p = points[i], next = points[i + 1];
    // Keep the junction square so the other branches meet the trunk exactly.
    const corner = next && !(source === route && i === 1) && !(target === route && !route.outside && i === points.length - 2);
    const terminal = tip && i === points.length - 2;
    const radius = corner ? Math.min(7, length(points[i - 1], p) / 2,
      terminal ? Math.max(0, length(p, next) - 17) : length(p, next) / 2) : 0;
    const end = towards(p, points[i - 1], !next && tip ? 4 : radius);
    d += bridges(last, end, route, segments, redrawAll) + 'L' + coord(end);
    last = radius ? towards(p, next, radius) : end;
    if (radius) d += 'Q' + coord(p) + ' ' + coord(last);
  }
  path.setAttribute('d', d);
  path.setAttribute('data-points', btoa(JSON.stringify(points)));
  if (tip) path.style.strokeDasharray = '0 0 ' + (path.getTotalLength() - 4) + ' 4';
  else {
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

export function joinFlowchartArrows(root: SVGSVGElement, box: number[], tighten: boolean, direction?: string) {
  const labels = new Map([...root.querySelectorAll<SVGGElement>('g.edgeLabels > g.edgeLabel')]
    .map(label => [label.querySelector('g.label')?.getAttribute('data-id') ?? null, label]));
  // Match geometry in each layer's own coordinates, independent of node IDs.
  for (const layer of root.querySelectorAll('g.edgePaths')) {
    const paths = layer.querySelectorAll<SVGPathElement>('path.flowchart-link[data-points][data-look="neo"]');
    if (!paths.length) continue;
    const routes: Route[] = [...paths].map(path => ({
      path, label: labels.get(path.getAttribute('data-id')), points: JSON.parse(atob(path.getAttribute('data-points')!)),
    }));
    const simple = direction && !root.querySelector('.flowchartTitleText') && routes.every(plainArrow)
      && root.querySelectorAll('path.flowchart-link').length === routes.length;
    const attach = simple && !root.querySelector('g.cluster') && root.querySelector('g.node polygon') ? fitDecisions(root, routes, direction) : undefined;
    const outside = simple && !attach && routeFeedback(root, routes, direction);
    const sides: Side[] = [];
    for (const node of layer.parentElement!.querySelectorAll<SVGGElement>(':scope > g.nodes > g.node[transform]')) {
      if (node.transform.baseVal.numberOfItems !== 1) continue;
      const { e: x, f: y } = node.transform.baseVal.getItem(0).matrix;
      const box = node.getBBox();
      for (const direction of [1, -1]) {
        sides.push([true, direction, x + box.x + (direction < 0 ? box.width : 0), y + box.y + box.height / 2, box.height / 2]);
        sides.push([false, direction, y + box.y + (direction < 0 ? box.height : 0), x + box.x + box.width / 2, box.width / 2]);
      }
    }
    // Both ends use the same geometry. Plan incoming arrows first, then
    // approach the sources in reverse. Restore flow direction before drawing.
    for (const endpoint of ['target', 'source'] as const) {
      for (const side of sides) joinSide(routes, endpoint, side);
      for (const route of routes) route.points.reverse();
    }
    attach?.();
    const compact = !!attach || (tighten && compactFlowchart(root, routes, box));
    if (!compact && !outside && !routes.some(route => route.source || route.target)) continue;
    const segments = routes.flatMap(route => route.points.slice(1).map((to, i) => ({ route, from: route.points[i], to })));
    for (const route of routes) if (compact || outside || route.source || route.target) draw(route, segments, compact || !!outside);
    if (outside || attach) {
      const bounds = root.getBBox();
      box.splice(0, 4, bounds.x - 12, bounds.y - 12, bounds.width + 24, bounds.height + 24);
      root.setAttribute('viewBox', box.join(' '));
    }
  }
}
