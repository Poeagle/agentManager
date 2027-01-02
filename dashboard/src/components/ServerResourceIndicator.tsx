import {resourceColor} from '../lib/usage-color';
import {metricText} from './metric-text';
import {formatDisplayTimestamp} from '../lib/display-clock';
import { Server } from 'lucide-react';
import { useRef,useState } from 'react';
import {useQuery} from '@tanstack/react-query';
import {api,type AdminMonitorResponse,type ResourceBreakdown as Breakdown} from '../lib/api';
import {tablePageRows,useTablePagination} from './table/TablePagination';
import {DataTable} from './table/DataTable';
import {useTableModel} from './table/use-table-model';
import { Dialog } from './Dialog';
import { useServerResources } from '../lib/use-server-resources';
import './ServerResourceIndicator.css';

function formatBytes(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  if(gib>=1024)return `${(gib/1024).toFixed(1)} TiB`;
  if(gib>=1)return `${gib.toFixed(1)} GiB`;
  if(bytes>=1024**2)return `${(bytes/1024**2).toFixed(1)} MiB`;
  if(bytes>=1024)return `${(bytes/1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

type Disk = AdminMonitorResponse['server_resources']['disk'];
function diskSummary(disk:NonNullable<Disk>) {
  const volume = disk.volume_used_bytes == null ? '' : ` · 当前卷 ${formatBytes(disk.volume_used_bytes)}`;
  return `已用 ${formatBytes(disk.used_bytes)} / 总量 ${formatBytes(disk.total_bytes)} · 可用 ${formatBytes(disk.available_bytes)}${volume}`;
}

export function ServerResourceIndicator() {
  const [selected,setSelected]=useState<'CPU'|'Memory'|'Disk'|null>(null);
  const query = useServerResources();
  const resources = query.data?.server_resources;
  const metrics = resources ? [
    {
      label: 'CPU' as const, percent: resources.cpu.usage_percent,
      value: `${resources.cpu.usage_percent.toFixed(0)}%`,
      detail: `CPU 使用率 ${resources.cpu.usage_percent.toFixed(1)}% · ${resources.cpu.core_count} 个逻辑核`,
    },
    {
      label: 'Memory' as const, percent: resources.memory.usage_percent,
      value: `${resources.memory.usage_percent.toFixed(0)}%`,
      detail: `内存已用 ${formatBytes(resources.memory.used_bytes)} / 总量 ${formatBytes(resources.memory.total_bytes)} · 使用率 ${resources.memory.usage_percent.toFixed(1)}%`,
    },
    {
      label: 'Disk' as const, percent: resources.disk?.usage_percent ?? null,
      value: resources.disk ? `${resources.disk.usage_percent.toFixed(0)}%` : 'Unavailable',
      detail: resources.disk
        ? `服务所在磁盘 ${resources.disk.mount} · ${diskSummary(resources.disk)} · 使用率 ${resources.disk.usage_percent.toFixed(1)}%`
        : '无法读取服务所在磁盘用量',
    },
  ] : [];
  const stale = query.isError && !!resources;
  const sampledTime = resources ? formatDisplayTimestamp(resources.sampled_at) : '';
  const status = stale ? '刷新失败，显示上次成功采样' : query.isError ? '服务器资源读取失败' : '服务器资源读取中';
  const title = resources
    ? [`部署服务器：${resources.hostname}`, ...metrics.map((metric) => metric.detail),
      `检测时间：${sampledTime}`, '容量单位：GiB · 每 5 秒刷新', ...(stale ? [status] : [])].join('\n')
    : status;

  const current=metrics.find(metric=>metric.label===selected);
  return (
    <>
    <div aria-label="部署服务器资源" title={title}
      className="workspace-indicator server-resource-indicator workspace-header-chip flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded border px-1.5 text-ui-11"
      style={{ borderColor: 'var(--border)' }}>
      {resources ? metrics.map(({ label, value, percent, detail }) => (
        <button type="button" key={label} aria-label={`${label} usage ${value}`} onClick={()=>setSelected(label)} title={`${detail}\n检测时间：${sampledTime}`} className="flex items-center gap-1 border-l pl-1.5" style={{ borderColor: 'var(--border)' }}>
          <span>{label}</span>
          <strong className="text-ui-11 font-medium tabular-nums">{metricText(value, resourceColor(percent))}</strong>
        </button>
      )) : <><Server className="h-3.5 w-3.5" aria-hidden="true" /><span role="status">{status}</span></>}
      {stale && <span role="status" title={status} aria-label={status} className="h-1.5 w-1.5 rounded-full" style={{ background: 'var(--error)' }} />}
    </div>
    {selected&&resources&&current&&<ResourceBreakdown key={selected} kind={selected} disk={selected==='Disk'?resources.disk:null} current={current} stale={stale} onClose={()=>setSelected(null)}/>}
    </>
  );
}

function ResourceBreakdown({kind,current,disk,stale,onClose}:{disk:Disk;kind:'CPU'|'Memory'|'Disk';current:{percent:number|null;value:string};stale:boolean;onClose:()=>void}) {
 const [path,setPath]=useState<string|undefined>();
 const [previous,setPrevious]=useState<Extract<Breakdown,{kind:'disk'}>>();
 const force=useRef(false);
 const resourceKind=kind==='CPU'?'cpu':kind==='Memory'?'memory':'disk';
 const query=useQuery({
  queryKey:['resource-breakdown',resourceKind,path],
  queryFn:()=>{
   const refresh=force.current;
   force.current=false;
   return refresh?api.admin.resourceBreakdown(resourceKind,path,true):api.admin.resourceBreakdown(resourceKind,path);
  },
  refetchInterval:q=>{
   const sample=q.state.data;
   return !q.state.error&&sample?.kind==='disk'&&sample.scanning?(sample.rows.length?2000:750):false;
  },
  retry:false,refetchOnWindowFocus:false,staleTime:kind==='Disk'?60000:0,gcTime:600000,
 });
 const result=query.data,processes=result&&result.kind!=='disk'?result.rows:[];
 const showingPrevious=result?.kind==='disk'&&result.scanning&&!result.rows.length&&previous?.path===result.path;
 const directories=showingPrevious&&previous?previous.rows:result?.kind==='disk'?result.rows:[];
 const scanning=result?.kind==='disk'&&result.scanning&&!query.isError;
 const busy=query.isFetching||scanning;
 const processTable=useTableModel(processes,[
  {key:'program',title:'Program',value:row=>row.program},
  {key:'user',title:'User',value:row=>row.user},
  {key:'pid',title:'PID',value:row=>row.pid},
  {key:'cpu',title:'CPU %',value:row=>row.cpu_percent},
  {key:'memory',title:'Memory',value:row=>row.memory_bytes},
 ]);
 const processPages=useTablePagination(processTable.rows.length,{initialPageSize:10,resetKey:JSON.stringify([processTable.sort,processTable.filters])});
 const directoryTable=useTableModel(directories,[{key:'directory',title:'Directory',value:row=>row.path},{key:'usage',title:'Used',value:row=>row.bytes}]);
 const directoryPages=useTablePagination(directoryTable.rows.length,{initialPageSize:10,resetKey:JSON.stringify([path,directoryTable.sort,directoryTable.filters])});
 const location=result?.kind==='disk'?result.path:path;
 const mount=result?.kind==='disk'?result.mount:disk?.mount;
 const up=location&&location!==mount?(location.slice(0,location.lastIndexOf('/'))||'/'):null;
 function navigate(target:string){setPrevious(undefined);setPath(target===mount?undefined:target);}
 function refresh(){
  if(result?.kind==='disk'&&result.rows.length)setPrevious(result);
  force.current=true;
  void query.refetch();
 }
 const status=kind==='Disk'&&(scanning||query.isPending)?showingPrevious?'扫描中 · 显示上次结果':`扫描中 · 已列出 ${directories.length} 个目录`:
   result?`Sampled ${formatDisplayTimestamp(result.sampled_at)}${result.kind==='disk'&&result.cached?' · Cached':''}${query.isFetching?' · Updating…':''}`:
   query.isPending?'Sampling processes…':'';
 const header=<div className="resource-dialog-header-actions flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1 text-xs font-normal">
  <span>Current usage <strong>{metricText(current.value, resourceColor(current.percent))}</strong></span>
  <span className="resource-dialog-sampled min-w-0 flex-1" role="status">{status}</span>
  <button type="button" className="rounded border px-2 py-1" style={{borderColor:'var(--border)'}} disabled={busy} onClick={refresh}>Refresh</button>
 </div>;
 return <Dialog title={`${kind} usage`} hideTitle size="report"
   className="resource-dialog" appearance="manager" onClose={onClose} wrapHeader actions={header}><div className="report-list space-y-2 text-xs">
  {disk&&<p className="tabular-nums">{diskSummary(disk)}</p>}
  {location&&<div className="flex flex-wrap items-center gap-2"><span className="min-w-0 flex-1 break-all">{location}</span>{up&&<button type="button" className="rounded border px-2 py-1" style={{borderColor:'var(--border)'}} disabled={busy} onClick={()=>navigate(up)}>Up</button>}</div>}
  {stale&&<p role="status">Showing the last successful usage sample.</p>}
  {query.isError&&result&&<p role="alert">Refresh failed; showing the previous sample.</p>}
  {query.isPending||(scanning&&!directories.length)?null:query.isError&&!result?<p role="alert">{query.error instanceof Error?query.error.message:'Resource details unavailable'}</p>:result?.kind==='disk'?<DataTable label="Directory usage" model={directoryTable} pagination={directoryPages} fitWidth className="disk-usage-table" empty={!directories.length} emptyMessage="未找到可读取的子目录">{tablePageRows(directoryTable.rows,directoryPages).map(row=><tr key={row.path}><td><button type="button" className="text-left" disabled={busy} onClick={()=>navigate(row.path)}>{row.path}</button></td><td>{formatBytes(row.bytes)}</td></tr>)}</DataTable>:<DataTable label="Process usage" model={processTable} pagination={processPages} minWidth={600} empty={!processes.length} emptyMessage="No readable processes found">{tablePageRows(processTable.rows,processPages).map(row=><tr key={row.pid}><td>{row.program}</td><td>{row.user}</td><td>{row.pid}</td><td>{row.cpu_percent===null?'—':`${row.cpu_percent.toFixed(1)}%`}</td><td>{formatBytes(row.memory_bytes)}</td></tr>)}</DataTable>}
  {result?.partial&&!scanning&&!query.isError&&<p role="status">{kind==='Disk'?'部分目录无权限读取或扫描超时，已列出的用量可能偏低。':'Results are incomplete because some entries were inaccessible or the scan was limited.'}</p>}
  {result&&result.kind!=='disk'&&<p style={{color:'var(--text-secondary)'}}>Top 100 by {kind==='CPU'?'CPU':'memory'}. {result.cpu_method==='sampled'?'CPU is measured over a short interval; one core equals 100%.':'CPU is the process average reported by the operating system.'} Memory is resident size and can include shared pages.</p>}
  {result?.kind==='disk'&&<p style={{color:'var(--text-secondary)'}}>仅列出当前卷占用最大的 100 个子目录，目录占用之和可能与磁盘已用空间不同。</p>}
 </div></Dialog>;
}
