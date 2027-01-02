import {useRef, useState, type PointerEvent} from 'react';

// A short click still selects a sample. Capture keeps reverse and edge drags inside the plot.
export function useInsightBrush(nearest:(el:HTMLElement,x:number)=>number, hover:(i:number)=>void,
  range:(first:number,last:number)=>void, click?:(i:number)=>void){
  const anchor=useRef<{id:number;x:number;index:number}|undefined>(undefined);
  const [drag,start]=useState<number|null>(null);
  function cancel(){anchor.current=undefined;start(null);}
  return {drag, handlers:{
    onPointerDown(e:PointerEvent<HTMLDivElement>){
      if(e.button!==0||e.isPrimary===false)return;
      const index=nearest(e.currentTarget,e.clientX);
      e.currentTarget.setPointerCapture(e.pointerId);
      anchor.current={id:e.pointerId,x:e.clientX,index};
      start(index);
      hover(index);
    },
    onPointerMove(e:PointerEvent<HTMLDivElement>){
      if(e.isPrimary!==false)hover(nearest(e.currentTarget,e.clientX));
    },
    onPointerCancel:cancel,
    onLostPointerCapture:cancel,
    onPointerUp(e:PointerEvent<HTMLDivElement>){
      const a=anchor.current;
      if(!a||a.id!==e.pointerId)return;
      cancel();
      const end=nearest(e.currentTarget,e.clientX);
      if(Math.abs(e.clientX-a.x)<6)click?.(end);
      else if(a.index!==end)range(Math.min(a.index,end),Math.max(a.index,end));
    },
  }};
}
