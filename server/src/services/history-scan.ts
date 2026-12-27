import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {isMainThread} from 'node:worker_threads';

type Emit = (start:number,end:number)=>void;
type NativeScan = (bytes:Buffer,partial:boolean,types:readonly string[],limit:number)=>Uint32Array|null;
export type HistoryScanner = (bytes:Buffer,partial:boolean,types:readonly string[],emit:Emit)=>void;
const key = Buffer.from('"type"');
const maxPairs = 131_072;

function spaceEnd(bytes:Buffer,i:number) {
  while (bytes[i]===32 || bytes[i]===9 || bytes[i]===13 || bytes[i]===11 || bytes[i]===12) i++;
  return i;
}

// Only reject known non-candidates. Let the original JS predicate decide
// ambiguous whitespace, nested fields, and malformed or partial records.
function candidate(bytes:Buffer,pos:number,types:readonly string[]) {
  let i=spaceEnd(bytes,pos);
  if (bytes[i]!==58) return bytes[i]>=128;
  i=spaceEnd(bytes,i+1);
  if (bytes[i]!==34) return bytes[i]>=128;
  i++;
  outer: for (const type of types) {
    if (bytes[i+type.length]!==34) continue;
    for (let j=0;j<type.length;j++) if (bytes[i+j]!==type.charCodeAt(j)) continue outer;
    return true;
  }
  return false;
}

export const scanBytes:HistoryScanner=(bytes,partial,types,emit)=>{
  let start=partial ? bytes.indexOf(10)+1 : 0;
  if (partial && !start) return;
  let pos=start;
  while ((pos=bytes.indexOf(key,pos))!==-1) {
    if (!candidate(bytes,pos+key.length,types)) {pos++;continue;}
    const from=pos===start ? start : Math.max(start,bytes.lastIndexOf(10,pos-1)+1);
    const newline=bytes.indexOf(10,pos);
    const to=newline===-1 ? bytes.length : newline;
    emit(from,to);
    start=pos=to+1;
  }
};

function valid(bytes:Buffer,pairs:Uint32Array) {
  if (!(pairs instanceof Uint32Array) || pairs.length%2 || pairs.length>maxPairs*2) return false;
  for(let i=0;i<pairs.length;i+=2){
    const from=pairs[i],to=pairs[i+1];
    if (from>=to || to>bytes.length || (i && from<=pairs[i-1]) ||
      (from && bytes[from-1]!==10) || (to<bytes.length && bytes[to]!==10)) return false;
  }
  return true;
}

// Validate before publishing even one range, so fallback cannot duplicate a row.
export function guardedScanner(load:()=>NativeScan, warn:(reason:string)=>void):HistoryScanner {
  let scan:NativeScan;
  try {
    scan=load();
    const probe=Buffer.from('x\n{"type":"ok"}\n{"type":"skip"}');
    const check=scan(probe,true,['ok'],maxPairs);
    if (!check || !valid(probe,check) || check.length!==2 || check[0]!==2 || check[1]!==15)
      throw Error('Unexpected scan result');
  } catch {
    warn('unavailable');
    return scanBytes;
  }
  let enabled=true;
  return (bytes,partial,types,emit)=>{
    if (!enabled) return scanBytes(bytes,partial,types,emit);
    let pairs:Uint32Array|null;
    try {
      pairs=scan(bytes,partial,types,maxPairs);
      if (pairs!==null && (!valid(bytes,pairs) || (partial && pairs[0]===0))) throw Error('Invalid range');
    } catch {
      enabled=false;
      warn('disabled');
      return scanBytes(bytes,partial,types,emit);
    }
    if (pairs===null) return scanBytes(bytes,partial,types,emit);
    for(let i=0;i<pairs.length;i+=2) emit(pairs[i],pairs[i+1]);
  };
}

const binary=new URL('../../dist/native/history-linux-x64-gnu.node',import.meta.url);
export function loadNativeScan():NativeScan {
  if (process.platform!=='linux' || process.arch!=='x64') throw Error('Unsupported platform');
  return createRequire(import.meta.url)(fileURLToPath(binary)).scanV1;
}

export function workerScanner() {
  const percent=Number(process.env.OCTOALLY_HISTORY_RUST_PERCENT ?? '100');
  if (isMainThread || !Number.isInteger(percent) || percent<1 || percent>100 ||
      process.platform!=='linux' || process.arch!=='x64' || !existsSync(binary)) return ()=>scanBytes;
  const scan=guardedScanner(loadNativeScan,reason=>console.warn('History scanner',reason));
  return (file:string)=>percent===100 || createHash('sha256').update(file).digest().readUInt32LE()%100<percent
    ? scan : scanBytes;
}
