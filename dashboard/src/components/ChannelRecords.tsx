import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import { ReadingToolButton } from './ReadingToolButton';
import {History} from 'lucide-react';
import {Dialog} from './Dialog';
import {MarkdownDocument} from './MarkdownContent';
import {ConversationImagePreviewRoot} from './ConversationImagePreview';
import {AiMessageImages} from './AiMessageImages';
import {platformAiApi} from '../lib/platform-ai';

const tabs = ['通知记录','历史对话','历史任务'] as const;
const border = {borderColor:'var(--border)'};
const muted = {color:'var(--text-secondary)'};
const states: Record<string,string> = {
  reported_complete:'agent 已回复', superseded:'已有后续指令', cancelled:'已取消', failed:'失败',
  pending:'待投递', sending:'投递中', sent:'已投递', suspended:'已暂停', uncertain:'待核对',
};
const time = (value:string) => new Date(value.includes('T') ? value : value.replace(' ','T')+'Z').toLocaleString();

export function ChannelRecords({compact=false}:{compact?:boolean}) {
  const [tab,setTab] = useState<typeof tabs[number]>();
  return <>
    {compact ? <ReadingToolButton aria-label="通知记录" aria-haspopup="dialog" onClick={()=>setTab(tabs[0])}>
      <History size={14} aria-hidden="true"/>
    </ReadingToolButton> : <button type="button" className="workspace-header-button shrink-0 whitespace-nowrap border" title="通知记录" aria-label="通知记录" style={border} onClick={()=>setTab(tabs[0])}>
      <History size={14} aria-hidden="true" /><span className="hidden sm:inline">通知记录</span>
    </button>}
    {tab && <Dialog title="我的记录" onClose={()=>setTab(undefined)} size="lg">
      <nav aria-label="记录分类" className="flex shrink-0 gap-1 border-b p-2" style={border}>
        {tabs.map(label=><button key={label} className="rounded-md px-2 py-1 text-sm" aria-current={tab===label?'page':undefined}
          style={tab===label?{background:'var(--bg-tertiary)',fontWeight:600}:muted} onClick={()=>setTab(label)}>{label}</button>)}
      </nav>
      <div className="min-h-0 overflow-auto break-words px-4 pb-3 text-sm" style={{height:'min(65dvh, 600px)',overflowWrap:'anywhere'}}>
        {tab==='通知记录' ? <Deliveries/> : tab==='历史任务' ? <Tasks/> : <Archive/>}
      </div>
    </Dialog>}
  </>;
}

function Status({error,count}:{error:Error|null;count?:number}) {
  if (error) return <p role="alert" className="py-3">{error.message}</p>;
  return count ? null : <p role="status" className="py-4" style={muted}>{count===0?'暂无记录':'加载中…'}</p>;
}

function Deliveries() {
  const query=useQuery({queryKey:['platform-ai-deliveries'],queryFn:platformAiApi.deliveries,refetchInterval:10000});
  return <>
    <Status error={query.error} count={query.data?.deliveries.length}/>
    {query.data?.deliveries.map(item=><div key={item.id} className="border-b py-2" style={border}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span>{item.channel_name || '网页'} · {states[item.status] || item.status}</span>
        <span className="text-xs" style={muted}>尝试 {item.attempts} 次 · {time(item.created_at)}</span>
      </div>
      {item.error && <p className="mt-1 text-xs">{item.error}</p>}
    </div>)}
  </>;
}

function Tasks() {
  const query=useQuery({queryKey:['platform-ai-tasks'],queryFn:platformAiApi.tasks});
  return <>
    <p className="pt-3 text-xs" style={muted}>旧版任务记录仅供查阅，状态已停止更新。</p>
    <Status error={query.error} count={query.data?.tasks.length}/>
    {query.data?.tasks.map(item=><article key={item.id} className="space-y-1 border-b py-3" style={border}>
      <div className="text-xs" style={muted}>{states[item.status] || item.status} · {time(item.updated_at)}</div>
      <p className="whitespace-pre-wrap font-medium">{item.requirement}</p>
      {item.summary && <p>{item.summary}</p>}
      {item.evidence && <details><summary className="cursor-pointer">结果依据</summary><MarkdownDocument content={item.evidence}/></details>}
    </article>)}
  </>;
}

function Archive() {
  const [selected,setSelected]=useState('');
  const list=useQuery({queryKey:['platform-ai-archive'],queryFn:platformAiApi.conversations});
  const id=selected || list.data?.conversations[0]?.id;
  const detail=useQuery({queryKey:['platform-ai-archive',id],enabled:!!id,queryFn:({signal})=>platformAiApi.conversation(id!,signal)});
  return <ConversationImagePreviewRoot>
    <Status error={list.error} count={list.data?.conversations.length}/>
    {id && <>
      <label className="block py-3 text-xs" style={muted}>旧版网页对话（只读）
        <select className="mt-1 block w-full rounded border p-2 text-sm" style={{...border,background:'var(--bg-primary)',color:'var(--text-primary)'}}
          value={id} onChange={event=>setSelected(event.target.value)}>
          {list.data?.conversations.map(chat=><option value={chat.id} key={chat.id}>{chat.title || chat.id}</option>)}
        </select>
      </label>
      <Status error={detail.error} count={detail.data?.messages.length}/>
      {detail.data?.messages.map(item=><article className="border-t py-3" style={border} key={item.id}>
        <div className="mb-1 text-xs" style={muted}>{item.role==='user'?'我':item.role==='notice'?'通知':'旧版助手'} · {time(item.created_at)}</div>
        {item.role==='user'?<p className="whitespace-pre-wrap">{item.content}</p>:<MarkdownDocument content={item.content}/>}
        <AiMessageImages attachments={item.attachments}/>
        {item.error && <p className="text-xs" style={muted}>{item.error}</p>}
      </article>)}
    </>}
  </ConversationImagePreviewRoot>;
}
