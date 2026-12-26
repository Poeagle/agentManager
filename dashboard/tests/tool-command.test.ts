import {expect,it,vi} from 'vitest';
import {readToolCommand} from '../src/lib/tool-command';

function connection(){
  const socket=Object.assign(new EventTarget(),{readyState:1,send:vi.fn()});
  const read=(controller=new AbortController())=>readToolCommand(socket as unknown as WebSocket,'reference',controller.signal);
  const reply=(request_id:string,command:string)=>socket.dispatchEvent(new MessageEvent('message',{
    data:JSON.stringify({type:'tool_command_result',request_id,command}),
  }));
  return {socket,read,reply};
}

it('matches concurrent reads by request and releases all listeners after replies',async()=>{
  const {socket,read,reply}=connection();
  const remove=vi.spyOn(socket,'removeEventListener');
  const a=read(),b=read();
  const ids=socket.send.mock.calls.map(([message])=>JSON.parse(message).request_id);
  reply('unrelated','wrong');reply(ids[1],'second');reply(ids[0],'first');
  expect(await Promise.all([a,b])).toEqual(['first','second']);
  expect(remove).toHaveBeenCalledTimes(4);
});

it.each(['disconnect','abort','timeout'])('releases the pending read on %s',async action=>{
  vi.useFakeTimers();
  try{
    const {socket,read}=connection();
    const remove=vi.spyOn(socket,'removeEventListener');
    const controller=new AbortController();
    const outcome=expect(read(controller)).rejects.toThrow('读取失败');
    if(action==='abort')controller.abort();
    if(action==='disconnect')socket.dispatchEvent(new Event('close'));
    if(action==='timeout')vi.advanceTimersByTime(8000);
    await outcome;
    expect(remove).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});
