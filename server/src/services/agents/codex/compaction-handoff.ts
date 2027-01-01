import {open,stat} from 'node:fs/promises';
import {automaticConversationContext} from '../../../shared/conversation-context.js';
import type {AgentContext} from '../types.js';
import type {AgentCompaction} from '../events.js';
import {currentCodexEngine, runInCodexEngine} from './engine-context.js';
import {environmentRollout,forgetEnvironmentRollout} from './account-files.js';
import {withCodexConnection} from './stream.js';
import {prepareFreshCodexConversation} from './actions.js';
import {joinFreshProbe} from './fresh-reservation.js';
import {inheritedTurn} from './compaction.js';

const MAX_TAIL=32*1024*1024;
const regenerated=new Set([
  'model.base_instructions','host_skills.instructions','permissions.instructions',
  'tools.deferred_namespaces','multi_agent.role_instructions','multi_agent.mode_instructions',
  'environments.environment_context',
]);
const failed=()=>Error('无法确认原生压缩记录完整，原会话已保留');
const signature=(s:import('node:fs').Stats)=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join('/');

// The host delivers pending knowledge changes at idle, after task_complete.
// Carry only this complete developer notice across the boundary.
function idleKnowledgeNotice(item:any) {
  if(item.type!=='message'||item.role!=='developer'||!Array.isArray(item.content)||item.content.length!==1)return false;
  const part=item.content[0];
  return part?.type==='input_text'&&typeof part.text==='string'&&
    automaticConversationContext(part.text)?.kind==='knowledge_update';
}

// Stop at the newest checkpoint. Reading the whole journal on every rotation
// would make the cutover depend on the length of the pre-compaction history.
async function checkpoint(path:string,id:string,event:AgentCompaction) {
  const file=await open(path,'r');
  try {
    const info=await file.stat();
    const head=Buffer.alloc(Math.min(info.size,4096));
    await file.read(head,0,head.length,0);
    const first=head.toString('utf8').split('\n',1)[0];
    if(!/"type"\s*:\s*"session_meta"/.test(first)||/"id"\s*:\s*"([^"]+)"/.exec(first)?.[1]!==id)throw failed();
    const tail:any[]=[];
    const fragments:Buffer[]=[];
    let offset=info.size,receipt=false,ended=false;
    const limit=Math.max(0,info.size-MAX_TAIL);
    while(offset>limit){
      const size=Math.min(256*1024,offset-limit);
      offset-=size;
      const block=Buffer.allocUnsafe(size);
      if((await file.read(block,0,size,offset)).bytesRead!==size)throw failed();
      if(offset+size===info.size&&block[size-1]!==10)throw failed();
      let end=block.length;
      while(end){
        const boundary=block.lastIndexOf(10,end-1);
        if(boundary<0&&offset>0)break;
        const prefix=block.subarray(boundary+1,end);
        const line=fragments.length?Buffer.concat([prefix,...fragments.reverse()]):prefix;
        fragments.length=0;
        end=boundary<0?0:boundary;
        if(!line.length)continue;
        const record=JSON.parse(line.toString('utf8'));
        const p=record?.payload;
        if(!p||typeof p!=='object'||(p.thread_id&&p.thread_id!==id))throw failed();
        if(record.type==='event_msg'){
          if(p.type==='thread_rolled_back'||p.type==='turn_aborted')throw failed();
          if(!ended&&(p.type==='task_started'||p.type==='user_message'))throw failed();
          if(p.type==='task_complete')ended=true;
          if(p.type==='item_completed'&&p.item?.type==='ContextCompaction'){
            if(p.item.id!==event.id||!ended)throw failed();
            receipt=true;
          }
        }
        if(record.type==='response_item'){
          if(tail.length>=8192||(!ended&&!idleKnowledgeNotice(p)))throw failed();
          tail.push(p);
        }
        if(record.type!=='compacted')continue;
        const timestamp=Date.parse(record.timestamp);
        const start=Date.parse(event.started_at??event.completed_at??'');
        const finish=Date.parse(event.completed_at??'');
        const items=p.replacement_history;
        if(!receipt||![timestamp,start,finish].every(Number.isFinite)||timestamp<start-2000||timestamp>finish+2000||
           !Array.isArray(items)||!items.length||items.length+tail.length>8192)throw failed();
        if(!items.some(item=>item?.type==='compaction'&&item.encrypted_content||
          item?.type==='message'&&item.role==='user'&&item.content?.some((c:any)=>c?.text&&
            (c.text===p.message||c.text.startsWith('<COMPACTION_SUMMARY>')))))throw failed();
        // Only the model-facing items survive. Never import the envelope,
        // accounting, event stream or old session metadata into the new file.
        const seed=[...items,...tail.reverse()].filter(item=>{
          // A new thread supplies its own environment and host instructions.
          if(item?.type==='additional_tools'&&item.role==='developer')return false;
          if(item?.type!=='message')return true;
          const kinds=item.internal_chat_message_metadata_passthrough?.content_item_kinds;
          return !(Array.isArray(kinds)&&kinds.length&&kinds.every(kind=>regenerated.has(kind)));
        }).map(item=>{
          if(typeof item?.type!=='string'||!item.type)throw failed();
          const kinds=item.internal_chat_message_metadata_passthrough?.content_item_kinds;
          return {...item,internal_chat_message_metadata_passthrough:{
            ...(Array.isArray(kinds)?{content_item_kinds:kinds}:{}),turn_id:inheritedTurn,
          }};
        });
        if(!seed.length)throw failed();
        return {seed,version:signature(info)};
      }
      if(end)fragments.push(block.subarray(0,end));
    }
    throw failed();
  } finally {await file.close();}
}

export async function prepareCompacted(context:AgentContext,event:AgentCompaction,lifetime:AbortSignal) {
  const engine=currentCodexEngine(),threadId=context.nativeId!;
  const joined=joinFreshProbe(threadId);
  const request=await withCodexConnection(async rpc=>rpc,lifetime);
  async function source(){
    const [path,{thread},queue]=await Promise.all([
      environmentRollout(context,engine,true),
      request('thread/read',{threadId}),request('thread/queue/list',{threadId,limit:1}),
    ]);
    if(thread?.id!==threadId||thread.status?.type!=='idle'||!Array.isArray(queue?.data)||queue.data.length||queue.nextCursor)
      throw Error('原生会话未空闲或仍有排队输入');
    if(!path)throw failed();
    return path;
  }
  const path=await source();
  const {seed,version}=await checkpoint(path,threadId,event);
  return (launch:AgentContext)=>runInCodexEngine(engine,async()=>{
    const skills=launch.platformSkillInstructions;
    const items=skills?seed.filter(item=>!(item.type==='message'&&item.role==='developer'&&
      item.content?.length===1&&item.content[0]?.text===skills)):seed;
    const verifySource=()=>runInCodexEngine(engine,async()=>{
      if(await source()!==path||signature(await stat(path))!==version)throw failed();
    });
    const nativeId=await prepareFreshCodexConversation(threadId,context.projectPath!,undefined,undefined,
      launch.platformToolEnvironment,skills,undefined,{items,request,joined});
    // After a rollback there is no database route for the staged ID. Retain
    // the preparing engine so cleanup cannot cross accounts or providers.
    const discard=()=>runInCodexEngine(engine,()=>withCodexConnection(async request=>{
      if(nativeId===threadId)throw failed();
      await request('thread/delete',{threadId:nativeId});
      await forgetEnvironmentRollout(engine.environmentId??context.session.agent_environment_id??'native',nativeId);
    }));
    return {nativeId,verifySource,discard};
  });
}
