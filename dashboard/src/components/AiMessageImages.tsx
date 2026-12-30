import { useState } from 'react';
import type { AiAttachment } from '../lib/platform-ai';
import { useConversationImagePreview } from './ConversationImagePreview';

export function AiMessageImages({attachments, quoted = false}: {attachments?: AiAttachment[]; quoted?: boolean}) {
  if (!attachments?.length) return null;
  return <div aria-label={quoted ? '引用图片' : '消息图片'} className="conversation-channel-images mt-1.5 flex flex-wrap items-start gap-1.5">
    {attachments.map((image, index) => <Image key={image.id} image={image} index={index} quoted={quoted} />)}
  </div>;
}

function Image({image, index, quoted}: {image: AiAttachment; index: number; quoted: boolean}) {
  const [failed, setFailed] = useState(false);
  const preview = useConversationImagePreview();
  if (image.status !== 'ready') return <div className="rounded border px-2 py-1 text-xs break-all" style={{borderColor: 'var(--border)', color: image.status === 'failed' ? 'var(--error)' : 'var(--text-secondary)'}}>
    图片 {index + 1}：{image.status === 'failed' ? image.error || '接收失败，请重新发送' : '正在接收…'}
  </div>;
  const url = `/api/platform-ai/attachments/${encodeURIComponent(image.id)}`;
  const name = `${quoted ? '企微引用图片' : '用户发送的图片'} ${index + 1}`;
  return <a href={url} target="_blank" rel="noopener noreferrer" aria-label={`查看原图 ${index + 1}`} title={`查看原图 ${index + 1}`} className="block min-w-0 max-w-full cursor-zoom-in rounded hover:ring-1 hover:ring-current"
    onClick={event=>{
      if(!preview||failed||event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey)return;
      event.preventDefault();
      preview({src:url,name,mimeType:image.mime},event.currentTarget);
    }}>
    {failed ? <span className="text-xs">图片加载失败，点击重试查看原图</span> : <img src={url} alt={name} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} className={`${quoted ? 'max-h-20' : 'max-h-56'} max-w-full rounded object-contain`} />}
  </a>;
}
