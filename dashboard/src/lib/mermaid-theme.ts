import { chartTheme } from './mermaid-charts';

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
  if (dark) svg.style.backgroundColor = paper;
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
