import {StatusToggle} from './StatusToggle';
import {useState,type ReactNode} from 'react';
import {useQueries,useQueryClient} from '@tanstack/react-query';
import {Check,ChevronLeft,ChevronRight,RotateCcw,Search} from 'lucide-react';
import type {AuthUser} from '../lib/api';
import {personalKnowledgeAccessApi,type PersonalKnowledgeAccess} from '../lib/shared-knowledge';
import {DataTable} from './table/DataTable';
import {useTableModel} from './table/use-table-model';

type Item = {id:string;name:string;detail:string;archived?:boolean;target:PersonalKnowledgeAccess};
type Change = {item:Item;allowed:boolean;error?:string};

export function KnowledgePermissionTable({items,user,owner,readOnly,picker,loading,error,retry}:{
  items:Item[];user:AuthUser;owner:boolean;readOnly:boolean;picker:ReactNode;loading:boolean;error:Error|null;retry:()=>void;
}) {
  const client = useQueryClient();
  const [search,setSearch] = useState('');
  const [page,setPage] = useState(0);
  const [drafts,setDrafts] = useState<Record<string,Change>>({});
  const [saving,setSaving] = useState(false);
  const [notice,setNotice] = useState('');
  const editable = !readOnly && !owner;
  const term = search.trim().toLowerCase();
  const matches = items.filter(item=>`${item.name} ${item.detail}`.toLowerCase().includes(term));
  const model = useTableModel<Item>(matches,[
    {key:'name',title:'知识与 Skill',value:item=>item.name},
    {key:'type',title:'类型',value:item=>item.detail},
    {key:'grant',title:'读取授权',interactive:false,value:()=>''},
  ]);
  const pages = Math.ceil(model.rows.length/10);
  const current = Math.max(0,Math.min(page,pages-1));
  const visible = model.rows.slice(current*10,(current+1)*10);
  const queries = useQueries({queries:visible.map(({target})=>({queryKey:['personal-knowledge-access',target],
    queryFn:()=>personalKnowledgeAccessApi.list(target),enabled:!owner,retry:false}))});
  const changes = Object.entries(drafts);
  const failed = Object.values(drafts).filter(change=>change.error);
  async function save() {
    if (!editable || saving || !changes.length) return;
    setSaving(true);
    const pending:Record<string,Change> = {};
    for (const [key,{item,allowed}] of changes) {
      try {
        const data = await personalKnowledgeAccessApi.set(item.target,user.id,allowed);
        client.setQueryData(['personal-knowledge-access',item.target],data);
      } catch (failure) {
        pending[key]={item,allowed,error:failure instanceof Error?failure.message:'保存失败'};
      }
    }
    setDrafts(pending);
    setSaving(false);
    if (!Object.keys(pending).length) setNotice('读取权限已保存');
  }
  return <>
    <div className="permission-tools">
      {picker}
      <label className="permission-search"><Search size={15}/><input type="search" aria-label="搜索知识与 Skill" placeholder="搜索知识与 Skill"
        value={search} onChange={event=>{setSearch(event.target.value);setPage(0);}}/></label>
      {model.active && <button onClick={model.reset}>重置筛选</button>}
      {pages>1 && <div className="permission-actions">
        <button aria-label="上一页" disabled={!current} onClick={()=>setPage(current-1)}><ChevronLeft size={15}/></button>
        {current+1} / {pages}
        <button aria-label="下一页" disabled={current+1>=pages} onClick={()=>setPage(current+1)}><ChevronRight size={15}/></button>
      </div>}
      {editable && <div className="permission-footer ml-auto">
        {notice && <span role="status">{notice}</span>}
        {!!failed.length && <span role="alert">保存失败 · {failed.map(change=>change.item.name).join('、')}</span>}
        {!!changes.length && <button title="撤销更改" aria-label="撤销更改" disabled={saving} onClick={()=>setDrafts({})}><RotateCcw size={14}/></button>}
        <button className="permission-save" aria-label="保存知识与 Skill 权限" disabled={saving || !changes.length} onClick={()=>void save()}>
          <Check size={15}/>{saving?'保存中…':changes.length?`保存（${changes.length}）`:'保存'}</button>
      </div>}
    </div>
    <DataTable label="知识与 Skill列表" model={model} fitWidth className="knowledge-permission-table" loading={loading}
      error={error?.message} onRetry={retry} empty={!visible.length} emptyMessage="暂无匹配的知识与 Skill">
      {visible.map((item,index)=>{
        const key = JSON.stringify(item.target);
        const query = queries[index];
        const grant = query.data?.grants.find(entry=>entry.id===user.id);
        const eligible = !item.archived && !user.disabled && query.data?.users.some(entry=>entry.id===user.id);
        const draft = editable ? drafts[key] : undefined;
        const state = user.disabled?'已禁用':item.archived?'已归档':owner?'本人拥有':!grant?'未授权':grant.active?'可读取':'当前不可用';
        return <tr key={key} data-changed={!!draft}>
          <td>{item.name}{draft?.error && <span role="alert" className="block">{draft.error}</span>}</td><td>{item.detail}</td>
          {!owner && (query.error || !query.data) ? <td>
            {query.error?<span role="alert">读取失败 <button onClick={()=>void query.refetch()}>重试</button></span>:'读取中…'}
          </td> : <td>
            {editable && <label><StatusToggle states={['未授权','已授权']} aria-label={`${item.name} 读取授权`} checked={draft?.allowed ?? !!grant}
              disabled={saving || (!eligible && !grant)} onChange={event=>{
                const allowed = event.target.checked;
                const next = {...drafts};
                if (allowed===!!grant) delete next[key];
                else next[key]={item,allowed};
                setDrafts(next);setNotice('');
              }}/></label>}
            {(!editable || item.archived || user.disabled || (grant && !grant.active)) && <span className={editable?'ml-1':''}>{state}</span>}
          </td>}
        </tr>;
      })}
    </DataTable>
  </>;
}
