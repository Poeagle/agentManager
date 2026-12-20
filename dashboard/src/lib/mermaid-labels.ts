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
  // Include the background even when the browser underestimates the text
  // while loading a fallback font or laying out a hidden conversation.
  const background = group.querySelector<SVGRectElement>('g.label rect.background');
  const width = Math.max(bounds.width, background?.width.baseVal.value ?? 0);
  const height = Math.max(bounds.height, background?.height.baseVal.value ?? 0);
  const box = {
    x: x + bounds.x - (width - bounds.width) / 2,
    y: y + bounds.y - (height - bounds.height) / 2,
    width, height,
  };
  return { group, x, y, box };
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
  let distance = 12;
  for (const line of route) {
    const delta = line.width < 0.1 && y > line.y && y < line.y + line.height ? Math.abs(line.x - x)
      : line.height < 0.1 && x > line.x && x < line.x + line.width ? Math.abs(line.y - y) : Infinity;
    if (delta < distance) {
      distance = delta;
      closest = line;
    }
  }
  return closest;
}

function candidates(box: Box, line: Box) {
  const vertical = line.width < 0.1;
  const along = vertical ? 'y' : 'x';
  const across = vertical ? 'x' : 'y';
  const span = vertical ? 'height' : 'width';
  const size = vertical ? box.width : box.height;
  const center = box[along] + box[span] / 2;
  const start = line[along] + gap;
  const end = line[along] + line[span] - gap;
  // Try the closest positions first, including space just inside each bend.
  const positions = [center];
  for (let step = 1; step <= 4; step++) {
    const distance = step * (box[span] + gap) / 2;
    if (center - distance > start) positions.push(center - distance);
    if (center + distance < end) positions.push(center + distance);
  }
  if (start < end) positions.push(start, end);
  return positions.flatMap(position => [line[across] + gap, line[across] - gap - size].map(side => ({
    ...box, [along]: position - box[span] / 2, [across]: side,
  })));
}

export function offsetFlowchartLabels(root: SVGSVGElement, viewBox: number[]) {
  let moved = false;
  const blocked = { count: 0, width: 0 };
  for (const layer of root.querySelectorAll('g.edgeLabels')) {
    // Each subgraph has its own coordinate system. Reserve even the original
    // label boxes so a later label can always keep Mermaid's inline placement.
    const labels = [...layer.querySelectorAll<SVGGElement>(':scope > g.edgeLabel[transform]')].map(measure);
    const parent = layer.parentElement!;
    const clusters = parent.querySelectorAll<SVGGElement>(':scope > g.clusters > g.cluster:not([transform])');
    if (!labels.length && !clusters.length) continue;
    const routes = new Map([...parent.querySelectorAll(':scope > g.edgePaths > path.flowchart-link[data-points]')]
      .map(path => [path.getAttribute('data-id'), segments(JSON.parse(atob(path.getAttribute('data-points')!)))]));
    const nodes = parent.querySelectorAll<SVGGElement>(':scope > g.nodes > g.node[transform]');
    const obstacles = [...nodes].map(node => measure(node).box);
    for (const route of routes.values()) obstacles.push(...route);
    for (const label of labels) obstacles.push(label.box);
    // If an incoming line cuts through a heading, align sibling titles
    // on the same clear side of their frames when possible.
    const headings = [...clusters].flatMap(cluster => {
      const title = cluster.querySelector<SVGGElement>(':scope > .cluster-label[transform]');
      const frame = cluster.querySelector<SVGRectElement>(':scope > rect')?.getBBox();
      if (!title || !frame || title.transform.baseVal.numberOfItems !== 1) return [];
      const { x, y, box } = measure(title);
      const left = frame.x + 12;
      const right = frame.x + frame.width - 12 - box.width;
      const free = (x: number) => !obstacles.some(other => intersects({ ...box, x }, other));
      const slots = left <= right ? [left, right].map(pos => free(pos) ? pos : undefined) : [];
      return [{ title, x, y, box, slots, blocked: !free(box.x) }];
    });
    const side = headings.some(h => h.blocked) ? [0, 1].find(i => headings.every(h => h.slots[i] !== undefined)) : undefined;
    for (const { title, x, y, box, slots, blocked } of headings) {
      const target = side !== undefined ? slots[side] : blocked ? slots[0] ?? slots[1] : undefined;
      if (target !== undefined) {
        title.setAttribute('transform', 'translate(' + (x + target - box.x) + ',' + y + ')');
        box.x = target;
      }
      obstacles.push(box);
    }
    // Free up the preferred side of adjacent labels first.
    labels.sort((a, b) => b.x + b.y - a.x - a.y);
    // A reserved inline label may vacate a safe spot later in the pass.
    // Retry only blocked labels, once, after all other placements settle.
    let pending = labels;
    for (let pass = 0; pass < 2 && pending.length; pass++) {
      pending = pending.filter(({ group, box, x, y }) => {
        const route = routes.get(group.querySelector('g.label')?.getAttribute('data-id') ?? null);
        const line = route && anchorSegment(route, x, y);
        if (!line) return false;
        const target = candidates(box, line).find(candidate =>
          !obstacles.some(other => other !== box && intersects(candidate, other)));
        if (!target) return true;
        group.setAttribute('transform', `translate(${x + target.x - box.x}, ${y + target.y - box.y})`);
        // Inline labels need an opaque backing. Once the text has its
        // own clearance, leave the canvas visible in either theme.
        group.querySelector('rect.background')?.remove();
        Object.assign(box, target);
        moved = true;
        return false;
      });
    }
    blocked.count += pending.length;
    for (const { box } of pending) blocked.width = Math.max(blocked.width, box.width);
  }
  if (!moved) return blocked;
  const bounds = root.getBBox();
  for (const [i, origin, size] of [[0, bounds.x, bounds.width], [1, bounds.y, bounds.height]]) {
    const end = Math.max(viewBox[i] + viewBox[i + 2], origin + size + gap);
    viewBox[i] = Math.min(viewBox[i], origin - gap);
    viewBox[i + 2] = end - viewBox[i];
  }
  root.setAttribute('viewBox', viewBox.join(' '));
  return blocked;
}
