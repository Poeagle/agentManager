import type { Point, Route } from './mermaid-joins';
import { contains, type measureLayout } from './mermaid-ranks';

type Card = ReturnType<typeof measureLayout>['cards'][number];
type Edge = {from: Card; to: Card; route: Route};
const translate = (x: number, y: number) => 'translate(' + x + ',' + y + ')';
const place = (c: Card, x: number, y: number) => c.group.setAttribute('transform', translate(x, y));
const connect = (route: Route, ...points: Point[]) => {
  route.points = points;
  route.changed = route.independent = true;
};

// Two parallel chains calling one hub. Put a chain on each side in
// declaration order. Reserve separate ports for calls at different depths.
export function alignHub(parent: Element, layout: ReturnType<typeof measureLayout>, routes: Route[], direction: string) {
  if (![2, 3].includes(layout.frames.length) || (layout.frames.length === 3 && !['TB', 'TD'].includes(direction))) return false;
  const {cards, frames} = layout;
  const rects = [...parent.querySelectorAll<SVGRectElement>(':scope > g.clusters > g.cluster > rect')];
  if (rects.length !== frames.length || cards.some(c => c.group.transform.baseVal.numberOfItems !== 1 ||
    !c.group.querySelector(':scope > rect.basic, :scope > path.outer-path'))) return false;
  const edges: Edge[] = [];
  for (const route of routes) {
    const from = cards.find(c => contains(c.box, route.points[0]));
    const to = cards.find(c => contains(c.box, route.points.at(-1)!));
    if (!from || !to || from === to) return false;
    edges.push({from, to, route});
  }
  if (frames.length === 2) return alignExchanges(cards, edges, rects, direction);
  const groups = [];
  for (const [i, frame] of frames.entries()) {
    const rect = rects[i];
    const title = rect.parentElement?.querySelector<SVGGElement>(':scope > g.cluster-label');
    const members = cards.filter(c => contains(frame, c));
    const internal = edges.filter(e => members.includes(e.from) && members.includes(e.to));
    if (!title || members.length !== 2 || internal.length !== 1) return false;
    const {from, to, route} = internal[0];
    const links = edges.filter(e => members.includes(e.from) && !members.includes(e.to));
    groups.push({rect, title, from, to, route, links});
  }
  const hub = groups.find(g => !g.links.length);
  const wings = groups.filter(g => g !== hub).sort((a,b) => cards.indexOf(a.from) - cards.indexOf(b.from));
  const external = cards.filter(c => frames.every(f => !contains(f, c)));
  if (!hub || new Set(groups.flatMap(g => [g.from, g.to])).size !== 6 || external.length > 1
    || !hub.from.group.querySelector(':scope > rect.basic') || wings.some(g => g.links.length !== 2 ||
      g.links[0].from === g.links[1].from || g.links.some(e => e.to !== hub.from))) return false;
  const outside = edges.filter(e => external.includes(e.from));
  if (outside.length !== external.length || outside.some(e => e.to !== hub.from || e.route.label?.textContent)) return false;

  const padding = 24;
  const header = Math.max(...groups.map(g => g.title.getBBox().height)) + padding;
  const width = (g: typeof hub) => Math.max(g.title.getBBox().width, g.from.box.width, g.to.box.width) + 2 * padding;
  const inner = Math.max(width(hub), external.length ? 2 * (hub.title.getBBox().width + padding) : 0);
  const outer = Math.max(...wings.map(width));
  const caption = (route: Route) => route.label?.getBBox();
  const gap = Math.max(52, ...wings.flatMap(g => g.links.map(e => (caption(e.route)?.width ?? 0) + 36)));
  const dx = (inner + outer) / 2 + gap;
  const dy = Math.max(hub.from.box.height / 2 + hub.to.box.height / 2 + 16,
    ...wings.map(g => (g.from.box.height + g.to.box.height) / 2 + 20));
  const top = external.length ? external[0].box.height + 36 : 0;
  const y = top + header + dy + Math.max(...wings.map(g => g.from.box.height)) / 2;
  const bottom = y + Math.max(hub.from.box.height / 2 + hub.to.box.height + 40,
    dy + Math.max(...wings.map(g => g.to.box.height / 2))) + padding;
  if (external.length) {
    place(external[0], 0, external[0].box.height / 2);
    connect(outside[0].route, {x: 0, y: external[0].box.height}, {x: 0, y: y - hub.from.box.height / 2});
  }
  for (const group of groups) {
    const {rect, title, from, to, route} = group;
    const side = group === hub ? 0 : group === wings[0] ? -1 : 1;
    const x = side * dx, w = side ? outer : inner;
    rect.setAttribute('x', String(x - w / 2));
    rect.setAttribute('y', String(top));
    rect.setAttribute('width', String(w));
    rect.setAttribute('height', String(bottom - top));
    const bounds = title.getBBox();
    const left = !side && external.length ? x - w / 2 + 12 : x - bounds.width / 2;
    title.setAttribute('transform', translate(left - bounds.x, top + 10 - bounds.y));
    const start = side ? y - dy : y;
    const end = side ? y + dy : bottom - padding - to.box.height / 2;
    place(from, x, start);
    place(to, x, end);
    const a = start + from.box.height / 2, b = end - to.box.height / 2;
    connect(route, {x, y: a}, {x, y: b});
    route.label?.setAttribute('transform', translate(x, (a + b) / 2));
    for (const link of group.links) {
      const sign = link.from === from ? -1 : 1;
      const p = {x: x - side * link.from.box.width / 2, y: y + sign * dy};
      const q = {x: side * hub.from.box.width / 2, y: y + sign * hub.from.box.height / 4};
      connect(link.route, p, q);
      // Keep the nearest corner of the caption clear of the diagonal.
      const label = link.route.label;
      if (!label) continue;
      const text = label.getBBox();
      const middle = side * (inner + gap) / 2;
      const near = middle + side * text.width / 2;
      const lineY = p.y + (q.y - p.y) * (near - p.x) / (q.x - p.x);
      label.setAttribute('transform', translate(middle, lineY + sign * (text.height / 2 + 6)));
      label.querySelector('rect.background')?.remove();
    }
  }
  return true;
}

