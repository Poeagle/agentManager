import { measure } from './mermaid-labels';
import { contains } from './mermaid-ranks';
import type { Point, Route } from './mermaid-joins';

function diamond(group: SVGGElement) {
  const shape = group.querySelector<SVGPolygonElement>(':scope > polygon.label-container');
  const text = group.querySelector<SVGGElement>(':scope > g.label');
  if (!shape || !text || shape.points.length !== 4) return;
  const box = shape.getBBox(), half = box.width / 2;
  if (Math.abs(box.height - box.width) > 0.1 || ![...shape.points].every(p =>
    Math.abs(p.x - box.x - half) < 0.1 || Math.abs(p.y - box.y - half) < 0.1)) return;
  return {shape, text, half};
}

type Card = ReturnType<typeof measure>;
type Edge = {from: Card; to: Card; route: Route};

function decisionGraph(root: SVGSVGElement, routes: Route[], tolerance = 0.1) {
  const cards = [...root.querySelectorAll<SVGGElement>('g.nodes > g.node')].map(measure);
  const edges: Edge[] = [];
  for (const route of routes) {
    const from = cards.find(c => contains(c.box, route.points[0], tolerance));
    const to = cards.find(c => contains(c.box, route.points.at(-1)!, tolerance));
    if (!from || !to || from === to) return;
    edges.push({from, to, route});
  }
  return {cards, edges};
}

