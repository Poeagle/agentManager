import { useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Loader2, FolderOpen } from 'lucide-react';
import './ProjectOpenDialog.css';
import type { Project } from '../lib/api';
import { projectOpenModes } from './project-open-modes';
import { TableActionButton } from './table/TableActions';
import { Dialog } from './Dialog';

export function ProjectOpenDialog({ project, onClose, onOpen, phone=false, busy = false, error, title = '打开项目',renderOptions,isChoiceReady,onModeChange }: {
  project: Project; onClose: () => void;
  onOpen: (cli: string) => void;
  phone?:boolean; busy?: boolean; error?: string; title?: string;
  onModeChange?: (id:string) => void;
  renderOptions?: (cli: string) => ReactNode;
  isChoiceReady?: (cli: string) => boolean;
}) {
  const modeId = useId();
  const modeControl = useRef<HTMLSelectElement>(null);
  const options = projectOpenModes(project);
  const [selected, setSelected] = useState<string>(options[0]?.id ?? '');
  const choice = options.find((option) => option.id === selected) ?? options[0];
  const ready = !!choice && !busy && (isChoiceReady?.(choice.cli) ?? true);
  function openChoice() {
    if (choice && ready) onOpen(choice.cli);
  }
  return <Dialog title={`${title} · ${project.name}`} onClose={onClose} busy={busy} initialFocus={modeControl}
    hideTitle={phone}
    actions={phone && <>
      <h3 className="phone-create-title">{title}<small>{project.name}</small></h3>
      <button type="button" className="phone-create-confirm" disabled={!ready}
        aria-label={busy ? '正在创建' : '新建 agent'}
        onMouseDown={event => event.preventDefault()} onClick={openChoice}>
        {busy ? <Loader2 size={16} className="animate-spin" /> : '创建'}
      </button>
    </>}
    className={phone?'phone-create-dialog':undefined} maxHeight={phone?'100%':undefined}>
    <form className="project-open-form" data-phone-create={phone || undefined} onSubmit={(event) => { event.preventDefault(); if (!phone) openChoice(); }}>
      {!phone && <p className="project-open-path" title={project.path}><FolderOpen size={14} aria-hidden="true"/><span>{project.path}</span></p>}
      <div className="project-open-mode">
        <label htmlFor={modeId}>{phone?'类型':'选择打开方式'}</label>
        <div className="project-open-select-wrap">
          <select
            ref={modeControl}
            id={modeId}
            value={choice?.id ?? ''}
            disabled={busy || !choice}
            onChange={event => {
              const next = event.currentTarget.value;
              if (next === choice?.id) return;
              onModeChange?.(next);
              setSelected(next);
            }}
          >
            {!choice && <option value="">暂无可用方式</option>}
            {options.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select>
          <ChevronDown size={15} aria-hidden="true" />
        </div>
      </div>
      {!choice && <p className="project-open-message">该项目尚未授权任何会话打开方式。</p>}
      {choice&&renderOptions?.(choice.cli)}
      {error && <p role="alert" className="mt-3 text-xs" style={{ color: 'var(--error)' }}>{error}</p>}
      {!phone && <footer className="project-open-footer"><TableActionButton disabled={busy} onClick={onClose}>取消</TableActionButton>
        <TableActionButton type="submit" disabled={!ready} style={{ background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{busy ? '正在创建…' : '新建 agent'}</TableActionButton></footer>}
    </form>
  </Dialog>;
}
