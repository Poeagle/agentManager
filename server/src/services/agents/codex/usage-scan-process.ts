import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createHash} from 'node:crypto';

type Options={timeoutMs?:number;maxOutputBytes?:number;signal?:AbortSignal};
const processes=new Map<string,Scanner>();
const closing=new Set<Promise<void>>();

// The scanner reads one JSON document and emits exactly one JSON line.
// Keep imports and the SSH session warm, never the previous scan's globals.
export function scannerScript(script:string){
 return `import contextlib,io,sys,gc
program=compile(${JSON.stringify(script)},'<usage-scan>','exec')
stream=sys.stdin
for line in stream:
 output=io.StringIO()
 sys.stdin=io.StringIO(line)
 try:
  with contextlib.redirect_stdout(output):
   exec(program,{'__name__':'__main__'})
 except SystemExit as e:
  if e.code not in (None,0):raise
 finally:
  sys.stdin=stream
 print(output.getvalue().strip(),flush=True)
 del output,line
 gc.collect()`;
}

class Scanner{
 private readonly child:ChildProcessWithoutNullStreams;
 private readonly closed:Promise<void>;
 private idle?:NodeJS.Timeout;
 get busy(){return !!this.pending;}
 private pending?:{finish:(error?:Error)=>void;limit:number;size:number;chunks:string[]};
 constructor(readonly account:string,readonly identity:string,command:string,args:string[],env:NodeJS.ProcessEnv){
  const child=this.child=spawn(command,args,{env,stdio:'pipe'});
  this.closed=new Promise(resolve=>child.once('close',()=>{this.stop();resolve();}));
  child.on('error',()=>this.stop());
  child.stdin.on('error',()=>this.stop());
  child.stderr.resume();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',(chunk:string)=>{
   const request=this.pending;
   if(!request)return this.stop();
   request.size+=Buffer.byteLength(chunk);
   if(request.size>request.limit)return this.stop(new Error('账号文件响应过大'));
   request.chunks.push(chunk);
   const end=chunk.indexOf('\n');
   if(end>=0){
    if(end!==chunk.length-1)return this.stop();
    request.finish();
   }
  });
 }
 stop(error=new Error('用量采集连接中断')){
  if(processes.get(this.account)!==this)return;
  processes.delete(this.account);
  clearTimeout(this.idle);
  this.pending?.finish(error);
  this.child.kill('SIGKILL');
  closing.add(this.closed);
  void this.closed.then(()=>closing.delete(this.closed));
 }
 run(input:string,options:Options){
  if(this.pending)throw Error('账号正在采集');
  clearTimeout(this.idle);
  return new Promise<string>((resolve,reject)=>{
   const abort=()=>this.stop(new Error('用量采集已取消'));
   const timer=setTimeout(()=>this.stop(new Error('账号文件操作超时')),options.timeoutMs??15000);
   const chunks:string[]=[];
   const finish=(error?:Error)=>{
    clearTimeout(timer);
    options.signal?.removeEventListener('abort',abort);
    this.pending=undefined;
    if(error)return reject(error);
    this.idle=setTimeout(()=>this.stop(),135000).unref();
    resolve(chunks.join('').trim());
   };
   this.pending={finish,chunks,size:0,limit:options.maxOutputBytes??768*1024};
   options.signal?.addEventListener('abort',abort,{once:true});
   this.child.stdin.write(input+'\n');
  });
 }
}

export async function residentScan(account:string,command:string,args:string[],env:NodeJS.ProcessEnv,input:string,options:Options){
 if(options.signal?.aborted||input.includes('\n'))throw Error('采集请求无效或已取消');
 const identity=createHash('sha256').update(JSON.stringify([command,args,env.HOME,env.CODEX_HOME,env.AGENTMANAGER_SSH_PASSWORD])).digest('hex');
 let scanner=processes.get(account);
 if(scanner&&scanner.identity!==identity){scanner.stop();scanner=undefined;}
 if(!scanner){
  if(processes.size>=8){
   const idle=[...processes.values()].find(item=>!item.busy);
   if(!idle)throw Error('用量采集进程繁忙');
   idle.stop();
  }
  scanner=new Scanner(account,identity,command,args,env);
  processes.set(account,scanner);
 }
 return scanner.run(input,options);
}

export async function stopResidentScans(){
 for(const scanner of processes.values())scanner.stop();
 await Promise.all(closing);
}