// Neo sizes a decision as a square using the sum of both padded dimensions.
// Fit the label corners inside |x| / rx + |y| / ry = 1 without scaling text.
export function fitDecisions(root: SVGSVGElement, routes: Route[], direction: string) {
  const horizontal = direction === 'LR' || direction === 'RL';
  const axis = horizontal ? 'x' : 'y', cross = horizontal ? 'y' : 'x';
  const groups = [...root.querySelectorAll<SVGGElement>('g.nodes > g.node, g.edgeLabels > g.edgeLabel')];
  if (groups.some(g => g.transform.baseVal.numberOfItems !== 1 || g.transform.baseVal.getItem(0).type !== SVGTransform.SVG_TRANSFORM_TRANSLATE)) return;
  const paired = alignDecisions(root, routes, horizontal, direction === 'BT' || direction === 'RL' ? -1 : 1);
  if (paired || routes.some(r => !r.plain)) return paired;
  const center = (g: SVGGElement) => {
    const { e: x, f: y } = g.transform.baseVal.getItem(0).matrix;
    return { x, y };
  };
  const anchors: (() => void)[] = [];
  for (const group of groups) {
    const decision = diamond(group);
    if (!decision) continue;
    const {shape, text, half} = decision;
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
  const graph = decisionGraph(root, routes);
  if (!graph) return;
  const {cards, edges} = graph;
  const hub = cards.find(c => c.group === group)!;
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

// Two independent paths may share an early exit and later converge.
// Keep each path straight through its decision. Give the early exit
// its own pair of inward-facing ports, even when one path skips levels.
function alignDecisions(root: SVGSVGElement, routes: Route[], horizontal: boolean, sign: number) {
  if (routes.length > 80 || root.querySelectorAll('g.node > polygon.label-container').length !== 2) return;
  // ELK rounds ports independently from the SVG bounds at fractional zoom.
  const graph = decisionGraph(root, routes, 1);
  if (!graph) return;
  const {cards, edges} = graph;
  const input = (c: Card) => edges.filter(e => e.to === c);
  const output = (c: Card) => edges.filter(e => e.from === c);
  const forks = cards.filter(c => output(c).length === 2);
  if (forks.length !== 2 || forks.some(c => input(c).length > 1) ||
      cards.some(c => !forks.includes(c) && (!c.group.querySelector(':scope > rect.basic') || output(c).length > 1)) ||
      edges.some(e => !!e.route.label?.textContent !== forks.includes(e.from))) return;
  const stop = cards.find(c => !output(c).length && forks.every(f => output(f).some(e => e.to === c)));
  const merges = cards.filter(c => c !== stop && input(c).length > 1);
  if (!stop || input(stop).length !== 2 || merges.length !== 1 || input(merges[0]).length !== 2) return;
  const join = merges[0];
  const seen = new Set([stop, join, ...forks]);
  function chain(start: Card, reverse = false) {
    const path: Card[] = [];
    let c = start;
    for (;;) {
      const next = reverse ? input(c)[0]?.from : output(c).find(e => e.to !== stop)?.to;
      if (!next || next === join) return {path, next};
      if (seen.has(next)) return;
      seen.add(next);
      path.push(next);
      c = next;
    }
  }
  const tail = chain(join);
  if (!tail || tail.next) return;
  const lanes: {fork: Card; shape: SVGPolygonElement; before: Card[]; after: Card[]; text: DOMRect; exit: SVGGElement}[] = [];
  for (const fork of forks) {
    const decision = diamond(fork.group);
    const before = chain(fork, true), after = chain(fork);
    if (!decision || !before || before.next || after?.next !== join) return;
    const exit = output(fork).find(e => e.to === stop)!.route.label!;
    lanes.push({fork, shape: decision.shape, before: before.path, after: after.path, text: decision.text.getBBox(), exit});
  }
  if (seen.size !== cards.length || !lanes.some(l => l.after.length)) return;

  // Work in (across, downstream) coordinates. Reserve room for both
  // captions between the lanes and for the arrowheads beside the stop.
  const span = horizontal ? 'height' : 'width', depth = horizontal ? 'width' : 'height';
  const rx = Math.max(60, ...lanes.map(l => Math.ceil((l.text.width + 12) * 0.75)));
  const ry = Math.max(40, ...lanes.map(l => Math.ceil((l.text.height + 10) * 1.5)));
  const radius = horizontal ? rx : ry;
  const port = (horizontal ? ry : rx) / 2;
  const gap = Math.max(...edges.filter(e => forks.includes(e.from)).map(e => e.route.label!.getBBox()[depth])) + 22;
  const half = Math.max(port + stop.box[span] / 2 + 26, 2 * port + 16,
    port + 16 + lanes.reduce((sum, l) => sum + l.exit.getBBox()[span], 0) / 2,
    ...cards.filter(c => !forks.includes(c)).map(c => c.box[span] / 2 + 18));
  const main = lanes[0].after.length >= lanes[1].after.length ? lanes[0] : lanes[1];
  const point = (v: number, u: number) => horizontal ? {x: u * sign, y: v} : {x: v, y: u * sign};
  const move = (g: SVGGElement, v: number, u: number) => {
    const p = point(v, u);
    g.setAttribute('transform', `translate(${p.x},${p.y})`);
  };
  const stack = (path: Card[], x: number, y: number, step = 1) => {
    for (const card of path) {
      card.x = x;
      card.y = y + step * card.box[depth] / 2;
      y += step * (card.box[depth] + 32);
    }
    return y;
  };
  stop.x = 0;
  stop.y = radius + gap + stop.box[depth] / 2;
  const top = stop.y + stop.box[depth] / 2 + 22;
  let bottom = top;
  for (const [i, lane] of lanes.entries()) {
    const x = i ? half : -half;
    lane.fork.x = x;
    lane.fork.y = 0;
    stack(lane.before, x, -radius - 32, -1);
    bottom = Math.max(bottom, stack(lane.after, x, top));
  }
  stack([join, ...tail.path], main.fork.x, bottom);

  if (!horizontal) {
    // Equal widths keep the edges of the action column aligned.
    const actions = [...main.after, join, ...tail.path];
    const width = Math.max(...actions.map(c => c.box.width));
    for (const card of actions) {
      const rect = card.group.querySelector<SVGRectElement>(':scope > rect.basic')!;
      rect.setAttribute('width', String(width));
      rect.setAttribute('x', String(-width / 2));
      card.box.width = width;
    }
  }
  for (const c of cards) move(c.group, c.x, c.y);
  for (const {from, to, route} of edges) {
    const side = Math.sign(from.x);
    const exit = to === stop;
    const x = from.x - (exit ? side * port : 0);
    const y = forks.includes(from) ? (exit ? radius / 2 : radius) : from.y + from.box[depth] / 2;
    const start = point(x, y);
    route.points = x === to.x
      ? [start, point(x, to.y - (forks.includes(to) ? radius : to.box[depth] / 2))]
      : [start, point(x, to.y), point(to.x + side * to.box[span] / 2, to.y)];
    route.independent = true;
    if (route.label?.textContent) {
      const offset = route.label.getBBox()[span] / 2 + 8;
      move(route.label, x + (exit ? -side : side) * offset, radius + gap / 2);
      route.label.querySelector('rect.background')?.remove();
    }
  }
  return () => {
    for (const {shape} of lanes) {
      shape.removeAttribute('transform');
      shape.setAttribute('points', `0,${ry} ${rx},0 0,${-ry} ${-rx},0`);
    }
  };
}
