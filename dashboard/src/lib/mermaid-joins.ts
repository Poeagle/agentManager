type Point = { x: number; y: number };
type Route = { path: SVGPathElement; points: Point[] };

function plainArrow({ path, points }: Route, labelled: Set<string | null>) {
  // Neo uses a length-dependent dash pattern even on solid lines. Only replace
  // its default stroke, leaving linkStyle, animation and special markers alone.
  return (points.length === 2 || points.length === 4)
    && !labelled.has(path.getAttribute('data-id'))
    && !path.hasAttribute('marker-start')
    && path.getAttribute('marker-end')?.endsWith('_flowchart-v2-pointEnd-margin)')
    && [...path.classList].every(name => ['flowchart-link', 'edge-thickness-normal', 'edge-pattern-solid'].includes(name))
    && /^stroke-dasharray: 0 0 [\d.]+ 4; stroke-dashoffset: 0;+$/.test(path.getAttribute('style') ?? '');
}

function joinSide(routes: Route[], labelled: Set<string | null>, horizontal: boolean, direction: number,
  face: number, center: number, halfSpan: number) {
  const along = horizontal ? 'x' : 'y';
  const across = horizontal ? 'y' : 'x';
  const inputs = routes.filter(({ points }) => {
    const end = points.at(-1), prev = points.at(-2);
    return end && prev && Math.abs(end[along] - face) < 0.1 && Math.abs(end[across] - center) < halfSpan
      && end[across] === prev[across] && direction * (end[along] - prev[along]) > 0;
  });
  if (inputs.length < 2 || !inputs.every(route => plainArrow(route, labelled))) return;

  const coord = (u: number, v: number) => horizontal ? `${u},${v}` : `${v},${u}`;
  const branches = inputs.map(({ path, points }) => ({ path, start: points[0][along], offset: points[0][across] }))
    .sort((a, b) => a.offset - b.offset);
  const first = branches[0], last = branches[branches.length - 1];
  const gap = direction * (face - first.start);
  // Only reroute adjacent, aligned inputs straddling the box center. Longer
  // detours may route around another node or a label.
  if (gap < 36 || gap > 60 || first.offset >= center - 7 || last.offset <= center + 7
    || branches.some(({ start, offset }, i) => Math.abs(start - first.start) > 0.1
      || (i > 0 && offset - branches[i - 1].offset < 14))) return;

  // A crossing line would look like another input once the branches join.
  const inside = (p: Point) => direction * (p[along] - first.start) >= -0.1
    && direction * (face - p[along]) >= -0.1
    && p[across] >= first.offset && p[across] <= last.offset;
  if (routes.some(route => !inputs.includes(route) && route.points.some(inside))) return;

  // Leave a visible shaft before the arrowhead at small scales.
  const rail = first.start + direction * gap * 0.42;
  for (const branch of branches) {
    const { path, start, offset } = branch;
    let d = 'M' + coord(start, offset);
    if (branch === first || branch === last) {
      const bend = branch === first ? 7 : -7;
      d += 'L' + coord(rail - direction * 7, offset)
        + 'Q' + coord(rail, offset) + ' ' + coord(rail, offset + bend)
        + 'L' + coord(rail, center);
    } else {
      d += 'L' + coord(rail, offset);
    }
    // The two outer branches form a single continuous spine. Keep Mermaid's
    // four-unit clearance from the box and its original theme-aware marker.
    if (branch === first) d += 'L' + coord(face - direction * 4, center);
    else path.removeAttribute('marker-end');
    path.setAttribute('d', d);
    // Stop the stroke inside the marker so its point stays sharp.
    if (branch === first) path.style.strokeDasharray = `0 0 ${path.getTotalLength() - 4} 4`;
    else path.style.removeProperty('stroke-dasharray');
    path.removeAttribute('data-points');
  }
}

export function joinFlowchartArrows(root: SVGSVGElement) {
  const labelled = new Set([...root.querySelectorAll('g.edgeLabel g.label[data-id]')]
    .map(label => label.getAttribute('data-id')));
  // Use the actual rectangle boundary in the same coordinate space. Edge IDs
  // may be user-defined, and nearby boxes can have identical port coordinates.
  for (const layer of root.querySelectorAll('g.edgePaths')) {
    const paths = layer.querySelectorAll<SVGPathElement>('path.flowchart-link[data-points][data-look="neo"]');
    if (paths.length < 2) continue;
    const routes: Route[] = [...paths].map(path => ({
      path, points: JSON.parse(atob(path.getAttribute('data-points')!)),
    }));
    const boxes = layer.parentElement!.querySelectorAll<SVGRectElement>(':scope > g.nodes > g.node > rect.basic.label-container');
    for (const box of boxes) {
      const node = box.parentNode as SVGGElement;
      if (node.transform.baseVal.numberOfItems !== 1 || box.hasAttribute('transform')) continue;
      const { e: x, f: y } = node.transform.baseVal.getItem(0).matrix;
      const w = box.width.baseVal.value / 2, h = box.height.baseVal.value / 2;
      for (const direction of [1, -1]) {
        joinSide(routes, labelled, true, direction, x - direction * w, y, h);
        joinSide(routes, labelled, false, direction, y - direction * h, x, w);
      }
    }
  }
}
