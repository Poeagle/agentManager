type Point = { x: number; y: number };
type Box = Point & { width: number; height: number };

const gap = 5;
const clearance = 3;

function intersects(a: Box, b: Box) {
  return a.x < b.x + b.width + clearance && b.x < a.x + a.width + clearance
    && a.y < b.y + b.height + clearance && b.y < a.y + a.height + clearance;
}

function measure(group: SVGGElement) {
  const { e: x, f: y } = group.transform.baseVal.getItem(0).matrix;
  const bounds = group.getBBox();
  return { group, x, y, box: { x: x + bounds.x, y: y + bounds.y, width: bounds.width, height: bounds.height } };
}

function segments(points: Point[]) {
  return points.slice(1).map((end, i) => {
    const start = points[i];
    return {
      x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
      width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y),
    };
  });
}

// Neo rounds the bends between straight segments. Only offset a label beside
// the segment at its own anchor, never onto a different branch.
function anchorSegment(route: Box[], x: number, y: number) {
  let closest: Box | undefined;
  let distance = 6;
  for (const line of route) {
    const delta = line.width === 0 && y > line.y && y < line.y + line.height ? Math.abs(line.x - x)
      : line.height === 0 && x > line.x && x < line.x + line.width ? Math.abs(line.y - y) : Infinity;
    if (delta < distance) {
      distance = delta;
      closest = line;
    }
  }
  return closest;
}

function candidates(box: Box, line: Box) {
  const vertical = line.width === 0;
  const along = vertical ? 'y' : 'x';
  const across = vertical ? 'x' : 'y';
  const span = vertical ? 'height' : 'width';
  const size = vertical ? box.width : box.height;
  const center = box[along] + box[span] / 2;
  const start = line[along] + gap;
  const end = line[along] + line[span] - gap;
  // Prefer right/below. If both sides are busy, slide a short distance
  // along the same segment, keeping the label center clear of the bends.
  const positions = [center];
  if (start < end) {
    const limit = Math.min(40, box[span] * 2);
    positions.push(Math.max(start, center - limit), Math.min(end, center + limit));
  }
  return positions.flatMap(position => [line[across] + gap, line[across] - gap - size].map(side => ({
    ...box, [along]: position - box[span] / 2, [across]: side,
  })));
}

export function offsetFlowchartLabels(root: SVGSVGElement, container: HTMLElement, viewBox: number[]) {
  if (!root.querySelector('g.edgeLabels > g.edgeLabel[transform]')) return;
  container.append(root);
  let moved = false;
  for (const layer of root.querySelectorAll('g.edgeLabels')) {
    // Each subgraph has its own coordinate system. Reserve even the original
    // label boxes so a later label can always keep Mermaid's inline placement.
    const labels = [...layer.querySelectorAll<SVGGElement>(':scope > g.edgeLabel[transform]')].map(measure);
    if (!labels.length) continue;
    const parent = layer.parentElement!;
    const routes = new Map([...parent.querySelectorAll(':scope > g.edgePaths > path.flowchart-link[data-points]')]
      .map(path => [path.getAttribute('data-id'), segments(JSON.parse(atob(path.getAttribute('data-points')!)))]));
    const nodes = parent.querySelectorAll<SVGGElement>(':scope > g.nodes > g.node[transform]');
    const obstacles = [...nodes].map(node => measure(node).box);
    for (const route of routes.values()) obstacles.push(...route);
    for (const label of labels) obstacles.push(label.box);
    // Free up the preferred side of adjacent labels first.
    labels.sort((a, b) => b.x + b.y - a.x - a.y);
    for (const { group, box, x, y } of labels) {
      const route = routes.get(group.querySelector('g.label')?.getAttribute('data-id') ?? null);
      const line = route && anchorSegment(route, x, y);
      if (!line) continue;
      const target = candidates(box, line).find(candidate =>
        !obstacles.some(other => other !== box && intersects(candidate, other)));
      if (!target) continue;
      group.setAttribute('transform', `translate(${x + target.x - box.x}, ${y + target.y - box.y})`);
      Object.assign(box, target);
      moved = true;
    }
  }
  if (!moved) return;
  const bounds = root.getBBox();
  for (const [i, origin, size] of [[0, bounds.x, bounds.width], [1, bounds.y, bounds.height]]) {
    const end = Math.max(viewBox[i] + viewBox[i + 2], origin + size + gap);
    viewBox[i] = Math.min(viewBox[i], origin - gap);
    viewBox[i + 2] = end - viewBox[i];
  }
  root.setAttribute('viewBox', viewBox.join(' '));
}
