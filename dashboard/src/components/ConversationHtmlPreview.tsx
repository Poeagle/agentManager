import {Maximize2} from 'lucide-react';
import {useEffect,useMemo,useState,type ReactNode} from 'react';
import {conversationHtmlPreview} from '../lib/conversation-html';
import {useConversationPreviewActive} from './ConversationImagePreview';
import {Dialog} from './Dialog';
import './ConversationHtmlPreview.css';

export default function ConversationHtmlPreview({source,sourceView}:{source:string;sourceView:ReactNode}){
  const preview=useMemo(()=>conversationHtmlPreview(source),[source]);
  const [expanded,setExpanded]=useState(false);
  const [showSource,setShowSource]=useState(false);
  const active=useConversationPreviewActive();
  useEffect(()=>{if(!active)setExpanded(false);},[active]);
  if(!preview)return sourceView;

  return <figure className="conversation-html-preview">
    <figcaption>
      <span>{preview.title}</span>
      <button type="button" aria-label="放大网页预览" title="放大网页预览" onClick={()=>setExpanded(true)}>
        <Maximize2 size={14}/>
      </button>
    </figcaption>
    <iframe className="conversation-html-frame" title={preview.title} sandbox="" referrerPolicy="no-referrer"
      srcDoc={preview.srcDoc} loading="lazy"/>
    <details onToggle={event=>setShowSource(event.currentTarget.open)}>
      <summary>查看 HTML 源码</summary>
      {showSource&&sourceView}
    </details>
    {expanded&&active&&<Dialog title={preview.title} size="image" width={1200} maxWidth="96vw" onClose={()=>setExpanded(false)}>
      <iframe className="conversation-html-frame conversation-html-frame-expanded" title={preview.title} sandbox=""
        referrerPolicy="no-referrer" srcDoc={preview.srcDoc}/>
    </Dialog>}
  </figure>;
}
