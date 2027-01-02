import {readFileSync,existsSync} from 'node:fs';
import {engine as codec,csvCodec} from '../usage-native.js';
import {tokenFields} from '../../conversation-usage.js';
import {join,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {config} from '../../../config.js';

export const usageCodec=codec?'rust':'js';


/** All fields are JSON encoded before CSV quoting: embedded newlines remain
 * physical single lines, so incomplete writes can never become valid rows. */
export function encodeCsv(columns:string[],rows:unknown[][]){
 if(csvCodec&&rows.length&&rows.every(row=>row.length))return columns.join(',')+'\n'+csvCodec.encodeRows(JSON.stringify(rows));
 const cell=(v:unknown)=>'"'+JSON.stringify(v??null).replaceAll('"','""')+'"';
 return columns.join(',')+'\n'+rows.map(row=>row.map(cell).join(',')+'\n').join('');
}
export function decodeCsv(text:string):unknown[][]{
 if(csvCodec){
  if(!text.endsWith('\n'))throw Error('Incomplete CSV');
  return JSON.parse(csvCodec.decodeRows(text));
 }
 const lines=text.split('\n');if(lines.pop()!=='')throw Error('Incomplete CSV');lines.shift();
 return lines.map(line=>{const fields:string[]=[];let value='',quoted=false;
  for(let i=0;i<line.length;i++){const c=line[i];if(c==='"'){if(quoted&&line[i+1]==='"'){value+='"';i++;}else quoted=!quoted;}else if(c===','&&!quoted){fields.push(value);value='';}else value+=c;}
  if(quoted)throw Error('Invalid CSV');fields.push(value);return fields.map(v=>JSON.parse(v));});
}

export function usageCsvDirectory(account:string){return join(dirname(config.dbPath),'usage-csv',createHash('sha256').update(account).digest('hex'));}

type Part={detailed:boolean;usage:string;quota:string;usageStamp:string;quotaStamp:string;observed:unknown[][]};
export type Manifest={
 dates:Record<string,Part>;
 version:2|3;state?:string;account:string;day:string;timezone:string;source:string|null;checkpoint:string|null;
};
const control=['day_versions','conflicts','snapshots','archived_aggregates','events','status',
 'rule_versions','scan_boundary','sources','progress','ledger','dedup_status','file_checkpoints',
 'csv_pending','unassigned'].map(name=>'codex_usage_'+name);
export const archiveTables=[...control,'codex_usage_records','codex_quota_samples','codex_usage_intervals'];
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const datePattern=/^\d{4}-\d{2}-\d{2}$/;
const partPattern=/^(usage|quota)-\d{4}-\d{2}-\d{2}-[a-f0-9]{64}\.csv$/;
const metadata=(root:string,previous:boolean)=>join(root,previous?'manifest.previous.json':'manifest.json');

export function dailyManifest(account:string,previous=false):Manifest|null{
 const path=metadata(usageCsvDirectory(account),previous);
 if(!existsSync(path))return null;
 const data=JSON.parse(readFileSync(path,'utf8'));
 if(data.version===1)return null;
 const {digest,...body}=data;
 if((body.version!==2&&body.version!==3)||body.account!==account||hash(JSON.stringify(body))!==digest)throw Error('Usage manifest checksum mismatch');
 for(const [date,pair] of Object.entries(body.dates as Record<string,Part>)){
  if(!datePattern.test(date))throw Error('Invalid usage date');
  for(const kind of ['usage','quota'] as const)
   if(!partPattern.test(pair[kind])||!pair[kind].startsWith(kind+'-'+date+'-'))throw Error('Invalid usage file');
 }
 return data;
}

export const statePattern=/^state-[a-f0-9]{64}\.csv$/;
export function readPart(root:string,file:string){
 if(!partPattern.test(file)&&!statePattern.test(file))throw Error('Invalid daily partition');
 if(codec)return JSON.parse(codec.readCsv(join(root,file))) as unknown[][];
 const text=readFileSync(join(root,file),'utf8');
 if(!file.endsWith(hash(text)+'.csv'))throw Error('Usage CSV checksum mismatch');
 return decodeCsv(text);
}

// CSV v3 contains the original receipt (including identities without a
// projection). Only the business fields enter the hourly and pricing views.
export const receiptColumns=['minute','event_id','seen_day','timezone','day','cwd','model','tier','provider','hour','at',...tokenFields,'metadata','legacy_key','request_key','expanded'];
