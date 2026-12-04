import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown, Folder, Search } from 'lucide-react';
import type { Project } from '../lib/api';

export function WorkspaceProjectPicker({ projects, selected, onSelect }: {
  projects: readonly Project[];
  selected: Project;
  onSelect: (projectId: string) => void;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(-1);
  const term = query.trim().toLowerCase();
  const matches = open ? projects.filter(project =>
    project.name.toLowerCase().includes(term) || project.path.toLowerCase().includes(term),
  ) : [];
  const highlighted = matches[highlight];

  useEffect(() => {
    if (open) search.current?.focus();
  }, [open]);

  useEffect(() => {
    if (highlighted) list.current?.children[highlight]?.scrollIntoView({ block: 'nearest' });
  }, [highlight, highlighted]);

  function openPicker() {
    setQuery('');
    setHighlight(-1);
    setOpen(true);
  }

  function closePicker() {
    setOpen(false);
    trigger.current?.focus();
  }

  function choose(projectId: string) {
    onSelect(projectId);
    closePicker();
  }

  function handleSearchKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    switch (event.key) {
      case 'ArrowDown':
        setHighlight(Math.min(highlight + 1, matches.length - 1));
        break;
      case 'ArrowUp':
        setHighlight(highlight < 0 ? matches.length - 1 : Math.max(highlight - 1, 0));
        break;
      case 'Enter':
        if (highlighted) choose(highlighted.id);
        break;
      case 'Escape':
        closePicker();
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return <div className="workspace-project-picker" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <button type="button" ref={trigger} className="workspace-project-picker-trigger"
      aria-label="切换项目" aria-describedby={`${id}-selected`} aria-expanded={open}
      aria-controls={open ? `${id}-popup` : undefined} title={selected.path}
      onClick={() => open ? closePicker() : openPicker()}>
      <Folder size={14} aria-hidden="true" />
      <span id={`${id}-selected`}>{selected.name}</span>
      <ChevronDown size={14} aria-hidden="true" />
    </button>
    {open && <div id={`${id}-popup`} className="workspace-project-picker-popup">
      <div className="workspace-project-picker-search">
        <Search size={14} aria-hidden="true" />
        <input ref={search} type="text" role="combobox" aria-label="搜索项目" aria-expanded="true"
          aria-autocomplete="list" aria-controls={listId}
          aria-activedescendant={highlighted ? `${listId}-${highlight}` : undefined}
          placeholder="搜索项目名称或路径" value={query} onKeyDown={handleSearchKey}
          onChange={event => {
            const next = event.target.value;
            setQuery(next);
            setHighlight(next.trim() ? 0 : -1);
            if (list.current) list.current.scrollTop = 0;
          }} />
      </div>
      <div ref={list} id={listId} role="listbox" aria-label="我创建的项目" className="workspace-project-picker-list">
        {matches.map((project, index) => <div key={project.id} id={`${listId}-${index}`} role="option"
          aria-label={project.name} aria-description={project.path} aria-selected={project.id === selected.id}
          data-highlighted={index === highlight} title={project.path}
          onMouseDown={event => event.preventDefault()} onClick={() => choose(project.id)}>
          <span className="workspace-project-picker-option-text">
            <span>{project.name}</span>
            <small dir="rtl"><bdi dir="ltr">{project.path}</bdi></small>
          </span>
          {project.id === selected.id && <Check size={14} aria-hidden="true" />}
        </div>)}
      </div>
      {!matches.length && <p role="status" className="workspace-project-picker-empty">没有匹配的项目</p>}
    </div>}
  </div>;
}
