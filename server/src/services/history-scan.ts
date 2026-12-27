import {Buffer} from 'node:buffer';

type Emit = (start:number,end:number)=>void;
const key = Buffer.from('"type"');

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

export function scanBytes(bytes:Buffer,partial:boolean,types:readonly string[],emit:Emit) {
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
}
