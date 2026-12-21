import { measure } from './mermaid-labels';
import { contains } from './mermaid-ranks';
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
    const peerRadius = Math.max(72, ry);
    if ((direction === 'TB' || direction === 'TD') && alignCallers(root, routes, group, rx, peerRadius)) {
      return () => {
        shape.removeAttribute('transform');
        shape.setAttribute('points', `0,${peerRadius} ${rx},0 0,${-peerRadius} ${-rx},0`);
      };
    }
    const radius = {x: rx, y: ry};
    const c = center(group);
    const ports = routes.flatMap(route => (['source', 'target'] as const).flatMap(end => {
      const start = end === 'source';
      const p = route.points.at(start ? 0 : -1)!, next = route.points.at(start ? 1 : -2)!;
      const offset = Math.abs(p[cross] - c[cross]);
      // ELK can round the port to an integer while the SVG center stays
      // fractional. Include that subpixel offset before resizing the diamond.
      if (Math.abs(Math.abs(p[axis] - c[axis]) + offset - half) > 1) return [];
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

// A decision queried by peers can send a result back to just one of
// them. A cycle breaker often pushes that caller into the next rank.
// Keep the input order and reserve two straight lanes for the exchange.
function alignCallers(root: SVGSVGElement, routes: Route[], group: SVGGElement, rx: number, ry: number) {
  if (routes.length > 32) return false;
  const cards = [...root.querySelectorAll<SVGGElement>('g.nodes > g.node')].map(measure);
  const hub = cards.find(c => c.group === group)!;
  type Card = typeof hub;
  type Edge = {from: Card; to: Card; route: Route};
  const edges: Edge[] = [];
  for (const route of routes) {
    const from = cards.find(c => contains(c.box, route.points[0]));
    const to = cards.find(c => contains(c.box, route.points.at(-1)!));
    if (!from || !to || from === to) return false;
    edges.push({from, to, route});
  }
  const input = edges.filter(e => e.to === hub);
  const peers = cards.filter(c => input.some(e => e.from === c));
  const reply = edges.find(e => e.from === hub && peers.includes(e.to));
  const lookup = edges.find(e => e.from === hub && !peers.includes(e.to));
  if (!reply || !lookup || peers.length < 2 || peers.length > 7 || input.length !== peers.length ||
      peers.some(c => !c.group.querySelector(':scope > rect.basic')) ||
      input.some(e => e.route.label?.textContent !== input[0].route.label?.textContent)) return false;
  const output = edges.find(e => e.from === reply.to && e.to !== hub);
  const target = lookup.to;
  const chain: Edge[] = [];
  for (let c = target; ; ) {
    const link = edges.find(e => e.to === c && e.from !== hub);
    if (!link) break;
    if (link.route.label?.textContent || chain.length >= 6) return false;
    chain.unshift(link);
    c = link.from;
  }
  const used = new Set([hub, ...peers, target, ...chain.map(e => e.from)]);
  if (output) used.add(output.to);
  if (used.size !== cards.length || edges.length !== used.size ||
      edges.length !== peers.length + 2 + chain.length + Number(!!output) ||
      cards.some(c => c !== hub && c !== target && !c.group.querySelector(':scope > rect.basic')) ||
      !target.group.querySelector(':scope > path.outer-path, :scope > rect.basic')) return false;

  const caption = (e: Edge) => e.route.label?.getBBox();
  const at = (card: Card, x: number, y: number) => card.group.setAttribute('transform', `translate(${x},${y})`);
  const link = (edge: Edge, a: Point, b: Point, side = 0) => {
    const {route} = edge;
    route.points = [a,b];
    route.changed = route.independent = true;
    if (!route.label) return;
    let mid = (a.x + b.x) / 2;
    let y = (a.y + b.y) / 2 + side * 5;
    if (a.x !== b.x && a.y !== b.y) {
      const box = route.label.getBBox();
      // Keep sloped captions near the caller, where the lanes diverge.
      const slope = (b.y - a.y) / (b.x - a.x);
      mid = Math.max(mid, a.x - box.width / 2 - 32);
      y = a.y + slope * (mid - a.x) + side * (6 + (box.height + box.width * Math.abs(slope)) / 2);
      route.label.querySelector('rect.background')?.remove();
    }
    route.label.setAttribute('transform', `translate(${mid},${y})`);
  };
  const gap = Math.max(target.box.width / 2 + 76, (caption(reply)?.width ?? 0) + 36, (caption(input[0])?.width ?? 0) * 2 + 40);
  const x = rx + gap + Math.max(...peers.map(c => c.box.width)) / 2;
  const step = Math.max(ry + 68, ...peers.map(c => c.box.height + 78));
  const index = peers.indexOf(reply.to);
  const maxSide = Math.max(index, peers.length - index - 1);
  let base = Math.max(step, ry + 48 + target.box.height / 2);
  at(hub, 0, 0);
  for (const [i, peer] of peers.entries()) {
    const y = (i - index) * step;
    at(peer, x, y);
    const side = Math.sign(y);
    const offset = side ? side * ry * (0.47 + 0.38 * Math.abs(i-index) / maxSide) : -10;
    const end = {x: rx * (1 - Math.abs(offset) / ry), y: offset};
    const left = x - peer.box.width / 2;
    // Keep the top right of the lookup target below every incoming
    // diagonal, including the line from the most distant caller.
    const edge = target.box.width / 2 + 12;
    if (side > 0 && edge > end.x) {
      const limit = offset + (y - offset) * (edge - end.x) / (left - end.x);
      base = Math.max(base, limit + 16 + target.box.height / 2);
    }
    link(input.find(e => e.from === peer)!, {x:left, y:y || -10}, end, side || -1);
    if (!side) link(reply, {...end, y:10}, {x:left, y:10}, 1);
  }
  if (output) {
    const start = x + reply.to.box.width / 2;
    const end = start + (caption(output)?.width ?? 0) + 48;
    at(output.to, end + output.to.box.width / 2, 0);
    link(output, {x:start, y:0}, {x:end, y:0});
  }
  at(target, 0, base);
  link(lookup, {x:0, y:ry}, {x:0, y:base - target.box.height / 2});
  const left = -Math.max(rx, target.box.width / 2) - 56 - Math.max(0, ...chain.map(e => e.from.box.width)) / 2;
  const height = Math.max(step, ...chain.map(e => e.from.box.height + 40));
  let y = base;
  for (const e of chain.reverse()) {
    at(e.from, left, y);
    if (e.to === target) link(e, {x:left + e.from.box.width / 2, y}, {x:-target.box.width / 2, y});
    else link(e, {x:left, y:y + e.from.box.height / 2}, {x:left, y:y + height - e.to.box.height / 2});
    y -= height;
  }
  return true;
}
