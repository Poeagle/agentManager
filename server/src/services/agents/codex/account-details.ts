import {createHash} from 'crypto';
import {getDb} from '../../../db/index.js';
import {config} from '../../../config.js';
import {accountCommand,localCommandInput} from './account-transport.js';
import {nativeEngineConfig} from './native-engine-config.js';
import {inspectNativeCodexEngine} from './native-engine.js';
import {userInfo} from 'os';
import {getCodexEnvironment,environmentConnection,engineForEnvironment} from './environments.js';
import {runInCodexEngine} from './engine-context.js';
import {withCodexConnection} from './stream.js';
import {readEngineModelsForEnvironment} from './controls.js';

// Cache the bounded output of the installation probe, never authentication,
// runtime RPCs, transport credentials or a caller-specific response.
const probes=new WeakMap<ReturnType<typeof getDb>,Map<string,{until:number;value:Promise<string>}>>();
export function invalidateAccountProbes(){
  probes.delete(getDb());
}
function probe(key:string,force:boolean,load:()=>Promise<string>){
  const db=getDb();
  const cache=probes.get(db)??new Map();
  probes.set(db,cache);
  const hit=cache.get(key);
  if(!force&&hit&&hit.until>Date.now())return hit.value;
  const value=load().then(text=>{
    JSON.parse(text);
    return text;
  }).catch(error=>{
    if(cache.get(key)?.value===value)cache.delete(key);
    throw error;
  });
  if(cache.size>=32)cache.delete(cache.keys().next().value!);
  cache.set(key,{value,until:Date.now()+10000});
  return value;
}

/** Read only the selected account. Raw auth/config documents are never returned. */
export async function readCodexAccountDetails(id:string,force=false) {
  const environment=getCodexEnvironment(id);
  if(environment.kind!=='account'&&environment.kind!=='native')throw Object.assign(Error('此详情接口仅适用于 Codex 登录账号'),{statusCode:400});
  const engine=await engineForEnvironment(id);
  const native=environment.kind==='native';
  const connection=native?{codexCommand:nativeEngineConfig().command,codexHome:process.env.CODEX_HOME||'',username:userInfo().username}:environment.connection!;
  const tag=createHash('sha256').update(config.dbPath+':'+id).digest('hex').slice(0,12);
  const metadataScript=`import os,pathlib,shutil,subprocess,json,sys,urllib.parse
home=pathlib.Path.home()
os.environ['PATH']=str(home/'.local/bin')+':/usr/local/bin:/usr/bin:/bin:'+os.environ.get('PATH','')
command=shutil.which(${JSON.stringify(connection.codexCommand)})
if not command:sys.exit('CODEX_NOT_FOUND')
result=subprocess.run([command,'--version'],capture_output=True,text=True,timeout=5)
if result.returncode:sys.exit('CODEX_NOT_FOUND')
directory=pathlib.Path(${JSON.stringify(connection.codexHome||engine.accountHome||'')}) if ${JSON.stringify(connection.codexHome||engine.accountHome||'')} else home/'.codex'
path=directory/'config.toml';settings={};notice=None
try:
 import tomllib
 if path.is_file():
  if path.stat().st_size>1048576:raise ValueError('configuration exceeds 1 MiB')
  parsed=tomllib.loads(path.read_text())
  for key in ['model','model_provider','model_reasoning_effort','approval_policy','sandbox_mode']:
   value=parsed.get(key)
   if isinstance(value,str):settings[key]=value[:500]
  window=parsed.get('model_context_window')
  if type(window) is int and 0<window<=9007199254740991:settings['model_context_window']=window
  provider=parsed.get('model_providers',{}).get(parsed.get('model_provider',''),{})
  if isinstance(provider,dict) and isinstance(provider.get('base_url'),str):
   url=urllib.parse.urlsplit(provider['base_url']);settings['base_url']=urllib.parse.urlunsplit((url.scheme,url.hostname or '','','',''))[:500]
except Exception:notice='暂时无法读取或解析 config.toml，其他详情仍可查看'
pid=None
try:pid=int((home/'.agentmanager-codex'/${JSON.stringify(tag)}/'pid').read_text())
except (OSError,ValueError):pass
print(json.dumps({'executable':command,'version':result.stdout.strip()[:200],'home':str(directory),'config':{'path':str(path),'exists':path.is_file(),'notice':notice},'settings':settings,'pid':pid}))`;
  const key=JSON.stringify([id,engine.socket,engine.accountHome,native?connection:environment.connection]);
  const [raw,pid,[auth,runtime]]=await Promise.all([
    probe(key,force,()=>native?localCommandInput(metadataScript,''):accountCommand(environmentConnection(environment),metadataScript,15000)),
    native?Promise.resolve(inspectNativeCodexEngine()).then(state=>state.pid):null,
    runInCodexEngine(engine,()=>withCodexConnection(request=>Promise.all([
      request('account/read',{}),request('config/read',{}).catch(()=>null),
    ]))),
  ]);
  const metadata=JSON.parse(raw);
  if(native)metadata.pid=pid;
  const models=await readEngineModelsForEnvironment(id,force,auth.account?.type==='chatgpt');
  const text=(value:unknown)=>typeof value==='string'?value.slice(0,500):null;
  const live=runtime?.config,provider=live?.model_providers?.[live?.model_provider];
  const safeUrl=(value:unknown)=>{if(typeof value!=='string')return null;try{const url=new URL(value);if(!['http:','https:'].includes(url.protocol))return null;url.username='';url.password='';url.search='';url.hash='';return url.toString().slice(0,500);}catch{return null;}};
  const settings=Object.fromEntries(['model','model_provider','model_reasoning_effort','approval_policy','sandbox_mode'].map(key=>[key,text(live?.[key])??text(metadata.settings?.[key])]));
  settings.base_url=safeUrl(provider?.base_url)??text(metadata.settings?.base_url);
  const window=[live?.model_context_window,metadata.settings?.model_context_window].find(value=>Number.isSafeInteger(value)&&value>0);
  settings.model_context_window=window===undefined?null:String(window);
  return {
    id,system_user:connection.username,checked_at:new Date().toISOString(),
    executable:text(metadata.executable),version:text(metadata.version),home:text(metadata.home),
    engine:{state:'connected',pid:Number.isSafeInteger(metadata.pid)?metadata.pid:null},
    authentication:{status:auth.account?'authenticated':auth.requiresOpenaiAuth===false?'not_applicable':'unauthenticated',type:text(auth.account?.type),email:text(auth.account?.email),plan:text(auth.account?.planType)},
    config:{path:text(metadata.config?.path),exists:metadata.config?.exists===true,notice:live?null:text(metadata.config?.notice)},
    settings,
    models,
  };
}
