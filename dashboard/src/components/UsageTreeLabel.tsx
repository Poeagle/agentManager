import {Bot,ChevronRight,Folder,UserRound} from 'lucide-react';
import type {UsageGroup} from './codex-usage-groups';
import './UsageTreeLabel.css';

const icons={user:UserRound,agent:Bot,project:Folder,date:null,model:null};
const names={project:'项目',agent:'agent',user:'用户',date:'日期',model:'模型'};
type Kind=UsageGroup['kind'];

export function UsageTreeLabel({label,title,kind,childKind,size,depth,open,toggle,hideCount,countColor,badge,expandable}:{
  label:string;title?:string;kind:Kind;childKind?:Kind;size:number;depth:number;open:boolean;toggle:()=>void;
  expandable?:boolean;hideCount?:boolean;countColor?:string;badge?:{text:string;description:string};
}){
  const Icon=icons[kind];
  const count=hideCount||!size?null:<span className="ci-count">
    {countColor?<span data-metric-value="" style={{color:countColor}}>{size}</span>:size}<span className="ci-count-unit"> {names[childKind??'date']}</span>
  </span>;
  const name=<span className="ci-group-title" title={title||label}>{label}</span>;
  const content=<>{Icon&&<Icon size={14} aria-hidden="true"/>}
    {badge?<span className="ci-badged-name">{name}
      <span className="ci-name-badge" title={badge.description}>{badge.text}</span>
    </span>:name}
    {count}</>;
  const attrs={className:'ci-group-label','data-kind':kind,'aria-description':badge?.description,style:{paddingInlineStart:`calc(${depth} * var(--tree-indent, 14px))`}};
  if(!size&&!expandable)return <div {...attrs}><span className="ci-model-toggle-spacer" aria-hidden="true"/>{content}</div>;
  return <button {...attrs} type="button" aria-label={`${open?'收起':'展开'} ${label}`} aria-expanded={open} onClick={toggle}>
    <span className="ci-model-toggle" aria-hidden="true"><ChevronRight size={13}/></span>{content}
  </button>;
}
