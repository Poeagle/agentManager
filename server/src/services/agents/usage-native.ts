import {createRequire} from 'node:module';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const executable=fileURLToPath(new URL('../../../node_modules/usage-scanner',import.meta.url));

type UsageEngine={
 resolveCandidates(text:string,replay:boolean):string|null;
 projectRows(text:string,current:boolean):string;
 summarizePeriods(text:string,hourly:boolean,limit:number):string;
 intervalWeights(text:string,change:number):string;
 tokenCost(input:number,cached:number,output:number,reasoning:number,inputRate:number,cacheRate:number,outputRate:number):number[]|null;
 summarizeReceipts(text:string):string;
 updateReceiptGroups?(parent:string|null,next:string,data:string):string|null;
 summarizeReceiptBatch?(context:string,rows:string):string;
 accountRankingOrders(text:string):string;
 allocatePeriod(text:string):string;
 packBlock(text:string):string;
};

const library=(()=>{
 try{
  const lib=createRequire(import.meta.url)('../../../node_modules/usage-native.node') as UsageEngine;
  return lib;
 }catch(error){
  if((error as NodeJS.ErrnoException).code!=='MODULE_NOT_FOUND')console.warn('Native usage module unavailable');
 }
})();
export const engine=library&&typeof library.resolveCandidates==='function'&&
 typeof library.accountRankingOrders==='function'&&typeof library.packBlock==='function'&&existsSync(executable)?library:undefined;
export const nativeScanner=engine?executable:undefined;
if(library&&!engine&&process.platform!=='win32')console.warn('Incomplete usage engine, run build:usage-native');
