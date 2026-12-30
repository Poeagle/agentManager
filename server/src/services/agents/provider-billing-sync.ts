import {allCodexEnvironments} from './codex/environments.js';
import {collectEngineBalance,managedWallet,type WalletRound} from './codex/engine-balance.js';

let timer:NodeJS.Timeout|undefined;
let running:Promise<void>|undefined;

async function refresh(){
 const round:WalletRound=new Map();
 const environments=allCodexEnvironments().filter(e=>e.enabled&&managedWallet(e)).values();
 async function worker(){
  for(const environment of environments){
   if(!timer)return;
   try{await collectEngineBalance(environment.id,round);}
   catch{/* One failed or removed binding must not block the remaining Keys. */}
  }
 }
 await Promise.all(Array.from({length:6},worker));
}

export function startProviderBillingSync(){
 if(timer)return;
 function tick(){
  if(running)return;
  running=refresh().catch(()=>{/* Retry on the next tick. */}).finally(()=>{running=undefined;});
 }
 timer=setInterval(tick,30_000).unref();
 tick();
}

export async function stopProviderBillingSync(){
 clearInterval(timer);
 timer=undefined;
 await running;
}
