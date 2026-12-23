import type { Point, Route } from './mermaid-joins';
import { intersects, measure, segments } from './mermaid-labels';
import { contains, flowAxes, type measureLayout, type Layout } from './mermaid-ranks';

const axis = (a: Point, b: Point) => Math.abs(a.x - b.x) < 0.1 ? 'y' : 'x';
const span = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

// Replace a staircase with one corner, without changing either port or
// the direction in which it is approached. Try the longest runs first.
// Junctions used by another path must remain on the same line.
export function shortenRoutes(parent: Element, layout: Layout, routes: Route[]) {
  if (routes.length > 100 || layout.nodes.length > 120) return;
  const fixed = [...layout.nodes, ...[...parent.querySelectorAll<SVGGElement>('.cluster-label[transform]')].map(g => measure(g).box)];
  let budget = 500_000;
  for (const route of routes) {
    if (!route.plain || route.independent || route.outside || route.points.length < 5 || route.points.length > 32) continue;
    const obstacles = [...fixed];
    const anchors: Point[] = [];
    for (const other of routes) {
      if (other === route) continue;
      obstacles.push(...segments(other.points));
      if (other.label?.isConnected) obstacles.push(measure(other.label).box);
      if (other.source && other.source !== other) anchors.push(other.points[0]);
      if (other.target && other.target !== other) anchors.push(other.points.at(-1)!);
    }
    const points = route.points;
    const label = route.label?.isConnected ? measure(route.label) : null;
    let moved = false;
    for (let i = 0; i + 4 < points.length; i++) {
      const a = points[i], first = axis(a, points[i+1]);
      for (let j = points.length - 1; j >= i + 4; j--) {
        const b = points[j], last = axis(points[j-1], b);
        const straight = last === first;
        if (straight && Math.abs(a[first === 'x' ? 'y' : 'x'] - b[first === 'x' ? 'y' : 'x']) > 0.1) continue;
        const corner = {...a, [first]: b[first]};
        const dx = corner[first] - a[first], dy = b[last] - (straight ? a : corner)[last];
        if (Math.abs(dx) < 14 || Math.abs(dy) < 14 || dx * (points[i+1][first] - a[first]) < 0
          || dy * (b[last] - points[j-1][last]) < 0) continue;
        const old = points.slice(i,j+1);
        const distance = old.slice(1).reduce((sum, p, k) => sum + span(old[k], p), 0);
        if (Math.abs(dx) + (straight ? 0 : Math.abs(dy)) > distance + 0.1) continue;
        budget -= 2 * obstacles.length + anchors.length * old.length;
        if (budget < 0) return;
        const run = segments(straight ? [a, b] : [a, corner, b]);
        const onLine = (p: Point, lines: typeof run) => lines.some(l =>
          p.x >= l.x - 0.1 && p.x <= l.x + l.width + 0.1 && p.y >= l.y - 0.1 && p.y <= l.y + l.height + 0.1);
        const original = segments(old);
        if (anchors.some(p => onLine(p, original) && !onLine(p, run))) continue;
        // Trim contact with the two endpoints only. Reserve the full
        // clearance at the new corner, including for rounded joins.
        const start = {...a, [first]: a[first] + Math.sign(dx) * 5};
        const end = {...b, [last]: b[last] - Math.sign(dy) * 5};
        const rest = [...segments(points.slice(0,i+1)), ...segments(points.slice(j))];
        if (segments(straight ? [start, end] : [start, corner, end]).some(line => obstacles.some(o => intersects(line, o))
          || rest.some(o => intersects(line, o)))) continue;
        points.splice(i+1, j-i-1, ...(straight ? [] : [corner]));
        route.changed = moved = true;
        break;
      }
    }
    if (!moved || !label) continue;
    const lines = segments(points);
    const attached = lines.some(l => label.x >= l.x - 1 && label.x <= l.x + l.width + 1
      && label.y >= l.y - 1 && label.y <= l.y + l.height + 1);
    if (!attached) {
      const line = lines.reduce((a,b) => a.width + a.height >= b.width + b.height ? a : b);
      label.group.setAttribute('transform', 'translate(' + (line.x + line.width / 2) + ',' + (line.y + line.height / 2) + ')');
    }
  }
}

// If a return crosses several ranks, try both outer sides before
// merging its ports into the forward flow. Keep the shorter clear path.
export function routeLongReturns(parent: Element, layout: ReturnType<typeof measureLayout>, routes: Route[], direction: string) {
  if (routes.length > 100 || layout.nodes.length > 120) return false;
  const {horizontal, axis: along, cross: across, span: size, sign} = flowAxes(direction);
  const cards = layout.cards.filter(c => c.group.querySelector(':scope > rect.basic'));
  const titles = [...parent.querySelectorAll<SVGGElement>('.cluster-label[transform]')].map(g => measure(g).box);
  const boxes = [...layout.nodes, ...layout.frames];
  const low = Math.min(...boxes.map(b => b[across])) - 24;
  const high = Math.max(...boxes.map(b => b[across] + b[size])) + 24;
  let moved = false;
  for (const route of routes) {
    const {points} = route;
    if (route.independent || sign * (points[0][along] - points.at(-1)![along]) < 64) continue;
    // Also rescue short returns whose exit competes with an arrow on
    // the same face. Ordinary short links should keep their ELK ports.
    const crowded = routes.some(r => r !== route && (span(r.points.at(-1)!, points[0]) < 12
      || span(r.points[0], points.at(-1)!) < 12));
    if (!crowded && (!layout.frames.length || points.length < 5)) continue;
    const from = cards.find(c => contains(c.box, points[0]));
    const to = cards.find(c => contains(c.box, points.at(-1)!));
    if (!from || !to || from === to) continue;
    // A reversed drawing direction alone does not imply a return.
    // Keep ordinary shared dependencies on the same inlet.
    const seen = new Set([to.box]);
    for (const node of seen) {
      for (const edge of routes) {
        if (!contains(node, edge.points[0])) continue;
        const next = layout.nodes.find(b => contains(b, edge.points.at(-1)!));
        if (next) seen.add(next);
      }
    }
    if (!seen.has(from.box)) continue;
    const obstacles = [...titles, ...layout.nodes.filter(b => b !== from.box && b !== to.box)];
    for (const other of routes) {
      if (other === route) continue;
      obstacles.push(...segments(other.points));
      if (other.label) obstacles.push(measure(other.label).box);
    }
    // Compare lengths from card centres, since the new ports are
    // on a different face. Bound the extra trip to the outside lane.
    const distance = points.slice(1).reduce((sum, p, i) => sum + span(points[i], p), 0)
      + span(from, points[0]) + span(to, points.at(-1)!);
    let limit = distance + Math.min(220, distance * 0.3);
    let best: Point[] | undefined;
    for (const lane of [low, high]) {
      const port = (c: typeof from) => ({x: c.x, y: c.y, [across]: c.box[across] + (lane === low ? 0 : c.box[size])});
      const a = port(from), b = port(to);
      const plan = [a, {...a, [across]: lane}, {...b, [across]: lane}, b];
      const lines = segments(plan);
      const length = lines.reduce((total, l) => total + l.width + l.height, span(from, a) + span(to, b));
      if (length >= limit || lines.some(l => obstacles.some(o => intersects(l, o)))) continue;
      best = plan;
      limit = length;
    }
    if (!best) continue;
    route.points = best;
    route.changed = route.independent = moved = true;
    const mid = (from[along] + to[along]) / 2;
    const lane = best[1][across];
    route.label?.setAttribute('transform', horizontal ? `translate(${mid},${lane})` : `translate(${lane},${mid})`);
  }
  return moved;
}
