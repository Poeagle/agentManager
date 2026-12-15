import {formatDisplayTimestamp} from '../lib/display-clock';
import {Layers} from 'lucide-react';
import {Dialog} from './Dialog';
import {ConversationDialogCard} from './ConversationDialogCard';
import {ConversationMessageAttachments} from './ConversationAttachments';
import {ConversationQuote} from './ConversationQuote';
import {splitQuotedInput} from '../lib/conversation-quote';
import type {ConversationMessage} from '../lib/api';

export function ConversationBatchCard({parts,sentAt,projectId,projectPath,onOpenFile,agentName,onQuoteJump}:{
  sentAt?:string|null;parts:NonNullable<ConversationMessage['batch']>;projectId:string|null;projectPath?:string;
  onOpenFile?:(path:string)=>void;agentName:string;onQuoteJump:(messageId:string)=>void;
}) {
  const entries=parts.map(part=>splitQuotedInput(part.text,part.attachments));
  const preview=entries.map(part=>part.text||part.attachments.map(attachment=>attachment.name).join('、')).join(' · ');
  const title=`批量消息 · ${parts.length} 条`;
  return <ConversationDialogCard title={title} summary={{icon:<Layers size={14}/>,label:`批量消息 ${parts.length} 条`,title:preview}}
    renderDialog={close=><Dialog title={title} size="lg" className="conversation-message-dialog" onClose={close}
      actions={<time dateTime={sentAt||undefined} title="发送时间">{formatDisplayTimestamp(sentAt)}</time>}>
      <div className="conversation-batch-details">{entries.map((part,index)=><section className="conversation-text" key={index} aria-label={`第 ${index+1} 条消息`}>
        <header>消息 {index+1}</header>
        {part.quote&&<ConversationQuote quote={part.quote} agentName={agentName} onJump={id=>{close();onQuoteJump(id);}}/>}
        <ConversationMessageAttachments detail text={part.text} items={part.attachments} projectId={projectId} projectPath={projectPath} onOpenFile={onOpenFile}/>
      </section>)}</div>
    </Dialog>}/>
}
