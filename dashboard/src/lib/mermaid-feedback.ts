import type { Point, Route } from './mermaid-joins';

// Work in the chart's reading direction (u) and its perpendicular (v).
// Resolve endpoints before joining branches, while they still touch cards.
export function routeFeedback(root: SVGSVGElement, routes: Route[], direction: string) {
  const horizontal = direction === 'LR' || direction === 'RL';
  const sign = direction === 'RL' || direction === 'BT' ? -1 : 1;
  const u = (p: Point) => sign * (horizontal ? p.x : p.y);
  const v = (p: Point) => horizontal ? p.y : p.x;
  const point = (a: number, b: number) => horizontal ? { x: sign * a, y: b } : { x: b, y: sign * a };
  const translate = (a: number, b: number) => {
    const { x, y } = point(a, b);
    return 'translate(' + x + ',' + y + ')';
  };
  const groups = [...root.querySelectorAll<SVGGElement>('g.nodes > g.node')];
  if (!groups.length || groups.some(g => !g.querySelector(':scope > rect.basic') || g.transform.baseVal.numberOfItems !== 1)) return false;
  const nodes = groups.map(group => {
    const { e: x, f: y } = group.transform.baseVal.getItem(0).matrix;
    const { width, height } = group.getBBox();
    const half = (horizontal ? width : height) / 2;
    const center = u({ x, y });
    return { group, start: center - half, end: center + half, center, row: v({ x, y }), radius: (horizontal ? height : width) / 2 };
  });
  const face = (p: Point, side: 'start' | 'end') => nodes.find(n =>
    Math.abs(n[side] - u(p)) < 0.1 && Math.abs(n.row - v(p)) < n.radius);
  type Card = typeof nodes[number];
  type Edge = { route: Route; from: Card; to: Card; label?: SVGGElement };
  const back: Edge[] = [], forward: Edge[] = [];
  for (const route of routes) {
    const first = route.points[0], last = route.points.at(-1)!;
    const reverse = u(first) > u(last);
    const from = face(first, reverse ? 'start' : 'end');
    const to = face(last, reverse ? 'end' : 'start');
    if (!from || !to || from === to) return false;
    const { label } = route;
    (reverse ? back : forward).push({ route, from, to, label });
  }

  // Only share a perimeter when all return paths have a single destination
  // and each terminal has an unobstructed outward face.
  if (back.length < 2 || new Set(back.map(e => e.from)).size !== back.length) return false;
  const sink = back[0].to;
  if (back.some(e => e.to !== sink) || nodes.some(n => n !== sink && n.start < sink.end)) return false;
  // A separate component must not be repositioned or enclosed by this loop.
  const reached = new Set([sink]);
  for (const node of reached) {
    for (const edge of forward) if (edge.from === node) reached.add(edge.to);
  }
  if (reached.size !== nodes.length) return false;
  for (const { from } of back) {
    if (!forward.some(e => e.to === from) || forward.some(e => e.from === from)
      || nodes.some(n => n.center > from.center && Math.abs(n.row - from.row) < n.radius + 10)) return false;
  }

  const bottom = Math.max(...nodes.map(n => n.row + n.radius));
  const top = Math.min(...nodes.map(n => n.row - n.radius));
  // Straighten isolated ranks as a unit. Keep ELK's forward layout if
  // a detour or a many-to-many connection needs its existing lanes.
  const middle = (top + bottom) / 2;
  const center = nodes.find(n => Math.abs(n.row - middle) < 6)?.row ?? middle;
  const rows = new Map(nodes.map(n => {
    const isolated = forward.some(edge => edge.from === n)
      && !nodes.some(other => other !== n && other.start < n.end && other.end > n.start);
    return [n, isolated ? center : n.row];
  }));
  const row = (n: Card) => rows.get(n)!;
  const simple = forward.every(({ from, to }, i) =>
    !forward.some((e, j) => i !== j && e.from === from && e.to === to)
    && !nodes.some(n => n !== from && n !== to && n.start < to.start && n.end > from.end
      && row(n) + n.radius + 8 > Math.min(row(from), row(to)) && row(n) - n.radius - 8 < Math.max(row(from), row(to)))
    && !(forward.some(e => e.from === from && e.to !== to) && forward.some(e => e.to === to && e.from !== from)));
  if (simple) {
    for (const n of nodes) {
      n.row = row(n);
      n.group.setAttribute('transform', translate(n.center, n.row));
    }
    for (const { route, from, to, label } of forward) {
      const first = point(from.end, from.row), last = point(to.start, to.row);
      const gap = Math.min(...forward.filter(e => e.from === from).map(e => e.to.start)) - from.end;
      const bend = from.end + (label ? Math.min(20, gap / 2) : gap / 2);
      const aligned = Math.abs(from.row - to.row) < 0.1;
      route.points = aligned ? [first, last] : [first, point(bend, from.row), point(bend, to.row), last];
      label?.setAttribute('transform', translate(((aligned ? from.end : bend) + to.start) / 2, to.row));
    }
  }

  // Each branch is drawn once. The outermost branch carries the common
  // return arrow. Different conditions remain on their individual branches.
  back.sort((a, b) => a.from.row - b.from.row);
  const owner = back[0];
  const shared = owner.label?.textContent && back.every(e => e.label?.textContent === owner.label!.textContent);
  const span = Math.max(...back.map(({ label }) => {
    const bounds = label?.getBBox();
    return bounds && !shared ? (horizontal ? bounds.width : bounds.height) : 0;
  }));
  const rail = Math.max(...nodes.map(n => n.end)) + Math.max(28, span + 24);
  const lane = bottom + 32;
  for (const { route, from, label } of back) {
    route.target = owner.route;
    route.outside = true;
    route.points = [point(from.end, from.row), point(rail, from.row)];
    if (route === owner.route) route.points.push(point(rail, lane), point(sink.center, lane), point(sink.center, sink.row + sink.radius));
    if (!label) continue;
    if (shared) {
      route.path.setAttribute('aria-label', label.textContent!);
      if (route !== owner.route) label.remove();
      else label.setAttribute('transform', translate((rail + sink.center) / 2, lane));
    } else {
      label.setAttribute('transform', translate((rail + from.end) / 2, from.row));
    }
  }
  return true;
}
