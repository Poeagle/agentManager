import {Maximize2} from 'lucide-react';
import {useEffect,useMemo,useState,type ReactNode} from 'react';
import {conversationHtmlPreview} from '../lib/conversation-html';
import {useConversationPreviewActive} from './ConversationImagePreview';
import {Dialog} from './Dialog';
import './ConversationHtmlPreview.css';

export default function ConversationHtmlPreview({source,sourceView}:{source:string;sourceView:ReactNode}){
  const preview=useMemo(()=>conversationHtmlPreview(source),[source]);
  const [expanded,setExpanded]=useState(false);
  const [maximized,setMaximized]=useState(false);
  const [showSource,setShowSource]=useState(false);
  const active=useConversationPreviewActive();
  useEffect(()=>{if(!active)setExpanded(false);},[active]);
  if(!preview)return sourceView;

  return <figure className="conversation-html-preview">
    <iframe className="conversation-html-frame" title={preview.title} sandbox="" referrerPolicy="no-referrer"
      srcDoc={preview.srcDoc} loading="lazy"/>
    <div className="conversation-html-actions">
      <button type="button" aria-expanded={showSource} onClick={()=>setShowSource(!showSource)}>
        {showSource ? '收起 HTML 源码' : '查看 HTML 源码'}
      </button>
      <button type="button" aria-label="放大网页预览" title="放大网页预览" onClick={()=>{setMaximized(false);setExpanded(true);}}>
        <Maximize2 size={14}/>
      </button>
    </div>
    {showSource&&sourceView}
    {expanded&&active&&<Dialog title={preview.title} size="image" width={1200} maxWidth="96vw" onClose={()=>setExpanded(false)}
      maximized={maximized} onToggleMaximized={()=>setMaximized(value=>!value)}>
      <iframe className="conversation-html-frame conversation-html-frame-expanded" title={preview.title} sandbox=""
        referrerPolicy="no-referrer" srcDoc={preview.srcDoc} style={maximized?{height:0,flex:1}:undefined}/>
    </Dialog>}
  </figure>;
}
