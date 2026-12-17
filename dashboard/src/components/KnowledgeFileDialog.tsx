import type { ReactNode } from 'react';
import { Dialog } from './Dialog';
import { KnowledgeFilePath } from './KnowledgeFilePath';

export function KnowledgeFileDialog({ title, path, toolbar, onClose, children, busy, wide = false }: {
  title: string; path?: string; toolbar?: ReactNode; onClose: () => void; children: ReactNode; busy?: boolean; wide?: boolean;
}) {
  return <Dialog title={title} size="image" width={wide ? 1440 : 840} maxWidth={wide ? 'calc(100vw - 32px)' : undefined}
    onClose={onClose} busy={busy}
    className={toolbar ? 'skill-file-dialog h-full shadow-xl' : ''}
    actions={<>
      {path && <div className={toolbar ? 'skill-file-path min-w-0' : 'min-w-0 max-w-[58%] text-right'}>
        <KnowledgeFilePath path={path} compact={!!toolbar} />
      </div>}
      {toolbar}
    </>}>
    {children}
  </Dialog>;
}
