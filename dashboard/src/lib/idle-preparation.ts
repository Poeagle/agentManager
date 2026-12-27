// One visible-page opportunity, never a recurring background timer.
export function prepareWhenIdle(prepare:(cancelled:()=>boolean)=>void, delay=80) {
  let idle:number|undefined;
  let disposed=false;
  const cancelled=()=>disposed || document.visibilityState==='hidden';
  const run=()=>{if(!cancelled())prepare(cancelled);};
  const timer=setTimeout(()=>{
    if(typeof window.requestIdleCallback==='function')idle=window.requestIdleCallback(run,{timeout:450});
    else run();
  },delay);
  return ()=>{
    disposed=true;
    clearTimeout(timer);
    if(idle!==undefined)window.cancelIdleCallback(idle);
  };
}
