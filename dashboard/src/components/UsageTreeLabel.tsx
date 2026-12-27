import {Bot,ChevronRight,Cpu,Folder,UserRound} from 'lucide-react';
import type {UsageGroup} from './codex-usage-groups';
import './UsageTreeLabel.css';

const icons={user:UserRound,agent:Bot,project:Folder,model:Cpu,date:null};
const names={project:'项目',agent:'agent',user:'用户',model:'模型',date:'日期'};
type Kind=UsageGroup['kind'];

export function UsageTreeLabel({label,title,kind,childKind,size,depth,open,toggle,hideCount,missingModels,actionLabel=label}:{
  label:string;title?:string;kind:Kind;childKind?:Kind;size:number;depth:number;open:boolean;toggle:()=>void;
  hideCount?:boolean;missingModels?:boolean;actionLabel?:string;
}){
  const Icon=icons[kind];
  const count=hideCount?'':missingModels&&childKind==='model'?'模型明细不可用':
    size?`${size} ${names[childKind??'date']}`:'';
  const content=<>{Icon&&<Icon size={14} aria-hidden="true"/>}
    <span className="ci-group-title" title={title||label}>{label}</span>
    {count&&<span className="ci-count">{count}</span>}</>;
  const attrs={className:'ci-group-label','data-kind':kind,style:{paddingInlineStart:`calc(${depth} * var(--tree-indent, 14px))`}};
  if(!size)return <div {...attrs}><span className="ci-model-toggle-spacer" aria-hidden="true"/>{content}</div>;
  return <button {...attrs} type="button" aria-label={`${open?'收起':'展开'} ${actionLabel}`} aria-expanded={open} onClick={toggle}>
    <span className="ci-model-toggle" aria-hidden="true"><ChevronRight size={13}/></span>{content}
  </button>;
}
