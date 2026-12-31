import type { FlowTrace } from './mermaid-trace';
import { chartTheme } from './mermaid-charts';

// Colour only unambiguous structural roles, never guessed from label text.
// Keep explicit Mermaid styles, special shapes and ambiguous endpoints intact.
export function styleFlowRoles(svg: SVGSVGElement, graph: Omit<FlowTrace, 'svg'>, dark: boolean) {
  if (graph.nodes.length < 3) return;
  const neighbors = new Map(graph.nodes.map(node => [node.id, {incoming: new Set<string>(), outgoing: new Set<string>()}]));
  const ambiguous = new Set<string>();
  for (const {from, to, relation} of graph.links) {
    neighbors.get(from)?.outgoing.add(to);
    neighbors.get(to)?.incoming.add(from);
    if (relation !== '单向') {
      ambiguous.add(from);
      ambiguous.add(to);
    }
  }
  // A solid / dotted fork is an explicit visual distinction in the source.
  // Match the single solid branch to its hub without inferring a business role.
  const paths = new Map([...svg.querySelectorAll<SVGPathElement>('path.flowchart-link[data-id]')]
    .map(path => [path.dataset.id, path]));
  const entries = graph.nodes.filter(n => !ambiguous.has(n.id) && !neighbors.get(n.id)?.incoming.size);
  const grouped = !!svg.querySelector('g.cluster');
  const palette = dark ? {
    entry: ['#e9e3d8','#e9e3d8','#292724'],
    hub: ['#4d3024','#ae7154','#ffc59e'],
    exit: ['#223c37','#507c71','#b7e2d3'],
  } : {
    entry: ['#343935','#343935','#fffefa'],
    hub: ['#f9e8dc','#db9874','#8b391b'],
    exit: ['#e8f1ed','#adcac0','#27594d'],
  };
  for (const node of graph.nodes) {
    const group = svg.getElementById(node.svgId);
    if (ambiguous.has(node.id) || !group?.matches('g.node.default[data-look="neo"]')) continue;
    if ([...group.classList].some(name => name !== 'node' && name !== 'default')) continue;
    const box = group.querySelector<SVGRectElement>(':scope > rect.basic.label-container');
    const label = group.querySelector<SVGTextElement>('.label text');
    if (!box || !label || box.style.fill || box.style.stroke || label.style.fill) continue;
    const link = neighbors.get(node.id)!;
    let role: keyof typeof palette;
    if (!grouped && entries.length === 1 && entries[0] === node) role = 'entry';
    else if (!grouped && !link.outgoing.size) role = 'exit';
    else if (link.incoming.size && link.outgoing.size && link.incoming.size + link.outgoing.size > 2) role = 'hub';
    else continue;
    const [fill, stroke, ink] = palette[role];
    box.style.fill = fill;
    box.style.stroke = stroke;
    label.style.fill = ink;
    if (role !== 'hub' || link.outgoing.size !== 2) continue;
    const branches = graph.links.filter(edge => edge.from === node.id).map(edge => paths.get(edge.id));
    if (branches.length !== 2 || !branches.every(path => path?.classList.contains('edge-thickness-normal') && !path.style.stroke)) continue;
    const solid = branches.find(path => path?.classList.contains('edge-pattern-solid'));
    const dotted = branches.find(path => path?.classList.contains('edge-pattern-dotted'));
    if (!solid || !dotted) continue;
    solid.classList.add('primary-branch');
    for (const caption of svg.querySelectorAll<SVGGElement>('g.edgeLabel g.label[data-id]')) {
      if (caption.dataset.id === solid.dataset.id) caption.classList.add('primary-branch');
    }
  }
}

const flowNodeWeight = 415;
export function flowTypography(width: number) {
  return width < 650 ? {size: 17, weight: 600, compact: true} : {size: 14, weight: flowNodeWeight, compact: false};
}

// Standalone SVGs often resolve 415 to the same local face as 400. A fine
// stroke in the final label color adds a little ink without changing advances.
export function strengthenFlowLabels(svg: SVGSVGElement) {
  const spans = svg.querySelectorAll<SVGTSpanElement>('.node .label tspan[font-weight="normal"]');
  const labels = Array.from(spans, span => {
    const {fontWeight, fill, stroke} = getComputedStyle(span);
    return {span, fontWeight, fill, stroke};
  });
  for (const {span, fontWeight, fill, stroke} of labels) {
    if (fontWeight !== String(flowNodeWeight) || stroke !== 'none' || !fill.startsWith('rgb')) continue;
    span.style.stroke = fill;
    span.style.strokeWidth = '0.05px';
    span.style.strokeLinejoin = 'round';
  }
}

