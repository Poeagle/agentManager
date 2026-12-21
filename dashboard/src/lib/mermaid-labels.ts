type Point = { x: number; y: number };
type Box = Point & { width: number; height: number };

const gap = 5;
const clearance = 3;

export function intersects(a: Box, b: Box) {
  return a.x < b.x + b.width + clearance && b.x < a.x + a.width + clearance
    && a.y < b.y + b.height + clearance && b.y < a.y + a.height + clearance;
}

export function measure(group: SVGGElement) {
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

export function segments(points: Point[]) {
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
function anchorSegment(route: Box[], x: number, y: number, box: Box) {
  let closest: Box | undefined;
  // Merging a fork can move the line off the anchor yet leave it
  // under the text. Include the full caption when finding that line.
  let distance = Infinity;
  for (const line of route) {
    const delta = line.width < 0.1 && y > line.y && y < line.y + line.height ? Math.abs(line.x - x)
      : line.height < 0.1 && x > line.x && x < line.x + line.width ? Math.abs(line.y - y) : Infinity;
    if (delta < distance && (delta < 12 || intersects(line, box))) {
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
  const sides = [line[across] + gap, line[across] - gap - size];
  if (box[across] + size / 2 < line[across] - 2) sides.reverse();
  return positions.flatMap(position => sides.map(side => ({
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
    const routes = new Map([...parent.querySelectorAll(':scope > g.edgePaths > path:is(.flowchart-link,.transition)[data-points]')]
      .map(path => [path.getAttribute('data-id'), segments(JSON.parse(atob(path.getAttribute('data-points')!)))]));
    const nodes = parent.querySelectorAll<SVGGElement>(':scope > g.nodes > g.node[transform]');
    const obstacles = [...nodes].map(node => measure(node).box);
    for (const route of routes.values()) obstacles.push(...route);
    for (const label of labels) obstacles.push(label.box);
    // If an incoming line cuts through a heading, align sibling titles
    // on the same clear side of their frames when possible.
    const frames = [...clusters].flatMap(cluster => [...cluster.querySelectorAll<SVGRectElement>(':scope > rect')]);
    const expand = (rect: SVGRectElement, left: number, right: number, ignore?: Box) => {
      const { x, y, width, height } = rect.getBBox();
      const widened = { x: x - left, y, width: width + left + right, height };
      if (frames.some(other => other !== rect && intersects(other.getBBox(), widened))) return false;
      for (const strip of [{ x: x - left, y, width: left, height }, { x: x + width, y, width: right, height }]) {
        if (strip.width && obstacles.some(other => other !== ignore && intersects(strip, other))) return false;
      }
      rect.setAttribute('x', String(widened.x));
      rect.setAttribute('width', String(widened.width));
      moved = true;
      return true;
    };
    const headings = [...clusters].flatMap(cluster => {
      const title = cluster.querySelector<SVGGElement>(':scope > .cluster-label[transform]');
      const rect = cluster.querySelector<SVGRectElement>(':scope > rect');
      const frame = rect?.getBBox();
      if (!title || !rect || !frame || title.transform.baseVal.numberOfItems !== 1) return [];
      const { x, y, box } = measure(title);
      const free = (x: number) => !obstacles.some(other => intersects({ ...box, x }, other));
      const positions = (extra: number) => {
        const left = frame.x + 12 - extra;
        const right = frame.x + frame.width - 12 - box.width + extra;
        if (left > right) return [];
        // Search the actual gaps between incoming lines, including when
        // the outermost inlets block both margins.
        const gaps = [left, right];
        for (const other of obstacles) {
          if (other.y > box.y + box.height + gap || other.y + other.height < box.y - gap) continue;
          gaps.push(other.x + other.width + gap, other.x - box.width - gap);
        }
        const available = gaps.filter(pos => pos >= left && pos <= right && free(pos));
        return available.length ? [Math.min(...available), Math.max(...available)] : [];
      };
      let slots = positions(0);
      // A single central inlet can leave neither half wide enough for
      // the title. Grow only this frame into unused space before relayout.
      if (!free(box.x) && !slots.length) {
        const extra = Math.ceil(box.width + 22 - frame.width / 2);
        const wider = positions(extra);
        if (extra > 0 && wider.length && expand(rect, extra, extra)) slots = wider;
      }
      return [{ title, x, y, box, slots, blocked: !free(box.x) }];
    });
    const side = headings.some(h => h.blocked) ? [0, 1].find(i => headings.every(h => h.slots[i] !== undefined)) : undefined;
    for (const { title, x, y, box, slots, blocked: obstructed } of headings) {
      const target = side !== undefined ? slots[side] : obstructed ? slots[0] ?? slots[1] : undefined;
      if (target !== undefined) {
        title.setAttribute('transform', 'translate(' + (x + target - box.x) + ',' + y + ')');
        box.x = target;
      } else if (obstructed) {
        blocked.count++;
        blocked.width = Math.max(blocked.width, box.width);
      }
      obstacles.push(box);
    }
    // Keep captions off the border. On the retry pass an isolated frame
    // can give a vertical line more room for its label on either side.
    const fitsFrame = (candidate: Box, line: Box, original: Box, retry: boolean) => {
      for (const rect of frames) {
        const frame = rect.getBBox();
        if (!intersects(candidate, frame)) continue;
        if (candidate.y < frame.y + clearance || candidate.y + candidate.height > frame.y + frame.height - clearance) return false;
        const left = frame.x - candidate.x, right = candidate.x + candidate.width - frame.x - frame.width;
        if (left <= -clearance && right <= -clearance) continue;
        return retry && line.width < 0.1 && line.x > frame.x && line.x < frame.x + frame.width
          && expand(rect, Math.max(0, left + 10), Math.max(0, right + 10), original);
      }
      return true;
    };
    // Free up the preferred side of adjacent labels first.
    labels.sort((a, b) => b.x + b.y - a.x - a.y);
    // A reserved inline label may vacate a safe spot later in the pass.
    // Retry only blocked labels, once, after all other placements settle.
    let pending = labels;
    for (let pass = 0; pass < 2 && pending.length; pass++) {
      pending = pending.filter(({ group, box, x, y }) => {
        const route = routes.get(group.querySelector('g.label')?.getAttribute('data-id') ?? null);
        const line = route && anchorSegment(route, x, y, box);
        if (!line) return false;
        const options = candidates(box, line);
        // Keep long labels on the inside of the outermost lanes if possible.
        const outside = (b: Box) => Number(b.x < viewBox[0] || b.x + b.width > viewBox[0] + viewBox[2]);
        if (line.width < 0.1) options.sort((a, b) => outside(a) - outside(b));
        const target = options.find(candidate =>
          !obstacles.some(other => other !== box && intersects(candidate, other))
          && fitsFrame(candidate, line, box, pass > 0));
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