// When a node has two request/response pairs, reserve a different face
// for each pair. Keep every operation on its own arrow in source order.
function alignExchanges(cards: Card[], edges: Edge[], rects: SVGRectElement[], direction: string) {
  const pair = (a: Card, b: Card) => edges.find(e => e.from === a && e.to === b);
  const exchanges = edges.filter(e => pair(e.to, e.from));
  const hub = cards.find(c => exchanges.filter(e => e.from === c).length === 2);
  if (!hub || exchanges.length !== 4 || edges.some(e => pair(e.from, e.to) !== e)) return false;
  const upper = rects.find(r => contains(r.getBBox(), hub));
  const lower = rects.find(r => r !== upper);
  const title = (rect?: SVGRectElement) => rect?.parentElement?.querySelector<SVGGElement>(':scope > g.cluster-label');
  const first = title(upper), second = title(lower);
  if (!upper || !lower || !first || !second) return false;
  const upperBox = upper.getBBox(), lowerBox = lower.getBBox();
  const inside = (c: Card) => contains(upperBox, c);
  if (cards.some(c => inside(c) === contains(lowerBox, c))) return false;
  const local = exchanges.find(e => e.from === hub && inside(e.to))?.to;
  const remote = exchanges.find(e => e.from === hub && !inside(e.to))?.to;
  const input = edges.find(e => e.to === hub && !exchanges.includes(e));
  const branches = edges.filter(e => e.from === hub && !exchanges.includes(e));
  if (!local || !remote || !input || !inside(input.from) || branches.length !== 1) return false;
  const report = branches[0];
  const sink = edges.find(e => e.from === remote && e.to !== hub)?.to;
  if (!sink || inside(sink) || inside(report.to)) return false;
  const results = edges.filter(e => e.to === sink);
  const clients = results.map(e => e.from);
  const extra = clients.filter(c => c !== remote && c !== report.to);
  const leads = edges.filter(e => extra.includes(e.to));
  const used = new Set([input.from, hub, local, sink, ...clients, ...leads.map(e => e.from)]);
  if (!clients.includes(report.to) || clients.some(inside) || used.size !== cards.length ||
    used.size !== 4 + clients.length + leads.length || leads.some(e => inside(e.from) || e.route.label?.textContent) ||
    new Set(leads.map(e => e.to)).size !== leads.length || extra.length > 1 ||
    results.length + leads.length + exchanges.length + 2 !== edges.length ||
    cards.some(c => c !== sink && !c.group.querySelector(':scope > rect.basic'))) return false;

  // Reserve the two faces in reading coordinates. Rotate positions and
  // connectors, never text, and allow for labels along the new axis.
  const swap = direction === 'LR' || direction === 'RL';
  const reverse = direction === 'BT' || direction === 'RL';
  const point = (x: number, y: number) => {
    const along = reverse ? -y : y;
    return swap ? {x:along, y:x} : {x, y:along};
  };
  const anchor = (x: number, y: number) => {
    const p = point(x,y);
    return translate(p.x,p.y);
  };
  const position = (card: Card, x: number, y: number) => card.group.setAttribute('transform',anchor(x,y));
  const across = (c: Card) => swap ? c.box.height : c.box.width;
  const depth = (c: Card) => swap ? c.box.width : c.box.height;
  const separation = Math.min(swap ? 9 : 24, across(hub) / 4, across(remote) / 4, depth(local) / 4, depth(hub) / 4);
  const label = (e: Edge) => e.route.label?.getBBox();
  const padding = 24;
  const step = Math.max(...cards.map(across)) + Math.max(swap ? 96 : 60,
    ...[input, report, ...exchanges].map(e => (label(e)?.[swap ? 'height' : 'width'] ?? 0) + 32));
  const width = 2 * step + Math.max(...cards.map(across)) + 2 * padding;
  const head = Math.max(first.getBBox().height, second.getBBox().height) + 24;
  const gap = swap ? Math.max(140, ...exchanges.map(e => (label(e)?.width ?? 0) * 1.5 + 48)) : 90;
  const mid = head + Math.max(depth(hub), depth(input.from), depth(local)) / 2 + 8;
  const end = mid * 2 - head + padding;
  const top = end + gap;
  const row = top + head + Math.max(...leads.map(e => depth(e.from) + 36), 0) + Math.max(...clients.map(depth)) / 2;
  const base = row + Math.max(...clients.map(depth)) / 2 + Math.max(84,...results.map(e => (swap ? label(e)?.width ?? 0 : 0) + 48));
  const lowerHeight = base + depth(sink) + padding - top;
  if (second.getBBox().width > (swap ? lowerHeight - 48 : width / 2 - 90)
    || first.getBBox().width > (swap ? end : width) - padding * 2) return false;
  const frame = (rect: SVGRectElement, title: SVGGElement, y: number, height: number) => {
    const a = point(-width / 2, y), b = point(width / 2, y + height);
    const left = Math.min(a.x, b.x), top = Math.min(a.y, b.y);
    rect.setAttribute('x', String(left));
    rect.setAttribute('y', String(top));
    rect.setAttribute('width', String(Math.abs(a.x-b.x)));
    rect.setAttribute('height', String(Math.abs(a.y-b.y)));
    const bounds = title.getBBox();
    title.setAttribute('transform', translate(left + padding - bounds.x, top + 10 - bounds.y));
  };
  frame(upper, first, 0, end);
  frame(lower, second, top, lowerHeight);
  position(input.from, -step, mid);
  position(hub, 0, mid);
  position(local, step, mid);
  const horizontal = (edge: Edge, x1: number, x2: number, y: number, side = -1) => {
    connect(edge.route, point(x1, y), point(x2, y));
    edge.route.label?.setAttribute('transform', anchor((x1 + x2) / 2, y + side * 5));
  };
  horizontal(input, -step + across(input.from) / 2, -across(hub) / 2, mid);
  const a = across(hub) / 2, b = step - across(local) / 2;
  horizontal(pair(hub, local)!, a, b, mid - separation);
  horizontal(pair(local, hub)!, b, a, mid + separation, 1);
  const start = mid + depth(hub) / 2;
  const finish = row - depth(remote) / 2;
  for (const side of [-1, 1]) {
    const {route} = (side < 0 ? pair(hub, remote) : pair(remote, hub))!;
    const x = side * separation;
    connect(route, point(x, start), point(x, finish));
    if (side > 0) route.points.reverse();
    route.label?.setAttribute('transform', anchor(x + side * 5, top - gap / 3));
  }
  const bend = end + 26;
  const port = across(hub) / 2 - (swap ? 4 : 16);
  connect(report.route, point(port,start), point(port,bend), point(step,bend), point(step,row - depth(report.to) / 2));
  report.route.label?.setAttribute('transform', anchor((step + port) / 2, bend + 5));
  position(sink, 0, base + depth(sink) / 2);
  for (const {from, route} of results) {
    const x = from === remote ? 0 : from === report.to ? step : -step;
    position(from, x, row);
    const lead = leads.find(e => e.to === from);
    if (lead) {
      position(lead.from, x, top + head + depth(lead.from) / 2);
      connect(lead.route, point(x, top + head + depth(lead.from)), point(x, row - depth(from) / 2));
    }
    const start = row + depth(from) / 2, p = point(x, start), q = point(0, base);
    route.points = x ? [p, point(x, base - 26), point(0, base - 26), q] : [p, q];
    route.changed = true;
    route.label?.setAttribute('transform', anchor(x + (x > 0 ? -5 : 5), (start + base - 26) / 2));
  }
  return true;
}