// Apply these rules during layout so label measurements match the exported SVG.
export function flowchartStyles(dark: boolean, font: ReturnType<typeof flowTypography>) {
  const ink = dark ? '#f4efe5' : '#232421';
  const wire = dark ? '#a8a9a6' : '#777975';
  const accent = dark ? '#ffad70' : '#b64b06';
  return `
    .cluster[data-look="neo"] > rect {
      fill: ${dark ? '#35312b' : '#f4f3ef'};
      stroke: ${dark ? '#514b42' : '#e6e4dd'};
      filter: none;
    }
    .cluster[data-look="neo"] > rect[data-alternate] {
      fill: ${dark ? '#484238' : '#faf9f5'};
      stroke: ${dark ? '#686052' : '#d0c9bd'};
    }
    .cluster .cluster-label text { fill: ${ink}; }
    .node.default[data-look="neo"] > .label-container {
      fill: ${dark ? '#24231f' : '#ffffff'};
      stroke: ${dark ? '#83796b' : '#d5d4ce'};
      stroke-width: 1px;
      filter: none;
    }
    .node.highlight[data-look="neo"] > .label-container {
      fill: ${dark ? '#4a2c1c' : '#ffeadb'};
      stroke: ${accent};
      stroke-width: 2.5px;
    }
    .node.default .label text { fill: ${ink}; }
    .node.highlight .label text { fill: ${accent}; }
    .node.default .label tspan[font-weight="normal"], .node.highlight .label tspan[font-weight="normal"] { font-weight: ${font.weight}; }
    .cluster-label tspan[font-weight="normal"] { font-weight: ${font.compact ? 700 : 600}; }
    ${font.compact ? `
      .node .label text, .cluster-label text { font-size: ${font.size}px; }
      .node .label tspan[font-weight="normal"] { font-weight: ${font.weight}; }
      .edgeLabel .label text { font-size: 15px; }
      .edgeLabel .label tspan[font-weight="normal"] { font-weight: 500; }` : ''}
    .edgeLabel .label text { fill: ${dark ? '#d2cbc0' : '#60615c'}; }
    .flowchart-link { stroke: ${wire}; }
    .flowchart-link.edge-thickness-normal:not(.edge-thickness-invisible, .edge-thickness-thick) { stroke-width: 1.2px; }
    .flowchart-link.edge-thickness-thick { stroke: ${accent}; stroke-width: 2.5px; }
    .flowchart-link.edge-pattern-dotted { stroke-dasharray: 4 4; }
    .flowchart-link.edge-thickness-normal.primary-branch { stroke: ${accent}; stroke-width: 1.8px; }
    .edgeLabel .label.primary-branch text { fill: ${accent}; }
    .marker.flowchart-v2 { stroke: ${wire}; fill: ${wire}; }
    .marker.flowchart-v2.emphasis { stroke: ${accent}; fill: ${accent}; }`;
}

// ELK emits nested groups as siblings. Measure the painted frames together
// so translated groups use the same coordinates, even when zoomed.
export function shadeFlowchartGroups(svg: SVGSVGElement) {
  const rects = svg.querySelectorAll<SVGRectElement>('g.cluster[data-look="neo"] > rect');
  if (rects.length < 2) return;
  const frames = [...rects].map(rect => rect.getBoundingClientRect());
  frames.forEach((box, index) => {
    let depth = 0;
    for (const outer of frames) {
      if (outer.left < box.left && outer.top < box.top
        && outer.right > box.right && outer.bottom > box.bottom) depth++;
    }
    if (depth % 2) rects[index].setAttribute('data-alternate', '');
  });
}

