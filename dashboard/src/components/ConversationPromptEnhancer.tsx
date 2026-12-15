import {useEffect,useRef,useState} from 'react';
import {LoaderCircle} from 'lucide-react';
import {api} from '../lib/api';
import {Dialog} from './Dialog';
import {copyConversationText} from './ConversationMarkdown';
import './ConversationPromptEnhancer.css';

import type {DraftAttachment} from '../lib/conversation-attachments';

/** Optimize the active chat draft; preview and explicit apply never submit it. */
export function ConversationPromptEnhancer({sessionId,active,canEdit,value,onApply,attachments=[]}:{sessionId:string;active:boolean;canEdit:boolean;value:string;onApply:(text:string)=>void;attachments?:DraftAttachment[]}) {
  const current=useRef({value,onApply,attachments});current.current={value,onApply,attachments};
  const signature=(items:DraftAttachment[])=>JSON.stringify(items.map(({id,path,name,status})=>[id,path,name,status]));
  const [preview,setPreview]=useState<{original:string;result:string;loading:boolean;error:string;rounds?:number;copied?:boolean;attachmentSignature?:string;attachmentNames?:string[];warnings?:string[]}|null>(null);
  const controller=useRef<AbortController|null>(null);
  function close(){controller.current?.abort();controller.current=null;setPreview(null);}
  useEffect(()=>{
    if(!active){close();return;}
    function enhance(event:Event){
      if((event as CustomEvent).detail?.sessionId!==sessionId)return;
      controller.current?.abort();const original=current.current.value, items=current.current.attachments;
      const attachmentSignature=signature(items),attachmentNames=items.map(item=>item.name);
      if(items.some(item=>item.status!=='ready'||!item.path)){setPreview({original,result:'',loading:false,error:'请等待所有附件上传完成后再优化。',attachmentSignature,attachmentNames});return;}
      if(!canEdit||(!original.trim()&&!items.length)){setPreview({original,result:'',loading:false,error:canEdit?'请先在对话输入框填写要优化的文字。':'当前会话暂不可编辑。'});return;}
      const request=new AbortController();controller.current=request;setPreview({original,result:'',loading:true,error:'',attachmentSignature,attachmentNames});
      void api.promptEnhancer.enhance({session_id:sessionId,prompt:original.trim()?original:'请查看附件。',attachments:items.map(item=>({kind:item.kind,name:item.name,path:item.path!}))},request.signal).then(result=>{
        if(request.signal.aborted)return;
        setPreview({original,result:result.prompt,loading:false,error:result.prompt.trim()?'':'优化模型返回了空内容，原输入已保留。',rounds:result.context?.included_rounds,warnings:result.warnings,attachmentSignature,attachmentNames});
      }).catch(error=>{if(!request.signal.aborted)setPreview({original,result:'',loading:false,error:error instanceof Error?error.message:'提示词优化失败',attachmentSignature,attachmentNames});});
    }
    window.addEventListener('agentmanager:enhance-native-prompt',enhance);
    return()=>{window.removeEventListener('agentmanager:enhance-native-prompt',enhance);controller.current?.abort();};
  },[active,sessionId,canEdit]);
  if(!preview||!active)return null;
  const changed=value!==preview.original||signature(attachments)!==(preview.attachmentSignature??signature([]));
  return <Dialog title="优化当前输入" size="lg" onClose={close}>
    <div className="prompt-enhancer-panels">
      <section className="prompt-enhancer-panel" aria-label="原始输入">
        <header className="prompt-enhancer-panel-header">原始输入</header>
        <pre className="prompt-enhancer-original conversation-text" tabIndex={0}>{preview.original || '尚未输入文字'}</pre>
      </section>
      <section className="prompt-enhancer-panel" aria-label="优化结果" aria-busy={preview.loading}>
        <header className="prompt-enhancer-panel-header">
          <span>优化结果</span>
          {preview.rounds !== undefined && <span className="prompt-enhancer-context">
            {preview.rounds ? `已参考最近 ${preview.rounds} 轮对话` : '本次仅参考当前输入'}
          </span>}
        </header>
        {preview.loading
          ? <div className="prompt-enhancer-progress" role="status">
              <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              <span>正在优化…</span>
            </div>
          : <textarea
              className="prompt-enhancer-result"
              aria-label="优化结果"
              value={preview.result}
              placeholder="优化后的文字会显示在这里"
              onChange={event => setPreview({...preview, result: event.target.value, copied: false})}
            />}
      </section>
    </div>
    {!!preview.attachmentNames?.length && <p className="prompt-enhancer-note">附件将保留在输入框 · {preview.attachmentNames.join('、')}</p>}
    {preview.warnings?.map(warning => <p key={warning} role="status" className="prompt-enhancer-note">{warning}</p>)}
    {preview.error && <p role="alert" className="session-chat-error mt-3">{preview.error}</p>}
    {changed && <p role="status" className="prompt-enhancer-note">输入已变化，请关闭后重新优化，当前草稿已保留。</p>}
    <footer className="conversation-dialog-actions">
      <button type="button" className="conversation-action-button" onClick={close}>取消</button>
      <button type="button" className="conversation-action-button" disabled={!preview.result.trim()||preview.loading} onClick={()=>void copyConversationText(preview.result).then(()=>setPreview(current=>current===preview?{...preview,copied:true}:current)).catch(()=>setPreview(current=>current===preview?{...preview,error:'复制失败，请手动选择结果复制。'}:current))}>{preview.copied?'已复制':'复制优化结果'}</button>
      <button type="button" className="conversation-action-button conversation-action-button--primary" disabled={!canEdit||changed||!preview.result.trim()||preview.loading} onClick={()=>{current.current.onApply(preview.result);close();}}>应用到输入框</button>
    </footer>
  </Dialog>;
}
