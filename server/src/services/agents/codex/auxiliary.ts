import {homedir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {existsSync} from 'node:fs';
import {realpath} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {type AuxiliaryClient, json, limitedText, validModel, expiry} from '../auxiliary.js';
import {codexQuotaExhausted} from './quota-error.js';

function tokenExpiry(value:unknown){if(typeof value!=='string')return null;try{return expiry(JSON.parse(Buffer.from(value.split('.')[1],'base64url').toString()).exp);}catch{return null;}}

async function nativeCodexExecutable(command: string): Promise<string> {
 if (basename(command) !== 'codex.js' || process.platform !== 'linux') return command;
 const architecture = {x64:'x86_64',arm64:'aarch64'}[process.arch as 'x64' | 'arm64'];
 if (!architecture) return command;
 const packageRoot = dirname(dirname(command));
 let vendor = join(packageRoot,'vendor');
 try {
  const entry = createRequire(command).resolve(`@openai/codex-linux-${process.arch}/package.json`);
  vendor = join(dirname(entry),'vendor');
 } catch {/* Older npm distributions ship the executable beside the wrapper. */}
 const candidate = join(vendor,`${architecture}-unknown-linux-musl`,'bin','codex');
 if (!existsSync(candidate)) return command;
 return realpath(candidate);
}

export const codexClient: AuxiliaryClient = {
  sandbox: {
    variable:'CODEX_HOME',directory:'.codex',sessions:'sessions',acceptProvided:true,
    executable:nativeCodexExecutable,
    // The CLI requires a timestamp even on an access-only login. Timestamp
    // the disposable copy if absent, without changing the source or token expiry.
    accessOnly: value=>value.tokens ? {
      ...value,last_refresh:value.last_refresh ?? new Date().toISOString(),
      tokens:{...value.tokens,refresh_token:''},
    } : value,
  },
  home: () => process.env.CODEX_HOME || join(homedir(),'.codex'),
  credentialFile: 'auth.json',
  environmentKeys: ['OPENAI_API_KEY','CODEX_API_KEY'],
  login(credentials) {
    const token = credentials?.tokens?.access_token;
    const key = credentials?.OPENAI_API_KEY;
    return {present: typeof token==='string' && !!token || typeof key==='string' && !!key, until:tokenExpiry(token)};
  },
  async models(root,result) {
  try{const top=(await limitedText(join(root,'config.toml'))).split(/^\s*\[/m,1)[0],raw=/^\s*model\s*=\s*("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/m.exec(top)?.[1],model=raw?JSON.parse(raw):null;if(validModel(model))result.default_model=model;}catch{/* Optional user configuration. */}
  const catalog=await json(join(root,'models_cache.json'),2*1024*1024);
  if(Array.isArray(catalog?.models))result.models=[...new Map<string,{id:string;name:string}>(catalog.models.filter((item:any)=>validModel(item?.slug)&&!['hidden','hide'].includes(item.visibility)).sort((a:any,b:any)=>(Number(a.priority)||0)-(Number(b.priority)||0)).slice(0,100).map((item:any)=>({id:item.slug,name:typeof item.display_name==='string'?item.display_name.slice(0,160):item.slug})).map((item:{id:string;name:string})=>[item.id,item])).values()];
  if(typeof catalog?.fetched_at==='string'&&Number.isFinite(Date.parse(catalog.fetched_at)))result.models_observed_at=catalog.fetched_at;

  },
  request({model,schemaPath,text,images,account,fastDraft}) {
    const args=['exec','-c','cli_auth_credentials_store="file"','--ignore-user-config','--ephemeral','--skip-git-repo-check','--sandbox','read-only','--disable','shell_tool','--disable','plugins','-c','web_search="disabled"','--json','--output-schema',schemaPath,...(model?['--model',model]:[]),
   ...(fastDraft && !account?.effort?['-c','model_reasoning_effort="low"']:[]),
   ...(account?.effort && account.tier?['-c',`model_reasoning_effort="${account.effort}"`,'-c',`service_tier="${account.tier}"`]:[]),...images.flatMap(image => ['--image', image.path]), '-'];
    return {args,stdin:text};
  },
  response(raw) {
    const records=raw.split('\n').flatMap(line=>{try{return [JSON.parse(line)];}catch{return [];}});
    const message=records.filter(entry=>entry.type==='item.completed'&&entry.item?.type==='agent_message').at(-1);
    if(!message)throw Error('Codex 未返回有效模型回复');
    return JSON.parse(message.item.text);
  },
  quotaExhausted: output => codexQuotaExhausted({message:output}),
};