// Mermaid shares marker definitions. Clone the arrowhead for emphasized paths.
export function emphasizeFlowchartArrows(svg: SVGSVGElement) {
  for (const edge of svg.querySelectorAll<SVGPathElement>('path.flowchart-link:is(.edge-thickness-thick, .primary-branch)')) {
    if (edge.style.stroke) continue;
    for (const attr of ['marker-start', 'marker-end']) {
      const id = edge.getAttribute(attr)?.match(/^url\(#(.+)\)$/)?.[1];
      if (!id) continue;
      const marker = svg.getElementById(id);
      if (marker?.localName !== 'marker') continue;
      const emphasisId = `${id}-emphasis`;
      if (!svg.getElementById(emphasisId)) {
        const copy = marker.cloneNode(true) as SVGMarkerElement;
        copy.id = emphasisId;
        copy.classList.add('emphasis');
        marker.after(copy);
      }
      edge.setAttribute(attr, `url(#${emphasisId})`);
    }
  }
}

// SVGs are opened as standalone images and files. Keep theme overrides in the
// SVG, scoped to the diagram type (e.g. "task" means different things in Gantt and journey).
export function styleDiagram(svg: SVGSVGElement, type: string, container: HTMLElement, box: number[], dark: boolean) {
  const { ink, muted, border, series, panel, rule, paper } = chartTheme(dark);
  const all = (selector: string) => svg.querySelectorAll<SVGElement>(selector);
  function paint(selector: string, fill: string, stroke?: string) {
    for (const item of all(selector)) {
      item.style.fill = fill;
      if (stroke) item.style.stroke = stroke;
    }
  }
  // The same standalone SVG is used for zoom, node tracing and downloads.
  svg.style.backgroundColor = paper;
  switch (type) {
    case 'wardley':
      paint('.wardley-node-label[fill="#000"]', ink);
      paint('line[stroke-dasharray]', 'none', border);
      break;
    case 'cynefin':
      // The native domain boundaries run directly beneath the central caption.
      for (const center of all('.cynefinConfusion')) center.style.fillOpacity = '1';
      if (dark) {
        for (const domain of all('.cynefinDomain')) domain.style.fillOpacity = '.1';
        paint('.cynefinConfusion', panel, border);
        paint('.cynefinBoundary,.cynefinArrowLine', 'none', border);
        paint('.cynefinDomainLabel,.cynefinSubtitle,.cynefinTitle,.cynefinArrowLabel,.cynefinArrowHead', ink);
      }
      break;
    case 'eventmodeling':
      paint('.em-swimlane rect', panel, rule);
      paint('.em-swimlane text,marker polygon', ink);
      paint('.em-relation', 'none', muted);
      break;
    case 'radar':
      paint('.radarGraticule', 'none', rule);
      paint('.radarAxisLine', 'none', border);
      paint('.radarAxisLabel,.radarLegendText,.radarTitle', ink);
      all('[class^="radarCurve-"]').forEach((curve,i) => {
        const color = series[i % series.length];
        paint('.radarCurve-' + i + ',.radarLegendBox-' + i, color, color);
        curve.style.fillOpacity = '.16';
        if (i % 2) curve.style.strokeDasharray = '6 3';
      });
      break;
    case 'treemap':
      all('rect.treemapLeaf').forEach((rect, i) => {
        if (rect.style.fill) return;
        rect.style.fill = series[i % series.length];
        rect.style.fillOpacity = '.18';
        rect.style.stroke = paper;
      });
      break;
    case 'packet':
      paint('.packetByte,.packetLabel,.packetTitle', ink);
      paint('.packetBlock', panel, border);
      break;
    case 'treeView':
      paint('.treeView-node-label', ink);
      paint('.treeView-node-line', 'none', border);
      break;
    case 'c4':
      paint('text[fill="#444444"]', muted);
      paint('line[stroke="#444444"]', 'none', border);
      break;
    case 'sankey':
      // Native link fills paint over the labels. Move text in front of the ribbons.
      for (const group of all('g.node-labels')) {
        group.style.fill = ink;
        group.style.paintOrder = 'stroke';
        group.style.stroke = paper;
        group.style.strokeWidth = '3px';
        svg.append(group);
      }
      break;
    case 'gantt':
      container.append(svg);
      paint('.grid .tick text', muted);
      paint('rect.task[class*=" active"]', dark ? '#204a79' : '#cfe3ff', series[0]);
      paint('rect.task[class*=" done"]', dark ? '#20443e' : '#d8efe7', series[2]);
      paint('text.taskText:not([class*="critText"]):not([class*="CritText"])', ink);
      paint('.grid .tick line', 'none', rule);
      paint('.task.task0,.task.task1,.task.task2,.task.task3', panel, border);
      for (const grid of all('.grid')) {
        let right = -Infinity;
        for (const tick of grid.querySelectorAll('.tick')) {
          const text = tick.querySelector('text');
          if (!text) continue;
          text.style.fontSize = '12px';
          const bounds = text.getBoundingClientRect();
          if (bounds.left < right + 12) tick.remove();
          else right = bounds.right;
        }
      }
      break;
    case 'journey':
    case 'timeline':
    case 'ishikawa': {
      // These renderers reserve large fixed margins even for a handful of items.
      container.append(svg);
      const bounds = svg.getBBox();
      if (bounds.width && bounds.height) {
        box.splice(0, 4, bounds.x - 16, bounds.y - 16, bounds.width + 32, bounds.height + 32);
        svg.setAttribute('viewBox', box.join(' '));
      }
      break;
    }
  }
}
