import {Activity, Fragment, useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import {Check, Plus, RotateCcw, Search, X} from 'lucide-react';
import {api, type FeatureDefinition, type FeatureLimits, type MyPermissions, type PermissionGrants} from '../lib/api';
import {hasPermission} from '../lib/permissions';
import {DataTable, TableDetailRow, TableExpandButton, TableStateRow} from './table/DataTable';
import {tablePageRows,useTablePagination} from './table/TablePagination';
import {useTableModel, type TableColumn} from './table/use-table-model';

export function PermissionDirectory<T extends {id:string; name:string}>({label, items, columns, create, children, message}: {
  label:string; items:T[]; columns:TableColumn<T>[];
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
  const matches = items.filter(item => !term || [item.name,...columns.map(column => column.value(item))]
    .some(value => String(value ?? '').toLowerCase().includes(term)));
  const model = useTableModel(matches, [{key:'name',title:label,value:item=>item.name}, ...shown]);
  const pagination = useTablePagination(model.rows.length, {resetKey:JSON.stringify([search,model.sort,model.filters])});
  const pageRows = tablePageRows(model.rows,pagination);
  const visible = new Set(pageRows.map(item => item.id));
  // Keep edited rows mounted off-page and through filtering. Activity suspends hidden subscriptions.
  const hidden = items.filter(item => opened.has(item.id) && !visible.has(item.id));
  function created(id:string) {
    setCreating(false); setSearch(''); model.reset();
    setOpened(previous => new Map(previous).set(id,true));
  }
  return <div className="permission-directory" ref={directory}>
    <div className="permission-tools">
      <label className="permission-search"><Search size={15}/><input type="search" className="bg-transparent" aria-label={`搜索${label}`} placeholder={`搜索${label}`} value={search} onChange={event=>setSearch(event.target.value)}/></label>
      {model.active && <button type="button" onClick={model.reset}>重置筛选</button>}
      {message}
      {create && <button type="button" className="permission-create ml-auto" onClick={()=>setCreating(!creating)}>
        {creating ? <><X size={15}/>取消新建</> : <><Plus size={15}/>新建{label}</>}
      </button>}
    </div>
    <div className="permission-scroll">
      {creating && create && <div className="permission-detail permission-new">{create(created)}</div>}
      <DataTable label={`${label}列表`} model={model} pagination={pagination} expandable fitWidth className="permission-list">
        {!model.rows.length && <TableStateRow columnCount={shown.length+2}>暂无匹配的{label}</TableStateRow>}
        {[...pageRows,...hidden].map(item => {
          const expanded = !!opened.get(item.id) && visible.has(item.id);
          const toggle = () => setOpened(previous => new Map(previous).set(item.id,!expanded));
          const name = item.name;
          return <Fragment key={item.id}>
            {visible.has(item.id) && <tr data-open={expanded}>
              <td><TableExpandButton label={`${label} ${name}`} expanded={expanded} onClick={toggle}/></td>
              <td><button type="button" className="permission-name" title={name} aria-expanded={expanded} onClick={toggle}>{name}</button></td>
              {shown.map(column => <td key={column.key}>{column.value(item) ?? '—'}</td>)}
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

const labels = {none:'禁止',read:'只读',write:'可操作',delete:'可删除'};
const order = ['none','read','write','delete'];

export function PermissionTabs({names, active, select}: {names: string[]; active: string; select: (name: string) => void}) {
  const navigation = useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    const nav = navigation.current;
    if (!nav || typeof ResizeObserver==='undefined') return;
    const observer = new ResizeObserver(()=>nav.querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest',inline:'nearest'}));
    observer.observe(nav);
    return ()=>observer.disconnect();
  },[active]);
  const features = ['功能权限','角色与额度','基础授权','功能上限','成员'];
  const groups = [
    {label:'功能权限', tabs:names.filter(name => features.includes(name))},
    {label:'资源权限', tabs:names.filter(name => !features.includes(name))},
  ];
  return <nav ref={navigation} className="permission-tabs permission-categories" aria-label="权限分类">
    {groups.filter(group => group.tabs.length).map(group => <div role="group" key={group.label} aria-label={group.label}>
      {group.tabs.map(name => <button type="button" key={name} aria-pressed={name === active} onClick={() => select(name)}>{name}</button>)}
    </div>)}
  </nav>;
}

// Resource ownership is checked per item. A feature ceiling alone cannot grant access.
function featureResult(key:string, grants:PermissionGrants, limits:FeatureLimits) {
  const apiLevel = grants.agent_api;
  const limit = limits[key];
  if (limit==='none') return '禁止';
  if (['agent_config','ai_sources','engine_control','engine_access','statusline'].includes(key)) {
    if (!grants.settings || (key==='engine_access' && !grants.users)) return '无权限';
    const canWrite = grants.settings!=='read' && (key!=='engine_access' || grants.users!=='read');
    if (key==='engine_control' || key==='statusline') return canWrite?'可操作':'无权限';
    return !canWrite || limit==='read' ? '只读' : '可操作';
  }
  if (key==='usage') return '只读';
  if (key==='api_keys') return limit ? labels[limit] : '可删除';
  if (key==='projects' && grants.project_access && !apiLevel) return '只读';
  if (!apiLevel) return '无权限';
  const parent = ['session_create','session_controls','session_access','share_links','collaboration','feedback','terminal'].includes(key) ? 'sessions'
    : key==='git_push'?'git':key==='scheduled_run'?'scheduled':key==='knowledge_access'?'knowledge':undefined;
  const parentLimit = parent && limits[parent];
  if (parentLimit==='none') return '禁止';
  const readOnly = apiLevel==='read' || limit==='read' || parentLimit==='read';
  if (['git_push','terminal','session_create','scheduled_run','prompt_enhance'].includes(key) && readOnly) return '禁止';
  if (readOnly) return '只读';
  if (limit==='write' || parentLimit==='write') return '可操作';
  if (['notifications','agent_docs','prompt_enhance'].includes(key)) return '可操作';
  return '按资源授权';
}

export function EffectivePermissions({permissions, grants, limits, personal, disabled, role}: {
  permissions:MyPermissions; grants:PermissionGrants; limits:FeatureLimits; personal?:FeatureLimits; disabled?:boolean; role?:boolean;
}) {
  const [search,setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const base = permissions.catalog.map(item => ({...item,group:'平台管理',source:grants[item.key] ? '角色' : '—',
    result:grants[item.key] ? labels[grants[item.key]] : '无权限'}));
  const features = (permissions.features ?? []).map(item => {
    const level = limits[item.key];
    const source = level ? (personal?.[item.key] === level ? '个人' : '角色') : '—';
    const result = role ? (level ? labels[level] : '未限制') : featureResult(item.key,grants,limits);
    return {...item,source,result};
  });
  const rows = [...base,...features].map(item=>disabled ? {...item,source:'账号已禁用',result:'无权限'} : item)
    .filter(item=>[item.group,item.label,item.key,item.result,item.source].some(value=>value.toLowerCase().includes(term)));
  const model = useTableModel(rows, [
    {key:'group',title:'分组',value:item=>item.group},
    {key:'label',title:'功能',value:item=>item.label},
    {key:'source',title:'来源',value:item=>item.source},
    {key:'result',title:role?'角色权限':'生效权限',value:item=>item.result},
  ]);
  return <div>
    <div className="permission-tools">
      <label className="permission-search"><Search size={15}/><input type="search" className="bg-transparent" placeholder="搜索功能" aria-label="搜索功能" value={search} onChange={event=>setSearch(event.target.value)}/></label>
      {model.active && <button onClick={model.reset}>重置筛选</button>}
    </div>
    <DataTable label={role?'角色授权':'功能权限'} model={model} resetPageKey={search} fitWidth className="permission-results" empty={!model.rows.length} emptyMessage="没有匹配的功能">
      {model.rows.map(item=><tr key={item.key}>
        <td><small>{item.group}</small></td><td>{item.label}</td><td>{item.source}</td>
        <td><span className="feature-result" data-denied={['禁止','无权限'].includes(item.result)}>{item.result}</span></td>
      </tr>)}
    </DataTable>
  </div>;
}

export function FeatureEditor({features, limits, inherited, saved, onChange, disabled, actions}: {
  saved?: FeatureLimits;
  features:FeatureDefinition[]; limits:FeatureLimits; inherited?:FeatureLimits;
  onChange:(limits:FeatureLimits)=>void; disabled:boolean; actions?:ReactNode;
}) {
  const [search,setSearch] = useState('');
  const [restricted,setRestricted] = useState(false);
  const defaultLimit = inherited ? '跟随角色' : '未限制';
  const rows = features.map(item => {
    const role = inherited?.[item.key];
    const personal = limits[item.key];
    const effective = saved ? saved[item.key] : role && (!personal || order.indexOf(role)<order.indexOf(personal)) ? role : personal;
    return {...item, role, personal, effective};
  }).filter(item => (!restricted || item.effective) && `${item.label} ${item.group} ${item.key}`.toLowerCase().includes(search.trim().toLowerCase()));
  type Row = typeof rows[number];
  const model = useTableModel(rows, [
    {key:'group', title:'分组', value:item=>item.group},
    {key:'feature', title:'功能', value:item=>item.label},
    ...(inherited ? [{key:'role', title:'角色上限', description:'多个角色取最严格的功能上限', value:(item:Row)=>item.role ? labels[item.role] : '未限制'}] : []),
    {key:'personal', title:inherited ? '个人设置' : '角色上限', description:inherited?'跟随角色时，个人不额外限制。单独设置时，取个人与角色中更严格的上限。':'未限制时，按基础权限和资源授权判断。',value:item=>item.personal ? labels[item.personal] : defaultLimit},
    ...(inherited ? [{key:'effective', title:'生效上限', value:(item:Row)=>item.effective ? labels[item.effective] : '按资源授权'}] : []),
  ]);
  return <div className="feature-editor">
    <div className="permission-tools">
      <label className="permission-search"><Search size={15}/><input className="bg-transparent" placeholder="搜索功能" aria-label="搜索功能" value={search} onChange={event=>setSearch(event.target.value)}/></label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={restricted} onChange={event=>setRestricted(event.target.checked)}/>只看受限项</label>
      {actions}
    </div>
    <DataTable label="功能权限" model={model} resetPageKey={JSON.stringify([search,restricted])} fitWidth className={`feature-table ${inherited ? 'personal' : ''}`} empty={!model.rows.length} emptyMessage="没有匹配的功能">
      {model.rows.map(({key,group,label,levels,personal,role,effective})=>
        <tr key={key} data-limited={!!effective}>
          <td><small>{group}</small></td>
          <td>{label}<small className="permission-compact">{group}{role && ` · 角色${labels[role]}`}</small></td>
          {inherited && <td>{role ? labels[role] : '未限制'}</td>}
          <td><select aria-label={`${label}上限`} value={personal ?? ''} disabled={disabled} onChange={event=>{
            const next = {...limits};
            if (event.target.value) next[key] = event.target.value as FeatureLimits[string];
            else delete next[key];
            onChange(next);
          }}><option value="">{defaultLimit}</option>{levels.map(level=><option key={level} value={level}>{labels[level]}</option>)}</select></td>
          {inherited && <td><span className="feature-result" data-denied={saved?.[key]==='none'}>{saved?.[key] ? labels[saved[key]] : '按资源授权'}</span></td>}
        </tr>)}
    </DataTable>
  </div>;
}

export function UserFeatures({userId,permissions,editing,disabled}:{userId:string;permissions:MyPermissions;editing?:boolean;disabled?:boolean}) {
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
    void client.invalidateQueries({queryKey:['session-access']});
  }});
  if (query.isPending) return <p role="status">正在读取权限…</p>;
  if (query.error) return <p role="alert">{query.error.message} <button onClick={()=>void query.refetch()}>重试</button></p>;
  const canWrite = hasPermission(permissions,'roles','write');
  const policy = query.data;
  if (!editing || !canWrite) return <EffectivePermissions permissions={permissions} grants={base}
    limits={policy.effective_limits} personal={policy.feature_limits} disabled={disabled}/>;
  const actions = canWrite && <div className="permission-footer ml-auto">
      {save.error && <span role="alert">{save.error.message}</span>}
      {save.isSuccess && <span role="status">功能权限已保存</span>}
      {draft && <button type="button" title="撤销更改" aria-label="撤销更改" disabled={save.isPending} onClick={()=>{save.reset();setDraft(undefined);}}><RotateCcw size={14}/></button>}
      <button type="button" className="permission-save" disabled={!draft || save.isPending} onClick={()=>draft && save.mutate(draft)}><Check size={15}/>{save.isPending?'保存中…':'保存功能权限'}</button>
    </div>;
  return <>
    <FeatureEditor features={permissions.features ?? []} limits={draft ?? policy.feature_limits} inherited={policy.role_limits} saved={policy.effective_limits}
      actions={actions} disabled={!canWrite || save.isPending} onChange={limits=>{save.reset();setDraft(limits);}}/>
    <details className="permission-grants"><summary>基础授权 · {Object.keys(base).length} 项</summary>
      <DataTable label="基础授权" fitWidth model={grants}>{grants.rows.map(item=><tr key={item.key}><td>{item.label}</td><td>{labels[base[item.key]] ?? '无权限'}</td></tr>)}</DataTable>
    </details>
  </>;
}
