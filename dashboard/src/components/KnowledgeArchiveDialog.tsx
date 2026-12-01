import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { conversationClientId } from '../lib/conversation-timeline';
import { knowledgeApi, type KnowledgeEntry, type KnowledgeScope } from '../lib/shared-knowledge';
import { Dialog } from './Dialog';

export function KnowledgeArchiveDialog({ projectId, scope, item, onArchive, onClose }: {
  projectId: string; scope: KnowledgeScope; item: KnowledgeEntry; onArchive?: () => void; onClose: () => void;
}) {
  const client = useQueryClient();
  const [requestId] = useState(conversationClientId);
  const archive = useMutation({
    mutationFn: () => knowledgeApi.write(scope, projectId, {
      request_id: requestId, operation: 'archive', kind: item.kind, item_id: item.id, base_revision: item.revision,
      reason: '用户通过表格删除条目，并保留历史版本。',
    }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: scope === 'platform' ? ['shared-knowledge'] : ['shared-knowledge', projectId] });
      onArchive?.();
      onClose();
    },
  });
  return <Dialog title="删除共享知识" onClose={onClose} busy={archive.isPending}>
    <p className="break-words text-sm">删除「{item.title}」？条目将归档，可从历史版本恢复。</p>
    {archive.error && <p role="alert" className="mt-2 text-xs text-[var(--error)]">{archive.error.message}</p>}
    <div className="mt-4 flex justify-end gap-2 text-xs">
      <button type="button" className="rounded border border-[var(--border)] px-3 py-1.5 hover:bg-[var(--bg-secondary)] disabled:opacity-50" disabled={archive.isPending} onClick={onClose}>取消</button>
      <button type="button" className="rounded bg-[var(--error)] px-3 py-1.5 text-white disabled:opacity-50"
        disabled={archive.isPending} onClick={() => archive.mutate()}>{archive.isPending ? '删除中…' : '删除'}</button>
    </div>
  </Dialog>;
}
