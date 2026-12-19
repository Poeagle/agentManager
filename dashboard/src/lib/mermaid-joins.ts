type Point = { x: number; y: number };
type Route = { path: SVGPathElement; points: Point[]; stem?: Route };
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

function joinSide(routes: Route[], horizontal: boolean, direction: number,
  face: number, center: number, halfSpan: number) {
  const along = horizontal ? 'x' : 'y';
  const across = horizontal ? 'y' : 'x';
  const depth = (point: Point) => direction * (face - point[along]);
  const inputs = routes.filter(({ points, stem }) => {
    const end = points.at(-1), prev = points.at(-2);
    return !stem && end && prev && near(depth(end), 0) && Math.abs(end[across] - center) < halfSpan
      && near(end[across], prev[across]) && depth(prev) > 0;
  });
  if (inputs.length < 2 || !inputs.every(plainArrow)) return;

  // Keep all upstream routing. A straight line can carry the trunk. When
  // several lines run parallel, introduce a shared bend in the last gap.
  const straight = inputs.filter(route => route.points.length === 2);
  const nearest = Math.min(...inputs.map(({ points }) => depth(points.at(-2)!)));
  const bend = straight.length > 1 ? nearest / 2 : nearest;
  if (bend < 14) return;
  const through = straight.length === 1 ? straight[0] : undefined;
  const reach = ({ points }: Route) => points.length === 2 && !through ? bend : depth(points.at(-2)!);
  inputs.sort((a, b) => reach(b) - reach(a));
  const trunk = through ?? inputs[0];
  const start = reach(inputs[0]);
  if (reach(trunk) < start) return;

  // Avoid overlaying an independent line or the outgoing port of a return loop.
  const occupied: number[] = [];
  for (const route of routes) {
    const limit = route.points.length - Number(inputs.includes(route));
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
  const plans: { route: Route; points: Point[] }[] = [];
  for (const route of inputs) {
    const points = route.points.slice(0, -1);
    const turn = points.at(-1)!;
    if (points.length === 1) {
      if (!through) {
        const junction = face - direction * bend;
        points.push(point(junction, turn[across]));
        if (!near(turn[across], port)) points.push(point(junction, port));
      }
    } else {
      const prev = points.at(-2)!;
      // Do not reverse the last leg or double back over another branch.
      if (!near(prev[along], turn[along]) || (port - prev[across]) * (turn[across] - prev[across]) <= 0) return;
      points[points.length - 1] = point(turn[along], port);
    }
    if (route === trunk) points.push(point(face, port));
    plans.push({ route, points });
  }
  for (const { route, points } of plans) {
    route.stem = trunk;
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
function bridges(start: Point, end: Point, route: Route, segments: Segment[]) {
  const horizontal = near(start.y, end.y);
  const along = horizontal ? 'x' : 'y';
  const across = horizontal ? 'y' : 'x';
  const direction = Math.sign(end[along] - start[along]);
  const span = length(start, end);
  const jumps: number[] = [];
  for (const { from, to, route: other } of segments) {
    // When both paths change, put the arc only on the horizontal one.
    if (other.stem === route.stem || (!horizontal && other.stem) || !near(from[along], to[along])) continue;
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

function draw(route: Route, segments: Segment[]) {
  const { points, path, stem } = route;
  const tip = stem === route;
  let last = points[0];
  let d = 'M' + coord(last);
  for (let i = 1; i < points.length; i++) {
    const p = points[i], next = points[i + 1];
    // Keep the junction square so the other branches meet the trunk exactly.
    const corner = next && !(tip && i === points.length - 2);
    const radius = corner ? Math.min(7, length(points[i - 1], p) / 2, length(p, next) / 2) : 0;
    const end = towards(p, points[i - 1], !next && tip ? 4 : radius);
    d += bridges(last, end, route, segments) + 'L' + coord(end);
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

export function joinFlowchartArrows(root: SVGSVGElement) {
  // Match geometry in each layer's own coordinates, independent of node IDs.
  for (const layer of root.querySelectorAll('g.edgePaths')) {
    const paths = layer.querySelectorAll<SVGPathElement>('path.flowchart-link[data-points][data-look="neo"]');
    if (paths.length < 2) continue;
    const routes: Route[] = [...paths].map(path => ({
      path, points: JSON.parse(atob(path.getAttribute('data-points')!)),
    }));
    for (const node of layer.parentElement!.querySelectorAll<SVGGElement>(':scope > g.nodes > g.node[transform]')) {
      if (node.transform.baseVal.numberOfItems !== 1) continue;
      const { e: x, f: y } = node.transform.baseVal.getItem(0).matrix;
      const box = node.getBBox();
      for (const direction of [1, -1]) {
        joinSide(routes, true, direction, x + box.x + (direction < 0 ? box.width : 0), y + box.y + box.height / 2, box.height / 2);
        joinSide(routes, false, direction, y + box.y + (direction < 0 ? box.height : 0), x + box.x + box.width / 2, box.width / 2);
      }
    }
    if (!routes.some(route => route.stem)) continue;
    const segments = routes.flatMap(route => route.points.slice(1).map((to, i) => ({ route, from: route.points[i], to })));
    for (const route of routes) if (route.stem) draw(route, segments);
  }
}
