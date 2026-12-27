import {useState,type ReactNode} from 'react';
import {ConversationCardSummary,type ConversationCardHeading} from './ConversationCard';
import {useConversationPreviewActive} from './ConversationImagePreview';
import {Dialog} from './Dialog';

/** Compact conversation entry with a centered, scrollable detail view. */
type Props={title:string;triggerLabel?:string;summary:ConversationCardHeading;children?:ReactNode;actions?:ReactNode;active?:boolean;dismissOnTap?:boolean;dialogWidth?:number;
  onClose?:()=>void;renderDialog?:(onClose:()=>void)=>ReactNode};
export function ConversationDialogCard(props:Props) {
  const active = useConversationPreviewActive() && props.active !== false;
  return <DialogCardState key={active?'active':'inactive'} {...props} active={active}/>;
}
function DialogCardState({title,triggerLabel,summary,children,actions,active=true,dismissOnTap,dialogWidth=1120,renderDialog,onClose}:Props) {
  const [open,setOpen]=useState(false);
  const close=()=>{setOpen(false);onClose?.();};
  return <>
    <button type="button" className="conversation-card-trigger" aria-label={triggerLabel} aria-haspopup="dialog" aria-expanded={open&&active} onClick={()=>setOpen(true)}>
      <ConversationCardSummary {...summary}/>
    </button>
    {open&&active&&(renderDialog ? renderDialog(close) : <Dialog
      title={title}
      dismissOnTap={dismissOnTap}
      size="image"
      width={dialogWidth}
      maxHeight="calc(100dvh - 2 * clamp(24px, 6dvh, 64px))"
      onClose={close}
      actions={actions}
      className="conversation-detail-dialog"
    >{children}</Dialog>)}
  </>;
}
