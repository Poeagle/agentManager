import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { conversationClientId } from '../lib/conversation-timeline';
import { knowledgeApi, type KnowledgeEntry, type KnowledgeScope } from '../lib/shared-knowledge';
import { Dialog } from './Dialog';

export function KnowledgeArchiveDialog({ projectId, scope, item, permanent = false, onArchive, onClose }: {
  projectId: string; scope: KnowledgeScope; item: KnowledgeEntry; permanent?: boolean; onArchive?: () => void; onClose: () => void;
}) {
  const client = useQueryClient();
  const [requestId] = useState(conversationClientId);
  const label = permanent ? '永久删除' : item.kind === 'memory' ? '归档' : '删除';
  const mutation = useMutation({
    mutationFn: async () => {
      const target = { request_id: requestId, item_id: item.id, base_revision: item.revision };
      if (permanent) {
        await knowledgeApi.purgeMemory(scope, projectId, { ...target, reason: '用户在记忆详情中确认永久删除。' });
      } else {
        await knowledgeApi.write(scope, projectId, { ...target, operation: 'archive', kind: item.kind,
          reason: '用户在知识表格中归档条目。' });
      }
    },
    onSuccess: () => {
      if (permanent) client.removeQueries({
        predicate: query => query.queryKey[0] === 'shared-knowledge' && query.queryKey[2] === scope
          && (scope === 'platform' || scope === 'private-platform' || query.queryKey[1] === projectId)
          && query.queryKey[4] === 'item' && query.queryKey[5] === 'memory' && query.queryKey[6] === ':' + item.id,
      });
      void client.invalidateQueries({ queryKey: scope === 'platform' || scope === 'private-platform' ? ['shared-knowledge'] : ['shared-knowledge', projectId] });
      onArchive?.();
      onClose();
    },
  });
  return <Dialog title={permanent ? '永久删除记忆' : item.kind === 'memory' ? '归档记忆' : '删除共享知识'} onClose={onClose} busy={mutation.isPending}>
    <p className="break-words text-sm">{label}「{item.title}」？{permanent ? '正文和条目将被移除，无法恢复。' : '条目归档后仍可恢复。'}</p>
    {mutation.error && <p role="alert" className="mt-2 text-xs text-[var(--error)]">{mutation.error.message}</p>}
    <div className="mt-4 flex justify-end gap-2 text-xs">
      <button type="button" className="rounded border border-[var(--border)] px-3 py-1.5 hover:bg-[var(--bg-secondary)] disabled:opacity-50" disabled={mutation.isPending} onClick={onClose}>取消</button>
      <button type="button" className="rounded bg-[var(--error)] px-3 py-1.5 text-white disabled:opacity-50"
        disabled={mutation.isPending} onClick={() => mutation.mutate()}>{mutation.isPending ? label + '中…' : label}</button>
    </div>
  </Dialog>;
}
