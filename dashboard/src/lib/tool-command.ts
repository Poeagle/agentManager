export interface CommandPreview {
  head:string;
  tail?:string;
  cwd?:string;
  ref?:string;
}

export type CommandLoader=(ref:string,signal:AbortSignal)=>Promise<string>;

let commandSequence=0;

// This reply is private to the requesting socket, outside the ordered activity stream.
export function readToolCommand(socket:WebSocket|null,ref:string,signal:AbortSignal):Promise<string>{
  return new Promise((resolve,reject)=>{
    if(!socket||socket.readyState!==1||signal.aborted)return reject(new Error('连接已断开'));
    const request_id='command-'+(++commandSequence);
    const cleanup=()=>{
      clearTimeout(timer);
      socket.removeEventListener('message',receive);
      socket.removeEventListener('close',fail);
      signal.removeEventListener('abort',fail);
    };
    const fail=()=>{cleanup();reject(new Error('命令读取失败'));};
    const receive=(event:MessageEvent)=>{
      let frame;
      try{frame=JSON.parse(event.data);}catch{return;}
      if(frame?.type!=='tool_command_result'||frame.request_id!==request_id)return;
      cleanup();
      if(typeof frame.command==='string')resolve(frame.command);
      else reject(new Error('完整命令已不可用'));
    };
    const timer=setTimeout(fail,8000);
    signal.addEventListener('abort',fail);
    socket.addEventListener('message',receive);
    socket.addEventListener('close',fail);
    try{socket.send(JSON.stringify({type:'tool_command',request_id,ref}));}catch{fail();}
  });
}
