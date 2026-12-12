import {Activity, Fragment, useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import {Check, Plus, RotateCcw, Search, X} from 'lucide-react';
import {api, type FeatureDefinition, type FeatureLimits, type MyPermissions} from '../lib/api';
import {hasPermission} from '../lib/permissions';
import {DataTable, TableDetailRow, TableExpandButton} from './table/DataTable';
import {useTableModel, type TableColumn} from './table/use-table-model';

export function PermissionDirectory<T extends {id:string; name:string; label?:string}>({label, items, columns, create, children, message}: {
  label:string; items:T[]; columns:(TableColumn<T> & {render?:(item:T)=>ReactNode})[];
  create?:(done:(id:string)=>void)=>ReactNode; children:(item:T)=>ReactNode; message?:ReactNode;
}) {
  const [search,setSearch] = useState('');
  const [creating,setCreating] = useState(false);
  const [opened,setOpened] = useState(new Map<string,boolean>());
  const directory = useRef<HTMLDivElement>(null);
  const [columnLimit,setColumnLimit] = useState(columns.length);
  useLayoutEffect(() => {
    if (!directory.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      setColumnLimit(width < 528 ? 2 : width < 748 ? 3 : columns.length);
    });
    observer.observe(directory.current);
    return () => observer.disconnect();
  }, [columns.length]);
  const shown = columns.slice(0,columnLimit);
  const term = search.trim().toLowerCase();
  const matches = items.filter(item => !term || [item.name,item.label,...columns.map(column => column.value(item))]
    .some(value => String(value ?? '').toLowerCase().includes(term)));
  const model = useTableModel(matches, [{key:'name',title:label,value:item=>item.name}, ...shown]);
  const visible = new Set(model.rows.map(item => item.id));
  // Keep edited rows mounted through filtering. Activity suspends hidden query subscriptions.
  const hidden = items.filter(item => opened.has(item.id) && !visible.has(item.id));
  function created(id:string) {
    setCreating(false); setSearch(''); model.reset();
    setOpened(previous => new Map(previous).set(id,true));
  }
  return <div className="permission-directory" ref={directory}>
    <div className="permission-tools">
      <label className="permission-search"><Search size={15}/><input type="search" className="bg-transparent" aria-label={`搜索${label}`} placeholder={`搜索${label}`} value={search} onChange={event=>setSearch(event.target.value)}/></label>
      <small>共 {model.rows.length} 项</small>
      {model.active && <button type="button" onClick={model.reset}>重置筛选</button>}
      {message}
      {create && <button type="button" className="permission-create ml-auto" onClick={()=>setCreating(!creating)}>
        {creating ? <><X size={15}/>取消新建</> : <><Plus size={15}/>新建{label}</>}
      </button>}
    </div>
    <div className="permission-scroll">
      {creating && create && <div className="permission-detail permission-new">{create(created)}</div>}
      <DataTable label={`${label}列表`} model={model} expandable fitWidth className="permission-list">
        {!model.rows.length && <tr><td colSpan={shown.length+2}>暂无匹配的{label}</td></tr>}
        {[...model.rows,...hidden].map(item => {
          const expanded = !!opened.get(item.id) && visible.has(item.id);
          const toggle = () => setOpened(previous => new Map(previous).set(item.id,!expanded));
          const name = item.label ?? item.name;
          return <Fragment key={item.id}>
            {visible.has(item.id) && <tr data-open={expanded}>
              <td><TableExpandButton label={`${label} ${name}`} expanded={expanded} onClick={toggle}/></td>
              <td><button type="button" className="permission-name" title={name===item.name ? name : `${item.name} @${name}`} aria-expanded={expanded} aria-label={name} onClick={toggle}>{item.name}</button>
                {name!==item.name && <small> @{name}</small>}</td>
              {shown.map(column => <td key={column.key}>{column.render ? column.render(item) : column.value(item) ?? '—'}</td>)}
            </tr>}
            {opened.has(item.id) && <Activity mode={expanded ? 'visible' : 'hidden'}>
              <TableDetailRow columnCount={shown.length+2}>
                <div className="permission-detail" role="region" aria-label={`${name} 权限`}>{children(item)}</div>
              </TableDetailRow>
            </Activity>}
          </Fragment>;
        })}
      </DataTable>
    </div>
  </div>;
}

const labels = {none:'禁止',read:'只读',write:'可修改',delete:'可删除'};
const order = ['none','read','write','delete'];

