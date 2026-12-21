import {useEffect, useState, type ImgHTMLAttributes} from 'react';
import {X} from 'lucide-react';
import {highlight, type FlowTrace} from '../lib/mermaid-trace';
import './MermaidTrace.css';

export function useNodeTrace(trace?: FlowTrace) {
  const [selection, select] = useState<{trace: FlowTrace; id: string; url: string}>();
  const current = selection?.trace === trace ? selection : undefined;
  if (selection && !current) select(undefined);
  useEffect(() => {
    if (current) return () => URL.revokeObjectURL(current.url);
  }, [current]);
  const close = () => select(undefined);
  function choose(id: string) {
    if (!trace || id === current?.id) return close();
    const url = URL.createObjectURL(new Blob([highlight(trace,id)],{type:'image/svg+xml'}));
    select({trace,id,url});
  }
  const node = trace?.nodes.find(n => n.id === current?.id);
  const links = trace?.links.filter(e => e.from === node?.id || e.to === node?.id) ?? [];
  const details = node && trace && <div className="mermaid-trace" role="region" aria-label="节点追踪">
    <div className="mermaid-trace-title">
      <strong>{node.name}</strong>
      <button type="button" aria-label="退出追踪" title="退出追踪" onClick={close}><X size={14}/></button>
    </div>
    {(['输入','输出','双向','连接'] as const).map(title => {
      const edges = links.filter(l => (l.relation === '单向' ? l.to === node.id ? '输入':'输出' : l.relation) === title);
      return edges.length ? <div className="mermaid-trace-links" key={title}>
        <span>{title} {edges.length}</span>
        {edges.map(e => {
          const other = trace.nodes.find(n => n.id === (e.from === node.id ? e.to : e.from))!;
          return <button type="button" key={e.id} onClick={()=>choose(other.id)}>
            {other.name}{e.label && <small>{e.label}</small>}
          </button>;
        })}
      </div> : null;
    })}
  </div>;
  const renderImage = (props: ImgHTMLAttributes<HTMLImageElement>) => trace ? <div className="mermaid-trace-image"
    onKeyDown={e=>{if(e.key==='Escape' && current){ e.preventDefault(); e.stopPropagation(); close(); }}}>
    <img {...props} src={current?.url ?? props.src}/>
    {trace.nodes.map(({id,name,left,top,width,height})=><button key={id} type="button"
      aria-label={'追踪 '+name} title={'追踪 '+name} aria-pressed={id===node?.id}
      style={{left:left+'%',top:top+'%',width:width+'%',height:height+'%'}}
      onClick={()=>choose(id)}/>)}
  </div> : <img {...props}/>;
  return {details, renderImage};
}
