import type { Point } from './mermaid-joins';
import { measure } from './mermaid-labels';

type Box = Point & {width: number; height: number};

// Clip a segment to the interior. Contact at the attachment point is legal,
// even for diagonal paths whose bounding box covers unrelated nodes.
function cuts(a: Point, b: Point, box: Box) {
  let lo = 0, hi = 1;
  for (const axis of ['x', 'y'] as const) {
    const start = box[axis] + 1, end = box[axis] + (axis === 'x' ? box.width : box.height) - 1;
    const delta = b[axis] - a[axis];
    if (Math.abs(delta) < 0.01) {
      if (a[axis] <= start || a[axis] >= end) return false;
      continue;
    }
    const p = (start - a[axis]) / delta, q = (end - a[axis]) / delta;
    lo = Math.max(lo, Math.min(p, q));
    hi = Math.min(hi, Math.max(p, q));
  }
  return hi > lo;
}

// Evaluate the rendered geometry, after branch sharing and label offsets.
// Scope every comparison to a single coordinate system. Bound the pairwise
// checks even on diagrams with hundreds of long, deeply nested paths.
export function flowchartQuality(root: SVGSVGElement) {
  let collisions = 0, crowded = 0, crossings = 0, turns = 0, excess = 0, length = 0;
  let opposed = 0;
  let budget = 750_000;
  const paths = root.querySelectorAll('path.flowchart-link');
  if (!paths.length || paths.length > 100 || root.querySelectorAll('g.node').length > 120) return;
  for (const layer of root.querySelectorAll('g.edgePaths')) {
    const parent = layer.parentElement!;
    const boxes = [...parent.querySelectorAll<SVGGElement>(
      ':scope > .nodes > .node[transform]:has(> rect.basic, > path.outer-path), ' +
      ':scope > .clusters > .cluster:not([transform]) > .cluster-label[transform], ' +
      ':scope > .edgeLabels > .edgeLabel[transform]')].map(g => measure(g).box);
    for (const [i, a] of boxes.entries()) {
      for (let j = 0; j < i; j++) {
        if (--budget < 0) return;
        const b = boxes[j];
        if (a.x + 1 < b.x + b.width && b.x + 1 < a.x + a.width &&
          a.y + 1 < b.y + b.height && b.y + 1 < a.y + a.height) collisions++;
      }
    }
    const tips: Point[] = [], starts: Point[] = [];
    const runs: {a: Point; b: Point}[] = [];
    for (const path of layer.querySelectorAll(':scope > path.flowchart-link[data-points]')) {
      const points: Point[] = JSON.parse(atob(path.getAttribute('data-points')!));
      if (points.length && !path.hasAttribute('data-shared-base')) starts.push(points[0]);
      // Nearby arrowheads on the same face can be harder to follow
      // than a shared inlet with a bend on each labelled branch.
      if (path.hasAttribute('marker-end') && points.length) {
        const end = points.at(-1)!;
        for (const tip of tips) {
          const dx = Math.abs(tip.x - end.x), dy = Math.abs(tip.y - end.y);
          if (Math.min(dx, dy) < 0.1 && Math.max(dx, dy) < 36) crowded++;
        }
        tips.push(end);
      }
      let bends = 0;
      for (let i = 1; i < points.length; i++) {
        const a = points[i-1], b = points[i], c = points[i+1];
        const dx = b.x - a.x, dy = b.y - a.y;
        if (c && Math.abs(dx * (c.y - b.y) - dy * (c.x - b.x)) > 0.1) bends++;
        length += Math.hypot(dx, dy);
        budget -= boxes.length + runs.length;
        if (budget < 0) return;
        if (boxes.some(box => cuts(a, b, box))) collisions++;
        for (const {a:p, b:q} of runs) {
          // Endpoints are forks and joins, not through crossings.
          const u = q.x - p.x, v = q.y - p.y, det = dx * v - dy * u;
          if (Math.abs(det) < 0.01) continue;
          const t = ((p.x - a.x) * v - (p.y - a.y) * u) / det;
          const s = ((p.x - a.x) * dy - (p.y - a.y) * dx) / det;
          if (t > 0.001 && t < 0.999 && s > 0.001 && s < 0.999) crossings++;
        }
        runs.push({a,b});
      }
      turns += bends;
      excess += Math.max(0, bends - 2);
    }
    // An exit within one arrowhead of an inlet reads as a junction even
    // without a crossing. Shared branch bases are not card exits.
    for (const tip of tips) {
      if (starts.some(p => Math.hypot(p.x - tip.x, p.y - tip.y) < 12)) opposed++;
    }
  }
  // Prefer fewer intersections and detours. Minor length differences alone
  // should never trigger another render or displace the original layout.
  return {collisions, crossings, opposed, crowded, excess, turns, length, retry: !!(collisions || crossings || opposed || excess)};
}

type Quality = NonNullable<ReturnType<typeof flowchartQuality>>;

// Compare only equally safe candidates. Neither line length nor a simpler
// port layout can buy an extra crossing. For ties, retain the existing
// trade-off between crowded arrowheads, repeated bends and ordinary turns.
export function clearer(candidate: Quality, best: Quality) {
  if (candidate.crossings !== best.crossings) return candidate.crossings < best.crossings;
  if (candidate.opposed !== best.opposed) return candidate.opposed < best.opposed;
  const complexity = (q: Quality) => 5 * q.crowded + 4 * q.excess + q.turns;
  const difference = complexity(candidate) - complexity(best);
  return difference ? difference < 0 : candidate.length + 1 < best.length;
}