export function FeatureEditor({features, limits, inherited, onChange, disabled, actions}: {
  features:FeatureDefinition[]; limits:FeatureLimits; inherited?:FeatureLimits;
  onChange:(limits:FeatureLimits)=>void; disabled:boolean; actions?:ReactNode;
}) {
  const [search,setSearch] = useState('');
  const [restricted,setRestricted] = useState(false);
  const rows = features.map(item => {
    const role = inherited?.[item.key];
    const personal = limits[item.key];
    const effective = role && (!personal || order.indexOf(role)<order.indexOf(personal)) ? role : personal;
    return {...item, role, personal, effective};
  }).filter(item => (!restricted || item.effective) && `${item.label} ${item.group} ${item.key}`.toLowerCase().includes(search.trim().toLowerCase()));
  type Row = typeof rows[number];
  const model = useTableModel(rows, [
    {key:'group', title:'分组', value:item=>item.group},
    {key:'feature', title:'功能', value:item=>item.label},
    ...(inherited ? [{key:'role', title:'角色上限', value:(item:Row)=>item.role ? labels[item.role] : '继承'}] : []),
    {key:'personal', title:inherited ? '个人设置' : '角色上限', value:item=>item.personal ? labels[item.personal] : '继承'},
    ...(inherited ? [{key:'effective', title:'生效上限', value:(item:Row)=>item.effective ? labels[item.effective] : '按基础授权'}] : []),
  ]);
  return <div className="feature-editor">
    <div className="permission-tools">
      <label className="permission-search"><Search size={15}/><input className="bg-transparent" placeholder="搜索功能" aria-label="搜索功能" value={search} onChange={event=>setSearch(event.target.value)}/></label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={restricted} onChange={event=>setRestricted(event.target.checked)}/>只看受限项</label>
      {actions}
    </div>
    <DataTable label="功能权限" model={model} fitWidth className={`feature-table ${inherited ? 'personal' : ''}`} empty={!model.rows.length} emptyMessage="没有匹配的功能">
      {model.rows.map(({key,group,label,levels,personal,role,effective})=>
        <tr key={key} data-limited={!!effective}>
          <td><small>{group}</small></td>
          <td>{label}<small className="permission-compact">{group}{role && ` · 角色${labels[role]}`}</small></td>
          {inherited && <td>{role ? labels[role] : '继承'}</td>}
          <td><select aria-label={`${label}上限`} value={personal ?? ''} disabled={disabled} onChange={event=>{
            const next = {...limits};
            if (event.target.value) next[key] = event.target.value as FeatureLimits[string];
            else delete next[key];
            onChange(next);
          }}><option value="">继承</option>{levels.map(level=><option key={level} value={level}>{labels[level]}</option>)}</select></td>
          {inherited && <td><span className="feature-result" data-denied={effective==='none'}>{effective ? labels[effective] : '按基础授权'}</span></td>}
        </tr>)}
    </DataTable>
  </div>;
}

export function UserFeatures({userId,permissions}:{userId:string;permissions:MyPermissions}) {
  const client = useQueryClient();
  const queryKey = ['user-features',userId];
  const query = useQuery({queryKey,queryFn:()=>api.rbac.userFeatures(userId),retry:false});
  const [draft,setDraft] = useState<FeatureLimits>();
  const base = query.data?.permissions ?? {};
  const grants = useTableModel(permissions.catalog, [
    {key:'name',title:'平台功能',value:item=>item.label},
    {key:'role',title:'授权级别',value:item=>labels[base[item.key]] ?? '无权限'},
  ]);
  const save = useMutation({mutationFn:(limits:FeatureLimits)=>api.rbac.saveFeatures(userId,limits),onSuccess:data=>{
    client.setQueryData(queryKey,data);
    setDraft(undefined);
    void client.invalidateQueries({queryKey:['rbac-me']});
  }});
  if (query.isPending) return <p role="status">正在读取权限…</p>;
  if (query.error) return <p role="alert">{query.error.message} <button onClick={()=>void query.refetch()}>重试</button></p>;
  const canWrite = hasPermission(permissions,'roles','write');
  const policy = query.data;
  const actions = canWrite && <div className="permission-footer ml-auto">
      {save.error && <span role="alert">{save.error.message}</span>}
      {save.isSuccess && <span role="status">功能权限已保存</span>}
      {draft && <button type="button" title="撤销更改" aria-label="撤销更改" disabled={save.isPending} onClick={()=>{save.reset();setDraft(undefined);}}><RotateCcw size={14}/></button>}
      <button type="button" className="permission-save" disabled={!draft || save.isPending} onClick={()=>draft && save.mutate(draft)}><Check size={15}/>{save.isPending?'保存中…':'保存功能权限'}</button>
    </div>;
  return <>
    <FeatureEditor features={permissions.features ?? []} limits={draft ?? policy.feature_limits} inherited={policy.role_limits}
      actions={actions} disabled={!canWrite || save.isPending} onChange={limits=>{save.reset();setDraft(limits);}}/>
    <details className="permission-grants"><summary>基础授权 · {Object.keys(base).length} 项</summary>
      <DataTable label="基础授权" fitWidth model={grants}>{grants.rows.map(item=><tr key={item.key}><td>{item.label}</td><td>{labels[base[item.key]] ?? '无权限'}</td></tr>)}</DataTable>
    </details>
  </>;
}
