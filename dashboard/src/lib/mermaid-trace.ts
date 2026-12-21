type TraceNode = {id: string; svgId: string; name: string; left: number; top: number; width: number; height: number};
type Link = {id: string; from: string; to: string; label: string; relation: '双向' | '连接' | '单向'};
export type FlowTrace = {nodes: TraceNode[]; links: Link[]; svg: string};

// Read the final SVG while it is measurable. Percentages are relative to
// the image, so preview zoom and CSS resizing need no new layout pass.
export function readTrace(root: SVGSVGElement, svg: string): FlowTrace | undefined {
  const paths = root.querySelectorAll<SVGPathElement>('path.flowchart-link');
  if (!paths.length || paths.length > 300) return;
  const bounds = root.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const nodes: TraceNode[] = [];
  const prefix = root.id + '-';
  for (const group of root.querySelectorAll<SVGGElement>('g.node, g.cluster')) {
    const cluster = group.classList.contains('cluster');
    const shape = group.querySelector(cluster ? '.cluster-label' : '.label-container') ?? group;
    const id = cluster ? group.id.slice(prefix.length) : group.id.slice(prefix.length).match(/^flowchart-(.+)-\d+$/)?.[1];
    if (!group.id.startsWith(prefix) || !id || nodes.length >= 240) return;
    const box = shape.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const name = (cluster ? shape : group).textContent?.trim() || id;
    nodes.push({id, svgId: group.id, name, left:100*(box.left-bounds.left)/bounds.width,
      top:100*(box.top-bounds.top)/bounds.height, width:100*box.width/bounds.width, height:100*box.height/bounds.height});
  }
  const ids = new Set(nodes.map(n => n.id));
  if (nodes.length !== ids.size) return;
  const labels = new Map([...root.querySelectorAll('g.edgeLabel g.label[data-id]')].map(l =>
    [l.getAttribute('data-id'), l.textContent?.trim() ?? '']));
  const links: Link[] = [];
  for (const path of paths) {
    const id = path.dataset.id;
    const pair = id?.match(/^L_(.+)_\d+$/)?.[1];
    if (!id || !pair) return;
    // IDs can contain underscores. An ambiguous split would highlight
    // a false dependency, so leave the diagram in normal image mode.
    const sources = nodes.filter(n => pair.startsWith(n.id+'_') && ids.has(pair.slice(n.id.length+1)));
    if (sources.length !== 1) return;
    const from = sources[0].id, to = pair.slice(from.length+1);
    const reverse = path.hasAttribute('marker-start');
    // The renderer may omit the marker on a branch joining a common tip.
    const forward = path.hasAttribute('marker-end') || path.hasAttribute('data-shared-tip');
    links.push({id, from:reverse && !forward ? to : from, to:reverse && !forward ? from : to,
      label:labels.get(id) || path.getAttribute('aria-label') || '', relation:reverse && forward ? '双向' : !reverse && !forward ? '连接' : '单向'});
  }
  const participants = nodes.filter(n => links.some(l => l.from === n.id || l.to === n.id));
  for (const n of participants.filter(node => participants.some(other => other !== node && other.name === node.name))) {
    n.name += ' · ' + n.id;
  }
  return {nodes:participants, links, svg};
}

// Keep the SVG in the image sandbox. Never insert Mermaid markup into
// the application DOM or alter the original blob used for export.
export function highlight(trace: FlowTrace, selected: string) {
  const doc = new DOMParser().parseFromString(trace.svg, 'image/svg+xml');
  const related = trace.links.filter(l => l.from === selected || l.to === selected);
  const active = new Set(related.map(l => l.id));
  const neighbors = new Set(related.flatMap(l => [l.from,l.to]));
  const fade = (g: SVGElement) => { g.style.opacity = '0.38'; };
  for (const node of trace.nodes) {
    const g = doc.getElementById(node.svgId) as SVGElement | null;
    if (!g) continue;
    const shape = g.querySelector<SVGElement>(':scope > .label-container, :scope > rect');
    if (!neighbors.has(node.id)) {
      if (!g.classList.contains('cluster')) fade(g);
    } else if (shape) {
      shape.style.setProperty('stroke-width', node.id === selected ? '3px' : '2px','important');
    }
  }
  const paths = new Map([...doc.querySelectorAll<SVGPathElement>('path.flowchart-link')].map(p=>[p.dataset.id,p]));
  for (const [id,p] of paths) {
    if (!id || !active.has(id)) {
      fade(p);
      continue;
    }
    p.style.setProperty('stroke-width','3px','important');
    for (const [end,owner] of [[true,p.dataset.sharedTip],[false,p.dataset.sharedBase]] as const) {
      if (!owner || active.has(owner)) continue;
      const trunk = paths.get(owner);
      if (trunk) showSharedPort(p,trunk,end);
    }
  }
  for (const label of doc.querySelectorAll<SVGGElement>('g.edgeLabel')) {
    if (!active.has(label.querySelector('g.label')?.getAttribute('data-id') ?? '')) fade(label);
  }
  return new XMLSerializer().serializeToString(doc.documentElement);
}

// A branch can end at a T on another edge. Emphasize just the shared
// portion of a straight port, never the unrelated half of the owner.
function showSharedPort(branch: SVGPathElement, trunk: SVGPathElement, end: boolean) {
  if (!branch.dataset.points || !trunk.dataset.points) return;
  const points = (path: SVGPathElement): {x:number; y:number}[] => JSON.parse(atob(path.dataset.points!));
  const junction = points(branch).at(end ? -1 : 0)!;
  const line = points(trunk);
  const port = line.at(end ? -1 : 0)!, bend = line.at(end ? -2 : 1)!;
  const length = Math.hypot(port.x-bend.x,port.y-bend.y);
  const run = Math.hypot(port.x-junction.x,port.y-junction.y);
  if (run <= 8 || Math.abs(length-run-Math.hypot(bend.x-junction.x,bend.y-junction.y)) > 0.01) return;
  const copy = trunk.cloneNode(false) as SVGPathElement;
  for (const key of ['id','data-id','data-points','data-shared-base','data-shared-tip']) copy.removeAttribute(key);
  copy.style.removeProperty('opacity');
  copy.style.setProperty('stroke-width','3px','important');
  const start = junction.x+','+junction.y;
  const tip = [port.x+4*(junction.x-port.x)/run,port.y+4*(junction.y-port.y)/run].join(',');
  if (!end) copy.removeAttribute('marker-end');
  copy.style.strokeDasharray = end ? '0 0 '+(run-8)+' 4' : 'none';
  copy.setAttribute('d',end ? 'M'+start+'L'+tip : 'M'+port.x+','+port.y+'L'+start);
  branch.after(copy);
}
