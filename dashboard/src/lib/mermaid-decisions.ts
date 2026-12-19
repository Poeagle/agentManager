import type { Point, Route } from './mermaid-joins';

// Neo sizes a decision as a square using the sum of both padded dimensions.
// Fit the label corners inside |x| / rx + |y| / ry = 1 without scaling text.
export function fitDecisions(root: SVGSVGElement, routes: Route[], direction: string) {
  const horizontal = direction === 'LR' || direction === 'RL';
  const axis = horizontal ? 'x' : 'y', cross = horizontal ? 'y' : 'x';
  const groups = [...root.querySelectorAll<SVGGElement>('g.nodes > g.node, g.edgeLabels > g.edgeLabel')];
  if (groups.some(g => g.transform.baseVal.numberOfItems !== 1 || g.transform.baseVal.getItem(0).type !== SVGTransform.SVG_TRANSFORM_TRANSLATE)) return;
  const center = (g: SVGGElement) => {
    const { e: x, f: y } = g.transform.baseVal.getItem(0).matrix;
    return { x, y };
  };
  const anchors: (() => void)[] = [];
  for (const group of groups) {
    const shape = group.querySelector<SVGPolygonElement>(':scope > polygon.label-container');
    const text = group.querySelector<SVGGElement>(':scope > g.label');
    if (!shape || !text || shape.points.length !== 4) continue;
    const box = shape.getBBox(), half = box.width / 2;
    if (Math.abs(box.height - box.width) > 0.1 || ![...shape.points].every(p =>
      Math.abs(p.x - box.x - half) < 0.1 || Math.abs(p.y - box.y - half) < 0.1)) continue;
    const label = text.getBBox();
    const rx = Math.min(half, Math.max(48, Math.ceil((label.width + 12) * 0.8)));
    const ry = Math.min(half, Math.max(32, Math.ceil((label.height + 10) / (2 - (label.width + 12) / rx))));
    const radius = {x: rx, y: ry};
    const c = center(group);
    const ports = routes.flatMap(route => (['source', 'target'] as const).flatMap(end => {
      const start = end === 'source';
      const p = route.points.at(start ? 0 : -1)!, next = route.points.at(start ? 1 : -2)!;
      const offset = Math.abs(p[cross] - c[cross]);
      if (Math.abs(Math.abs(p[axis] - c[axis]) + offset - half) > 0.1) return [];
      return [{route, end, start, p, next, offset, sign: Math.sign(p[axis] - c[axis])}];
    }));
    if (!ports.length || ports.some(({ p, next, offset, sign }) =>
      offset >= radius[cross] || Math.abs(p[cross] - next[cross]) > 0.1 || sign * (next[axis] - c[axis]) < half - 0.1)) continue;

    // Free only space that no other card or caption uses in this rank.
    const delta = half - radius[axis];
    const isolated = delta > 0 && groups.every(other => {
      if (other === group) return true;
      const bounds = other.getBBox(), start = center(other)[axis] + bounds[axis];
      return start >= c[axis] + half || start + (horizontal ? bounds.width : bounds.height) <= c[axis] - half;
    });
    for (const { route, start, next, sign } of ports) {
      // ELK may add a redundant leg between the slope and its bounding box.
      if (route.points.length > 2 && Math.abs(next[axis] - c[axis] - sign * half) < 0.1) {
        route.points.splice(start ? 0 : -1, 1);
      }
    }
    if (isolated) {
      const shift = (p: Point) => {
        p[axis] -= delta * (1 + Math.max(-1, Math.min(1, (p[axis] - c[axis]) / half)));
      };
      for (const g of groups) {
        const position = center(g);
        shift(position);
        g.setAttribute('transform', 'translate(' + position.x + ',' + position.y + ')');
      }
      for (const route of routes) route.points.forEach(shift);
      c[axis] -= delta;
    }
    shape.removeAttribute('transform');
    shape.setAttribute('points', `0,${ry} ${rx},0 0,${-ry} ${-rx},0`);
    for (const { route, end, start, sign } of ports) {
      const tip = () => route.points.at(start ? 0 : -1)!;
      // Join edges on the rectangular face first. Only the surviving shaft
      // reaches the diamond, either at its tip or at a point on the slope.
      tip()[axis] = c[axis] + sign * radius[axis];
      anchors.push(() => {
        if (route[end] && route[end] !== route) return;
        const p = tip();
        const mid = center(group);
        p[axis] = mid[axis] + sign * radius[axis] * (1 - Math.abs(p[cross] - mid[cross]) / radius[cross]);
      });
    }
  }
  if (anchors.length) return () => anchors.forEach(attach => attach());
}
