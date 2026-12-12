import {useState, type ReactNode} from 'react';
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query';
import {Check, Plus, RotateCcw, Search} from 'lucide-react';
import {api, type FeatureDefinition, type FeatureLimits, type MyPermissions} from '../lib/api';
import {hasPermission} from '../lib/permissions';

export function PermissionDirectory({label, items, selected, onSelect, create, children}: {
  label:string; items:Array<{id:string; name:string; detail?:string; label?:string}>;
  selected?:string; onSelect:(id:string)=>void; create?:boolean; children:ReactNode;
}) {
  const [search,setSearch] = useState('');
  const matches = items.filter(item => `${item.name} ${item.detail ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()));
  return <div className="permission-layout">
    <aside className="permission-directory">
      <div className="permission-tools">
        <label className="permission-search"><Search size={15}/><input className="bg-transparent" aria-label={`搜索${label}`} placeholder={`搜索${label}`} value={search} onChange={event=>setSearch(event.target.value)}/></label>
        {create && <button type="button" className="permission-icon" title={`新建${label}`} aria-label={`新建${label}`} onClick={()=>onSelect('new')}><Plus size={17}/></button>}
      </div>
      <div className="permission-list" aria-label={`${label}列表`}>
        {matches.map(item=><button key={item.id} type="button" title={item.detail} aria-label={item.label ?? item.name} aria-pressed={item.id===selected} onClick={()=>onSelect(item.id)}>
          <strong>{item.name}</strong>{item.detail && <small>{item.detail}</small>}
        </button>)}
        {!matches.length && <p>暂无匹配的{label}</p>}
      </div>
    </aside>
    <div className="permission-detail" key={selected}>{children}</div>
  </div>;
}

const labels = {none:'禁止',read:'只读',write:'可修改',delete:'可删除'};
const order = ['none','read','write','delete'];

export function FeatureEditor({features, limits, inherited, onChange, disabled}: {
  features:FeatureDefinition[]; limits:FeatureLimits; inherited?:FeatureLimits;
  onChange:(limits:FeatureLimits)=>void; disabled:boolean;
}) {
  const [search,setSearch] = useState('');
  const [restricted,setRestricted] = useState(false);
  const groups = new Map<string,FeatureDefinition[]>();
  for (const item of features) {
    if (restricted && !limits[item.key] && !inherited?.[item.key]) continue;
    if (!`${item.label} ${item.group} ${item.key}`.toLowerCase().includes(search.trim().toLowerCase())) continue;
    if (!groups.has(item.group)) groups.set(item.group,[]);
    groups.get(item.group)!.push(item);
  }
  return <div className="feature-editor">
    <div className="permission-tools">
      <label className="permission-search"><Search size={15}/><input className="bg-transparent" placeholder="搜索功能" aria-label="搜索功能" value={search} onChange={event=>setSearch(event.target.value)}/></label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={restricted} onChange={event=>setRestricted(event.target.checked)}/>只看受限项</label>
    </div>
    <p className="permission-note">功能上限只收紧已有授权。角色和个人同时设限时，按更严格的级别执行。</p>
    {!groups.size && <p>没有匹配的功能</p>}
    {[...groups].map(([group,items])=><section key={group} aria-label={group}>
      <div className="feature-row feature-heading"><strong>{group}</strong>{inherited && <span>角色上限</span>}<span>{inherited?'个人设置':'角色上限'}</span>{inherited && <span>生效上限</span>}</div>
      {items.map(({key,label,levels})=>{
        const role = inherited?.[key];
        const personal = limits[key];
        const effective = role && (!personal || order.indexOf(role)<order.indexOf(personal)) ? role : personal;
        return <div key={key} className="feature-row" data-limited={!!effective}>
          <span>{label}</span>
          {inherited && <small>{role ? labels[role] : '继承'}</small>}
          <select aria-label={`${label}上限`} value={personal ?? ''} disabled={disabled} onChange={event=>{
            const next = {...limits};
            if (event.target.value) next[key] = event.target.value as FeatureLimits[string];
            else delete next[key];
            onChange(next);
          }}><option value="">继承</option>{levels.map(level=><option key={level} value={level}>{labels[level]}</option>)}</select>
          {inherited && <span className="feature-result" data-denied={effective==='none'}>{effective ? labels[effective] : '按基础授权'}</span>}
        </div>;
      })}
    </section>)}
  </div>;
}

export function UserFeatures({userId,permissions}:{userId:string;permissions:MyPermissions}) {
  const client = useQueryClient();
  const queryKey = ['user-features',userId];
  const query = useQuery({queryKey,queryFn:()=>api.rbac.userFeatures(userId),retry:false});
  const [draft,setDraft] = useState<FeatureLimits>();
  const save = useMutation({mutationFn:(limits:FeatureLimits)=>api.rbac.saveFeatures(userId,limits),onSuccess:data=>{
    client.setQueryData(queryKey,data);
    setDraft(undefined);
    void client.invalidateQueries({queryKey:['rbac-me']});
  }});
  if (query.isPending) return <p role="status">正在读取权限…</p>;
  if (query.error) return <p role="alert">{query.error.message} <button onClick={()=>void query.refetch()}>重试</button></p>;
  const canWrite = hasPermission(permissions,'roles','write');
  const policy = query.data;
  return <>
    <details className="permission-grants"><summary>基础授权 · {Object.keys(policy.permissions).length} 项</summary>
      <dl>{permissions.catalog.map(item=><div key={item.key}><dt>{item.label}</dt><dd>{labels[policy.permissions[item.key]] ?? '无权限'}</dd></div>)}</dl>
    </details>
    <FeatureEditor features={permissions.features ?? []} limits={draft ?? policy.feature_limits} inherited={policy.role_limits}
      disabled={!canWrite || save.isPending} onChange={limits=>{save.reset();setDraft(limits);}}/>
    {canWrite && <div className="permission-footer">
      {save.error && <span role="alert">{save.error.message}</span>}
      {save.isSuccess && <span role="status">功能权限已保存</span>}
      {draft && <button type="button" disabled={save.isPending} onClick={()=>{save.reset();setDraft(undefined);}}><RotateCcw size={14}/>撤销更改</button>}
      <button type="button" className="permission-save" disabled={!draft || save.isPending} onClick={()=>draft && save.mutate(draft)}><Check size={15}/>{save.isPending?'保存中…':'保存功能权限'}</button>
    </div>}
  </>;
}
