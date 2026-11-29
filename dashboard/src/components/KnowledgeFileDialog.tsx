import type { ReactNode } from 'react';
import { Dialog } from './Dialog';
import { KnowledgeFilePath } from './KnowledgeFilePath';

export function KnowledgeFileDialog({ title, path, onClose, children, busy, wide = false }: {
  title: string; path?: string; onClose: () => void; children: ReactNode; busy?: boolean; wide?: boolean;
}) {
  return <Dialog title={title} size="image" width={wide ? 1080 : 840} onClose={onClose} busy={busy}
    actions={path && <div className="min-w-0 max-w-[58%] text-right"><KnowledgeFilePath path={path} /></div>}>
    {children}
  </Dialog>;
}
