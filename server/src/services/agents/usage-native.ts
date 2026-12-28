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
 encodeRows(json:string):string;
 decodeRows(csv:string):string;
 readCsv(path:string):string;
 readCsvTail?(path:string,base:string,offset:number):string|null;
 writeAtomic(path:string,temp:string,body:string):void;
 stageCsv(root:string,temp:string,prefix:string,base:string|null,body:string):string;
 commitCsv(root:string,files:string[],temp:string,manifest:string):void;
 packBlock(text:string):string;
 readSnapshot(path:string):string;
 writeSnapshot(path:string,temp:string,text:string,budget:number):number;
};

// Load one compatible ABI per worker. Never retry a failed native write using
// the portable implementation: it may already have committed a generation.
const library=(()=>{
 try{
  const lib=createRequire(import.meta.url)('../../../node_modules/usage-native.node') as UsageEngine;
  return lib;
 }catch(error){
  if((error as NodeJS.ErrnoException).code!=='MODULE_NOT_FOUND')console.warn('Native usage module unavailable');
 }
})();
export const engine=library&&typeof library.resolveCandidates==='function'&&
 typeof library.accountRankingOrders==='function'&&typeof library.commitCsv==='function'&&existsSync(executable)?library:undefined;
export const nativeScanner=engine?executable:undefined;
// The pre-existing CSV-only library is also built for Windows.
export const csvCodec=library&&typeof library.encodeRows==='function'?library:undefined;
if(library&&!engine&&process.platform!=='win32')console.warn('Incomplete usage engine, run build:usage-native');
