import {withCodexConnection,type CodexRequest} from './stream.js';

export class OversizedFrame extends Error {}
export class OversizedSummary extends Error {}

/** A truncated activity baseline can never establish absence of a receipt.
 * Only retain correlation data and a final-answer marker, never tool output. */
export async function readReceiptTurns(request:CodexRequest,threadId:string,limit:number,paged:boolean) {
  if(!paged){
    try{return await request('thread/turns/list',{threadId,limit,itemsView:'summary'});}
    catch(error){if(error instanceof OversizedFrame)throw new OversizedSummary();throw error;}
  }
  const params={threadId,limit,itemsView:'notLoaded'};
  const turns=await request('thread/turns/list',params);
  if(!Array.isArray(turns?.data)||turns.data.length>limit)throw Error('原生轮次读取不完整');
  const signature=(data:any[])=>JSON.stringify(data.map(({id,status})=>[id,status]));
  const before=signature(turns.data);
  let remaining=128;
  for(const turn of turns.data){
    if(!turn.id||turn.items?.length)throw Error('无法确认原生轮次元数据');
    const seen=new Set<string>();
    const items=[];
    let cursor:string|undefined;
    do {
      if(--remaining<0)throw Error('核对原生回执超出分页上限');
      const page=await request('thread/items/list',{threadId,turnId:turn.id,limit:4,sortDirection:'asc',...cursor?{cursor}:{}});
      if(!Array.isArray(page?.data)||page.data.length>4)throw Error('原生回执分页无效');
      for(const entry of page.data){
        const item=entry?.item??entry;
        if(typeof item?.type!=='string')throw Error('原生回执缺失');
        if(item.type==='userMessage')items.push({type:item.type,clientId:item.clientId});
        if(item.type==='agentMessage'&&item.phase==='final_answer'&&item.delivery!=='async'&&
          !(Array.isArray(item.questions)&&item.questions.length)&&item.text?.trim())
          items.push({type:item.type,phase:item.phase,text:'present'});
      }
      cursor=page.nextCursor??undefined;
      if(cursor!==undefined){
        if(typeof cursor!=='string'||!cursor||seen.has(cursor))throw Error('原生回执分页未前进');
        seen.add(cursor);
      }
    }while(cursor);
    turn.items=items;
  }
  if(signature((await request('thread/turns/list',params)).data)!==before)throw Error('核对期间原生轮次已变化');
  return turns;
}

// Reconnect only for an oversized read before any dispatch. A lost write
// acknowledgement is reconciled separately and must never replay the action.
export async function withReceiptConnection<T>(action:(request:CodexRequest,paged:boolean)=>Promise<T>){
  try{return await withCodexConnection(request=>action(request,false));}
  catch(error){
    if(!(error instanceof OversizedSummary))throw error;
    return withCodexConnection(request=>action(request,true));
  }
}
