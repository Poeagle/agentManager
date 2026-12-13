import {useState,type ReactNode} from 'react';
import {ConversationCardSummary,type ConversationCardHeading} from './ConversationCard';
import {Dialog} from './Dialog';

/** Compact conversation entry with a centered, scrollable detail view. */
type Props={title:string;summary:ConversationCardHeading|string;children?:ReactNode;actions?:ReactNode;active?:boolean;dialogClassName?:string;dialogWidth?:number;
  onClose?:()=>void;renderDialog?:(onClose:()=>void)=>ReactNode};
export function ConversationDialogCard(props:Props) {
  return <DialogCardState key={props.active===false?'inactive':'active'} {...props}/>;
}
function DialogCardState({title,summary,children,actions,active=true,dialogClassName,dialogWidth=1120,renderDialog,onClose}:Props) {
  const [open,setOpen]=useState(false);
  const close=()=>{setOpen(false);onClose?.();};
  return <>
    <button type="button" className="conversation-card-trigger" aria-haspopup="dialog" aria-expanded={open&&active} onClick={()=>setOpen(true)}>
      {typeof summary === 'string' ? summary : <ConversationCardSummary {...summary}/>}
    </button>
    {open&&active&&(renderDialog ? renderDialog(close) : <Dialog
      title={title}
      size="image"
      width={dialogWidth}
      maxHeight="calc(100dvh - 2 * clamp(24px, 6dvh, 64px))"
      onClose={close}
      actions={actions}
      className={dialogClassName}
    >{children}</Dialog>)}
  </>;
}
