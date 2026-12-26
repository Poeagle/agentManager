import {usePhonePreviewTap} from '../lib/phone-preview-tap';
import {useTouchPhone} from '../lib/phone-workspace';
import type {CommandLoader,CommandPreview} from '../lib/tool-command';
import {useState} from 'react';
import {AlertCircle,CheckCircle2,LoaderCircle,Search,SquareTerminal} from 'lucide-react';
import type {ConversationMessage} from '../lib/api';
import {ConversationDialogCard} from './ConversationDialogCard';
import {ToolPayload} from './ToolPayload';
import {Dialog} from './Dialog';

type ToolBlock = Extract<NonNullable<ConversationMessage['content_blocks']>[number],{type:'tool_use'}>;
const toolStatuses = {running:'运行中', completed:'完成', failed:'失败'} as const;

interface ToolDetails {
  name?: string;
  status: ToolBlock['status'];
  input?: unknown;
  result?: string;
  summary?: string;
  preview?: CommandPreview;
  loadCommand?: CommandLoader;
}

export function ToolCallDialog({name, status, input, result, summary, preview, loadCommand, onClose}: ToolDetails & {onClose:()=>void}) {
  const [maximized,setMaximized]=useState(false);
  const tap=usePhonePreviewTap(useTouchPhone(),onClose);
  const StatusIcon=status==='running'?LoaderCircle:status==='failed'?AlertCircle:CheckCircle2;
  const toolName = name || '工具名未记录';
  return <Dialog title="工具调用详情" size="image" width={1200} maxWidth="96vw" maximized={maximized} onToggleMaximized={()=>setMaximized(!maximized)} className="conversation-detail-dialog session-chat-tool-dialog"
    maxHeight={maximized?"calc(100dvh - 32px)":"min(90dvh, 960px)"} onClose={onClose}
    actions={<div className="session-chat-tool-heading">
      <span className="session-chat-tool-name" title={name}>{toolName}</span>
      <span className="session-chat-tool-status" data-status={status} aria-live="polite">
        <StatusIcon size={13} aria-hidden="true" className={status==='running'?'motion-safe:animate-spin':undefined}/>
        {toolStatuses[status]}</span>
    </div>}>
    <div className="session-chat-tool-detail" {...tap}>
      <ToolPayload key={preview?.ref} preview={preview} loadCommand={loadCommand} title="传入参数" value={input} summary={summary} empty="暂无参数记录"/>
      <ToolPayload title="输出结果" value={status==='running' && !result ? undefined : result}
        empty={status==='running' ? '等待工具输出…' : '暂无结果记录'} status={status}/>
    </div>
  </Dialog>;
}

export function ConversationToolCall({block,active}:{block:ToolBlock;active?:boolean}) {
  const indicator = block.status === 'running'
    ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true"/>
    : block.status === 'failed' ? <AlertCircle size={13} aria-hidden="true"/> : <CheckCircle2 size={13} aria-hidden="true"/>;
  const ToolIcon = block.name === 'Glob' || block.name === 'Grep' ? Search : SquareTerminal;
  return <div className="session-chat-tool" data-status={block.status}>
    <ConversationDialogCard active={active} title="工具调用详情"
      summary={{icon:<ToolIcon size={14}/>, title:block.name || '调用工具', meta:<>{toolStatuses[block.status]} {indicator}</>}}
      renderDialog={onClose => <ToolCallDialog {...block} onClose={onClose}/>}/>
  </div>;
}
