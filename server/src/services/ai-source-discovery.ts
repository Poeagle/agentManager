import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {json, type AiClientDiscovery} from './agents/auxiliary.js';
import {auxiliaryClients, clientKinds} from './agents/auxiliary-clients.js';
export type {AiClientDiscovery} from './agents/auxiliary.js';

const execute=promisify(execFile);
async function inspectClient(kind:keyof typeof auxiliaryClients):Promise<AiClientDiscovery>{
 const client=auxiliaryClients[kind];
 const root=client.home();
 const result:AiClientDiscovery={kind,installed:false,executable:null,version:null,login:'not_detected',credential_source:null,expires_at:null,default_model:null,models:[],models_observed_at:null};
 try{const found=(await execute('/bin/sh',['-c','command -v -- "$1"','ai-discovery',kind],{timeout:2000,maxBuffer:4096})).stdout.trim();result.executable=await realpath(found);result.installed=true;try{result.version=(await execute(result.executable,['--version'],{timeout:3000,maxBuffer:8192})).stdout.match(/\b\d+\.\d+\.\d+(?:[-.][\w.-]+)?/)?.[0]||null;}catch{/* A version failure does not justify running inference. */}}catch{/* Detection never installs software. */}
 if(client.environmentKeys.some(key=>!!process.env[key])){
   result.login='detected';
   result.credential_source='environment';
 } else {
   const {present,until}=client.login(await json(join(root,client.credentialFile)));
   if(present){
     result.login=until && until<=Date.now()?'expired':'detected';
     result.credential_source='local';
     result.expires_at=until?new Date(until).toISOString():null;
   }
 }
 await client.models(root,result);
 // A configured custom model may be absent from a cached catalogue. Preserve it
 // as a candidate without asserting that account/model access was verified.
 if(result.default_model&&!result.models.some(model=>model.id===result.default_model))result.models.unshift({id:result.default_model,name:result.default_model});
 return result;
}
let cached:{key:string;until:number;clients:AiClientDiscovery[]}|undefined;
let loading:{key:string;promise:Promise<AiClientDiscovery[]>}|undefined;
/** Read-only host metadata: no login refresh, model request, custom executable,
 * project configuration, installation or account credential contents returned. */
export async function availableAiClients(force=false){
 const key=JSON.stringify([process.env.PATH,...Object.values(auxiliaryClients).map(client=>[
   client.home(), client.environmentKeys.map(key=>!!process.env[key])])]);
 if(!force&&cached?.key===key&&cached.until>Date.now())return cached.clients;
 if(loading?.key===key)return loading.promise;
 const promise=Promise.all(clientKinds.map(inspectClient));loading={key,promise};
 try{const clients=await promise;cached={key,until:Date.now()+60000,clients};return clients;}finally{if(loading?.promise===promise)loading=undefined;}
}
