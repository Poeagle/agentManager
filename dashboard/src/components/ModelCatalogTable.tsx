import {ImageInputToggle,StatusToggle} from './StatusToggle';
import {useState,type ReactNode} from 'react';
import {Loader2,Search} from 'lucide-react';
import type {AgentModelMetadata} from '../lib/api';
import {DataTable} from './table/DataTable';
import {useTableModel,type TableColumn} from './table/use-table-model';

export interface ModelCatalogRow {
 model:string;
 name?:string;
 metadata?:AgentModelMetadata;
 context?:number|null;
 images?:boolean|null;
}

export function ProviderModelActions({selected,total,disabled,detecting,onDetect,children}: {
 selected:number;total:number;disabled?:boolean;detecting?:boolean;onDetect?:()=>void;children?:ReactNode;
}) {
 return <div className="provider-models-toolbar"><h4>模型 <span>{selected} / {total}</span></h4><div>
  {onDetect&&<button type="button" className="agent-management-button" disabled={disabled||detecting} onClick={onDetect}>{detecting?<Loader2 size={13} className="animate-spin"/>:<Search size={13}/>}探测模型</button>}
  {children}
 </div></div>;
}

export function ModelCatalogTable<Row extends ModelCatalogRow>({rows,selected=[],locked,loading,error,emptyMessage='暂无模型，请先探测',onRetry,onSelectedChange,onImagesChange,renderContext,renderImages,extraColumns=[],renderExtra,renderActions}: {
 rows:Row[];selected?:string[];locked?:boolean;loading?:boolean;error?:string;emptyMessage?:string;onRetry?:()=>void;
 onSelectedChange?:(models:string[])=>void;
 onImagesChange?:(ids:ReadonlySet<string>,enabled:boolean)=>void;
 renderContext?:(row:Row)=>ReactNode;renderImages?:(row:Row)=>ReactNode;renderActions?:(row:Row)=>ReactNode;
 extraColumns?:TableColumn<Row>[];renderExtra?:(row:Row)=>ReactNode;
}) {
 const [query,setQuery]=useState('');
 const [enabledOnly,setEnabledOnly]=useState(false);
 const chosen=new Set(selected);
 const term=query.trim().toLowerCase();
 const showSearch=!!onSelectedChange&&(rows.length>5||!!query||enabledOnly);
 const filtered=showSearch?rows.filter(row=>(!enabledOnly||chosen.has(row.model))&&
   (!term||row.model.toLowerCase().includes(term)||row.name?.toLowerCase().includes(term))):rows;
 const showName=rows.some(row=>row.name&&row.name!==row.model);
 const table=useTableModel(filtered,[
  ...onSelectedChange?[{key:'selected',title:'启用',value:(row:Row)=>chosen.has(row.model),interactive:false}]:[],
  {key:'model',title:'模型 ID',value:row=>row.model},
  ...showName?[{key:'name',title:'模型名称',value:(row:Row)=>row.name}]:[],
  {key:'context',title:'上下文长度',value:row=>row.context,kind:'number'},
  {key:'officialContext',title:'官方上下文',value:row=>row.metadata?.official_context_window,kind:'number'},
  {key:'images',title:'图片输入',value:row=>row.images??(row.metadata?.input_modalities?.length?row.metadata.input_modalities.includes('image'):undefined)},
  {key:'released',title:'发布时间',value:row=>row.metadata?.release_date},
  ...extraColumns,
 ]);
 const showBatch=!!onSelectedChange&&!locked&&rows.length>0;
 function applyBatch(action:string) {
   const ids=new Set(table.rows.map(row=>row.model));
   if(action==='enable')onSelectedChange?.([...new Set([...selected,...ids])]);
   if(action==='disable')onSelectedChange?.(selected.filter(model=>!ids.has(model)));
   if(action==='images-on'||action==='images-off')onImagesChange?.(ids,action==='images-on');
 }
 return <>
  {(showSearch||showBatch)&&<div className="provider-model-filter">
    {showSearch&&<>
      <input type="search" aria-label="搜索模型" placeholder="搜索模型 ID 或名称" value={query}
        onKeyDown={event=>{if(event.key==='Enter')event.preventDefault();}}
        onChange={event=>{event.stopPropagation();setQuery(event.target.value);}}/>
      <label><input type="checkbox" checked={enabledOnly} onChange={event=>{event.stopPropagation();setEnabledOnly(event.target.checked);}}/>仅看已启用</label>
    </>}
    {showBatch&&<select aria-label={`批量操作（${table.rows.length} 个模型）`} value=""
      disabled={!table.rows.length||loading||!!error} onChange={event=>applyBatch(event.target.value)}>
      <option value="" disabled>批量 ({table.rows.length})</option>
      <option value="enable">启用模型</option>
      <option value="disable">停用模型</option>
      {onImagesChange&&<option value="images-on">支持图片输入</option>}
      {onImagesChange&&<option value="images-off">不支持图片输入</option>}
    </select>}
  </div>}
  <DataTable resetPageKey={term+enabledOnly} label="Provider 模型" model={table} actions={!!renderActions} className={onSelectedChange&&!renderActions&&!extraColumns.length?'provider-model-table provider-model-selection':'provider-model-table'} minWidth={extraColumns.length?980:720} loading={loading} error={error} onRetry={onRetry} empty={!table.rows.length} emptyMessage={rows.length?'没有匹配的模型':emptyMessage}>
  {table.rows.map(row=>{
   const enabled=chosen.has(row.model),officialWindow=row.metadata?.official_context_window;
   return <tr key={row.model}>
    {onSelectedChange&&<td><label><StatusToggle aria-label={`启用 ${row.model}`} checked={enabled} disabled={locked} onChange={event=>{
     const next=event.target.checked?[...selected,row.model]:selected.filter(model=>model!==row.model);
     onSelectedChange(next);
    }}/></label></td>}
    <td className="model-id" title={row.model}><code>{row.model}</code></td>
    {showName&&<td className="model-name" title={row.name}>{row.name || '—'}</td>}
    <td data-label="上下文">{renderContext?.(row)??row.context?.toLocaleString()??'未提供'}</td>
    <td data-label="官方上下文">{officialWindow?.toLocaleString()??'—'}</td>
    <td data-label="图片输入">{onImagesChange
      ?<ImageInputToggle model={row.model} value={row.images} disabled={!!locked}
        onChange={enabled=>onImagesChange(new Set([row.model]),enabled)}/>
      :renderImages?.(row)??(row.images===true?'支持':row.images===false?'不支持':'未提供')}</td>
    <td data-label="发布时间">{row.metadata?.release_date??'未提供'}</td>
    {renderExtra?.(row)}
    {renderActions&&<td>{renderActions(row)}</td>}
   </tr>;
  })}
 </DataTable></>;
}
