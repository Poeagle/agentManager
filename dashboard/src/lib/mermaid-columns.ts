import { hierarchy, tree } from 'd3-hierarchy';

type Size = {depth: number; span: number};

// Work in downstream (u) and transverse (v) coordinates. Only an edge
// back to an active ancestor closes a loop. For a cycle without an entry,
// start in declaration order and still require one connected traversal.
export function planColumns<T extends Size, E extends {from: T; to: T}>(
  cards: T[], edges: E[], horizontal: boolean, labelDepth: (edge: E) => number,
) {
  const roots = cards.filter(c => !edges.some(e => e.to === c));
  if (!cards.length || roots.length > 1) return;
  const start = roots[0] ?? cards[0];
  const visited = new Set<T>(), active = new Set<T>();
  const returns = new Set<E>();
  const children = new Map<T, T[]>();
  const inputs = new Map<T, number>();
  const gaps = new Map<T, number>();
  function visit(c: T) {
    visited.add(c);
    active.add(c);
    const next: T[] = [];
    children.set(c, next);
    for (const edge of edges) {
      if (edge.from !== c) continue;
      const child = edge.to;
      if (active.has(child)) {
        returns.add(edge);
        continue;
      }
      next.push(child);
      const caption = labelDepth(edge);
      if (caption) gaps.set(child, Math.max(gaps.get(child) ?? 0, caption + 48));
      inputs.set(child, (inputs.get(child) ?? 0) + 1);
      if (!visited.has(child)) visit(child);
    }
    active.delete(c);
  }
  visit(start);
  if (visited.size !== cards.length) return;

  // A fork may have both terminal arms and arms that meet again. Only
  // resume at a join if all its inputs have been accounted for here.
  const joins = new Set(cards.filter(c => (inputs.get(c) ?? 0) > 1));
  const anchors = new Map<T, T>();
  const rows: T[][] = [];
  const positions = new Map<T, {u: number; v: number; span: number}>();
  const corridors = new Map<E, T[]>();
  const clearance = new Map<T, number>();
  type Column = {chain: T[]; next?: T; end: number};
  function column(first: T, rank: number): Column | undefined {
    const chain: T[] = [];
    const begin = positions.size;
    let c: T | undefined = first;
    while (c) {
      if (positions.has(c)) return;
      positions.set(c, {u: 0, v: 0, span: c.span});
      chain.push(c);
      (rows[rank++] ??= []).push(c);
      const next: T[] = children.get(c)!;
      if (next.length <= 1) {
        c = next[0];
        if (!c || joins.has(c)) break;
        continue;
      }
      const branches: Column[] = [];
      for (const child of next) {
        if (joins.has(child)) return;
        const branch = column(child, rank);
        if (!branch) return;
        branches.push(branch);
      }
      const continuing = branches.filter(b => b.next);
      const join = continuing[0]?.next;
      if (join) {
        if (continuing.length !== inputs.get(join) || continuing.some(b => b.next !== join)) return;
        anchors.set(join, c);
      }
      uniformWidth(branches.flatMap(b => b.chain));
      rank = Math.max(...branches.map(b => b.end));
      c = join;
    }
    // A return belongs to its enclosing column, including any nested
    // forks it spans. Never share a side port between separate loops.
    const members = [...positions.keys()].slice(begin);
    const ports = new Set<T>();
    for (const e of returns) {
      if (!chain.includes(e.from)) continue;
      if (chain.indexOf(e.to) < 0 || chain.indexOf(e.to) >= chain.indexOf(e.from)
        || ports.has(e.from) || ports.has(e.to)) return;
      ports.add(e.from);
      ports.add(e.to);
      const path = members.slice(members.indexOf(e.to), members.indexOf(e.from) + 1);
      corridors.set(e, path);
      for (const node of chain) if (path.includes(node)) clearance.set(node, 68);
    }
    return {chain, next: c, end: rank};
  }
  function uniformWidth(group: T[]) {
    if (horizontal) return;
    const span = Math.max(...group.map(c => c.span));
    for (const c of group) positions.get(c)!.span = span;
  }
  const root = column(start, 0);
  if (!root || root.next || positions.size !== cards.length ||
      (!returns.size && rows.every(row => row.length === 1))) return;
  uniformWidth(root.chain);

  // Split at joins so each D3 tree has exactly one parent per node.
  const at = (c: T) => positions.get(c)!;
  const layout = tree<T>().nodeSize([1, 1]).separation((a, b) =>
    (at(a.data).span + at(b.data).span) / 2 + Math.max(24, clearance.get(a.data) ?? 0, clearance.get(b.data) ?? 0));
  let u = 0;
  for (const [i, row] of rows.entries()) {
    const depth = Math.max(...row.map(c => c.depth));
    if (i) {
      const junction = row.some(c => joins.has(c)) || rows[i-1].some(c => children.get(c)!.length > 1);
      u += Math.max(junction ? 48 : 36, ...row.map(c => gaps.get(c) ?? 0));
    }
    for (const card of row) {
      at(card).u = u + depth / 2;
      const anchor = anchors.get(card);
      if (card !== start && !anchor) continue;
      const subtree = hierarchy(card, c => children.get(c)!.filter(child => !joins.has(child)));
      for (const node of layout(subtree)) at(node.data).v = (anchor ? at(anchor).v : 0) + node.x;
    }
    u += depth;
  }
  // Allocate inner returns first. Disjoint intervals may reuse a lane.
  const lanes = new Map<E, number>();
  for (const [edge, path] of [...corridors].sort((a,b) => a[1].length - b[1].length)) {
    let lane = Math.max(...path.map(c => at(c).v + at(c).span / 2)) + 36;
    for (const [other, offset] of lanes) {
      if (path.includes(other.from) && path.includes(other.to)) lane = Math.max(lane, offset + 28);
      else if (path.includes(other.from) || path.includes(other.to)) return;
    }
    lanes.set(edge, lane);
  }
  return {positions, joins, lanes};
}
