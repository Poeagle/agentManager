import { WorkflowGraph } from './WorkflowGraph';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { Dialog } from './Dialog';
import { api, type ScheduledProgram } from '../lib/api';

type Props = { program: ScheduledProgram; projectId?: string; root?: string };

export function ScriptPreview({ program, projectId, root, dialog }: Props & { dialog?: boolean }) {
  const [open, setOpen] = useState(false);
  const path = program.script?.trim();
  const [index, select] = useState(0);
  if (program.steps) {
    const step = program.steps[index] ?? program.steps[0];
    return (
      <section className="program-editor">
        <WorkflowGraph steps={program.steps} selected={index} select={select} label="任务流程" />
        {step.runtime === 'ai' ? (
          <>
            <strong>AI 提示词</strong>
            <pre>{step.prompt}</pre>
          </>
        ) : (
          <ScriptPreview key={index} program={step} projectId={projectId} root={root} dialog={dialog} />
        )}
      </section>
    );
  }
  if (!path && !program.source) return null;
  const code =
    open &&
    (path ? (
      <ProjectScript projectId={projectId} root={root} path={path} />
    ) : (
      <pre tabIndex={0}>
        <code>{program.source}</code>
      </pre>
    ));
  return (
    <section className="script-preview">
      <button type="button" className="script-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} />
        {open ? '收起脚本' : '查看脚本'} · {path || '在线代码'}
      </button>
      {open && dialog ? (
        <Dialog title={'脚本 · ' + (path || '在线代码')} size="lg" appearance="manager" onClose={() => setOpen(false)}>
          <section className="script-preview script-reader">{code}</section>
        </Dialog>
      ) : (
        code
      )}
    </section>
  );
}

function ProjectScript({ projectId, root, path }: Omit<Props, 'program'> & { path: string }) {
  const file = useQuery({
    queryKey: ['scheduled-script', projectId, root, path],
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (!projectId || path.startsWith('/') || path.split('/').includes('..')) throw Error('请选择项目内的脚本');
      const base = root ?? (await api.projects.list()).projects.find((project) => project.id === projectId)?.path;
      if (!base) throw Error('无法访问执行项目');
      signal.throwIfAborted();
      const result = await api.files.read(base.replace(/\/$/, '') + '/' + path, projectId, { signal });
      if (result.previewType && !['text', 'csv'].includes(result.previewType)) throw Error('此文件不支持文本预览');
      return result.content;
    },
  });
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        当前项目文件 · 只读
        <button type="button" disabled={file.isFetching} onClick={() => void file.refetch()}>
          重新读取
        </button>
      </div>
      {file.isFetching ? (
        <p role="status">正在读取脚本…</p>
      ) : file.error ? (
        <p role="alert">读取脚本失败，{file.error.message}</p>
      ) : (
        <pre tabIndex={0}>
          <code>{file.data || '空文件'}</code>
        </pre>
      )}
    </>
  );
}
