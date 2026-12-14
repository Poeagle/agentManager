import {AlertCircle,CheckCircle2,LoaderCircle,Search,SquareTerminal} from 'lucide-react';
import type {ConversationMessage} from '../lib/api';
import {ConversationDialogCard} from './ConversationDialogCard';
import {Dialog} from './Dialog';

type ToolBlock = Extract<NonNullable<ConversationMessage['content_blocks']>[number],{type:'tool_use'}>;
const toolStatuses = {running:'运行中', completed:'完成', failed:'失败'} as const;

interface ToolDetails {
  name?: string;
  status: ToolBlock['status'];
  input?: unknown;
  result?: string;
}

function formatToolValue(value: unknown) {
  if (typeof value !== 'string') return JSON.stringify(value, null, 2);
  if (!/^\s*[\[{]/.test(value)) return value;
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

export function ToolCallDialog({name, status, input, result, onClose}: ToolDetails & {onClose:()=>void}) {
  const args = formatToolValue(input);
  const toolName = name || '工具名未记录';
  return <Dialog title="工具调用详情" size="image" width={760} className="conversation-detail-dialog session-chat-tool-dialog"
    maxHeight="calc(100dvh - 2 * clamp(24px, 6dvh, 64px))" onClose={onClose}
    actions={<div className="session-chat-tool-heading">
      <span className="session-chat-tool-name" title={name}>{toolName}</span>
      <span className="session-chat-tool-status" data-status={status} aria-live="polite">{toolStatuses[status]}</span>
    </div>}>
    <div className="session-chat-tool-detail">
      <section aria-label="传入参数">
        <h4>传入参数</h4>
        {args === undefined ? <p>暂无参数记录</p> : <pre>{args || '空文本'}</pre>}
      </section>
      <section aria-label="输出结果">
        <h4>输出结果</h4>
        {result === undefined || status === 'running' && !result
          ? <p>{status === 'running' ? '等待工具输出…' : '暂无结果记录'}</p>
          : <pre>{formatToolValue(result) || '无输出'}</pre>}
      </section>
    </div>
  </Dialog>;
}

export function ConversationToolCall({block,active}:{block:ToolBlock;active:boolean}) {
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
