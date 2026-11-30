import {currentCodexEngine} from './engine-context.js';
import {execFile} from 'child_process';
import {promisify} from 'util';
import {withCodexConnection} from './stream.js';
const execute=promisify(execFile);
export const codexVersion=(value:unknown)=>typeof value==='string'?value.match(/\b(\d+\.\d+\.\d+(?:[-.][\w.]+)?)/)?.[1]||null:null;
let saved:{key:string;until:number;value:string}|undefined;
export async function installedCodexVersion(force=false):Promise<string> {
  const key=process.env.PATH||'';
  if(!force&&saved?.key===key&&saved.until>Date.now())return saved.value;
  const {stdout}=await execute('codex',['--version'],{timeout:3000,maxBuffer:8192});
  const value=codexVersion(stdout);if(!value)throw Error('无法读取服务器已安装的 Codex 版本');
  saved={key,until:Date.now()+60000,value};return value;
}
/** Preflight before stopping anything. A tab reload must never restart the
 * shared engine or claim a client reconnect upgraded an old engine. */
export async function prepareCodexReload(shared:boolean, managed=false) {
  const installed=managed?null:await installedCodexVersion(true);
  if(managed||shared&&currentCodexEngine().socket) {
    const engine=await withCodexConnection(async(request,server)=>{await request('config/read',{});return codexVersion(server.userAgent);});
    if(!engine)throw Error('无法确认 Codex 服务版本，原会话已保留，请稍后重试');
    if(managed)return engine;
    // A successful native handshake/read permits reconnecting this client.
    // Version differences describe deployment state, not a reason to restart
    // an engine that owns other active tasks. Actual protocol failures abort
    // this preflight before the terminal is touched.
  }
  return installed!;
}
