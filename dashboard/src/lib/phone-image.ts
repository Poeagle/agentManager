import {useLayoutEffect, useRef, type PointerEvent, type RefObject} from 'react';

type Point = {x:number; y:number};
const distance = (a: Point, b: Point) => Math.hypot(a.x-b.x, a.y-b.y);
const middle = (a: Point, b: Point) => ({x:(a.x+b.x)/2, y:(a.y+b.y)/2});

// Only the full-screen image owns these pointers. Leave page zoom and scrolling
// untouched everywhere else, including the original inline thumbnail.
export function usePhoneImage(stage: RefObject<HTMLDivElement | null>, enabled: boolean,
  scale: number, fit: number, zoom: (value: number) => void, step: (delta: number) => void, close: () => void) {
  const points = useRef(new Map<number, Point>());
  const start = useRef<Point | null>(null);
  const tap = useRef<{point: Point; time: number} | null>(null);
  const pinch = useRef<{anchor: Point; distance: number; scale: number} | null>(null);
  const pending = useRef<{anchor: Point; center: Point} | null>(null);

  const point = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {x:event.clientX-rect.left, y:event.clientY-rect.top};
  };
  function anchor(center: Point) {
    const el = stage.current!;
    const image = el.querySelector('img')!.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    return {x:(center.x+rect.left-image.left)/scale, y:(center.y+rect.top-image.top)/scale};
  }
  function adjust(value: number, focus: Point, center: Point) {
    pending.current = {anchor:focus, center};
    zoom(Math.min(4, Math.max(fit, value)));
  }
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el || !pending.current) return;
    const {anchor, center} = pending.current;
    pending.current = null;
    el.scrollTo({left:anchor.x * scale - center.x, top:anchor.y * scale - center.y});
  });
  function reset() {
    points.current.clear();
    pinch.current = start.current = tap.current = pending.current = null;
  }
  useLayoutEffect(() => {
    window.addEventListener('resize',reset);
    return () => window.removeEventListener('resize',reset);
  }, [enabled]);
  function down(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'touch' || points.current.size >= 2) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const p = point(event);
    points.current.set(event.pointerId, p);
    if (points.current.size === 1) start.current = p;
    else {
      const [a,b] = points.current.values();
      pinch.current = {anchor:anchor(middle(a,b)), distance:Math.max(1,distance(a,b)), scale};
      start.current = tap.current = null;
    }
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const previous = points.current.get(event.pointerId);
    if (!previous) return;
    const p = point(event);
    points.current.set(event.pointerId, p);
    const initial = pinch.current;
    if (initial && points.current.size === 2) {
      const [a,b] = points.current.values();
      adjust(initial.scale * distance(a,b)/initial.distance, initial.anchor, middle(a,b));
    } else if (scale > fit) {
      event.currentTarget.scrollLeft += previous.x-p.x;
      event.currentTarget.scrollTop += previous.y-p.y;
    }
  }
  function up(event: PointerEvent<HTMLDivElement>) {
    if (!points.current.delete(event.pointerId)) return;
    pinch.current = null;
    const first = start.current;
    start.current = null;
    if (!first) return;
    const p = point(event);
    const dx = p.x-first.x, dy = p.y-first.y;
    const last = tap.current;
    tap.current = null;
    if (distance(p,first)<10) {
      if (last && event.timeStamp-last.time<310 && distance(p,last.point)<32) {
        adjust(scale>fit ? fit : fit*2.5, anchor(p), p);
      } else tap.current = {point:p, time:event.timeStamp};
    } else if (scale<=fit) {
      if (Math.abs(dx)>54 && Math.abs(dx)>Math.abs(dy)*1.4) step(dx<0?1:-1);
      else if (dy>88 && dy>Math.abs(dx)*1.5) close();
    }
  }
  return enabled ? {onPointerDown:down,onPointerMove:move,onPointerUp:up,onPointerCancel:reset} : {};
}
