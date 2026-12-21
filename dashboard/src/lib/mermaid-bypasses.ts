import type {Point, Route} from './mermaid-joins';
import {intersects, measure, segments} from './mermaid-labels';
import type {Layout} from './mermaid-ranks';

type Run = ReturnType<typeof segments>[number];
const straight = (a: Run, b: Run) => (a.width < 0.1) === (b.width < 0.1);
function crosses(a: Run, b: Run) {
  const [h,v] = a.width > 0.1 ? [a,b] : [b,a];
  return !straight(h,v) && h.x+1 < v.x && h.x+h.width > v.x+1 && v.y+1 < h.y && v.y+v.height > h.y+1;
}

// A bypass can run between two existing branches only when its source
// and destination match their respective trunks. Search perpendicular
// taps and outside doglegs, keeping all other paths and ports fixed.
export function shortenBypasses(layout: Layout, routes: Route[]) {
  if (layout.frames.length || routes.length > 48) return false;
  let lines = routes.flatMap(r => segments(r.points).map(line => ({...line,r})));
  if (lines.length > 160) return false;
  let changed = false, budget = 120000;
  const obstacles = [...layout.nodes, ...routes.flatMap(r => r.label?.textContent ? [measure(r.label).box] : [])];
  for (const edge of routes) {
    if (!edge.plain || edge.label?.textContent || !edge.target || edge.target === edge ||
      edge.source === edge || edge.independent || budget <= 0) continue;
    const own = lines.filter(l => l.r === edge);
    const rest = lines.filter(l => l.r !== edge);
    if (!own.some(l => rest.some(other => crosses(l,other)))) continue;
    const candidates: Point[][] = [];
    for (const host of rest) {
      if (host.r.target !== edge.target) continue;
      const vertical = host.width < 0.1;
      const u = vertical ? 'y' : 'x', v = vertical ? 'x' : 'y';
      const span = vertical ? 'height' : 'width';
      const point = (along:number, across:number) => vertical ? {x:across,y:along} : {x:along,y:across};
      const lo = host[u]+16, hi = host[u]+host[span]-16;
      if (hi < lo) continue;
      if (edge.source) {
        for (const start of rest) {
          if (start.r.source !== edge.source || !straight(start,host)) continue;
          const min = Math.max(lo,start[u]+16), max = Math.min(hi,start[u]+start[span]-16);
          if (min > max || Math.abs(start[v]-host[v]) < 12) continue;
          for (const x of [min,max,(min+max)/2]) candidates.push([point(x,start[v]),point(x,host[v])]);
        }
      }
      const [a,b] = edge.points;
      if (Math.abs(b[u]-a[u]) > 0.1) continue;
      const sign = Math.sign(b[v]-a[v]);
      const outer = Math.max(...rest.map(l => sign*l[v]+(sign>0 ? l[vertical?'width':'height'] : 0))) + 20;
      for (const turn of [b[v], sign*outer]) {
        if ((turn-a[v])*sign < 12 || Math.abs(turn-host[v]) < 12) continue;
        for (const x of [lo,hi,(lo+hi)/2]){
          if (Math.abs(x-a[u]) < 15) continue;
          candidates.push([a,point(a[u],turn),point(x,turn),point(x,host[v])]);
        }
      }
    }
    let best: Point[] | undefined;
    let length = Infinity;
    for (const points of candidates) {
      const runs = segments(points);
      budget -= runs.length*(rest.length+obstacles.length);
      if (budget < 0) break;
      if (runs.some(run => obstacles.some(box => intersects(run,box)))) continue;
      if (runs.some((run,i) => rest.some(l => {
        if (!intersects(l,run)) return false;
        if (!straight(l,run) && i === 0 && edge.source && l.r.source === edge.source && intersects(l, {...points[0],width:0,height:0})) return false;
        if (!straight(l,run) && i === runs.length-1 && l.r.target === edge.target && intersects(l,{...points.at(-1)!,width:0,height:0})) return false;
        return true;
      }))) continue;
      const size = runs.reduce((sum,r) => sum+r.width+r.height,0);
      if (!best || points.length < best.length || (points.length === best.length && size < length)) {
        best = points;
        length = size;
      }
    }
    if (best) {
      edge.points = best;
      edge.changed = changed = true;
      lines = [...rest,...segments(best).map(line => ({...line,r:edge}))];
    }
  }
  return changed;
}
