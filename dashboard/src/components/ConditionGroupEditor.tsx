import type {ReactNode} from 'react';
import {Plus,X} from 'lucide-react';
import './ConditionGroupEditor.css';

export interface ConditionGroup<T>{operator:'and'|'or';conditions:Array<T|ConditionGroup<T>>}

interface ConditionGroupEditorProps<T> {
 group: ConditionGroup<T>;
 onChange: (value: ConditionGroup<T>) => void;
 title: string;
 heading: string;
 makeCondition: () => T;
 renderCondition: (condition: T, change: (value: T) => void, label: string) => ReactNode;
 emptyText: string;
 help: string;
 phase?: string;
 depth?: number;
}

export function ConditionGroupEditor<T extends {type:string}>({group,onChange,title,heading,makeCondition,renderCondition,emptyText,help,phase,depth=1}: ConditionGroupEditorProps<T>){
 const nested=depth>1;
 const update=(index:number,value:T|ConditionGroup<T>)=>onChange({...group,conditions:group.conditions.map((c,i)=>i===index?value:c)});
 const remove=(index:number)=>onChange({...group,conditions:group.conditions.filter((_,i)=>i!==index)});
 const operatorLabel=group.operator==='and'?'且':'或';
 const operatorSummary=group.operator==='and'?'全部满足':'任一满足';
 const toggleOperator=()=>onChange({...group,operator:group.operator==='and'?'or':'and'});
 return <section aria-label={title} className="schedule-condition-panel" data-phase={phase} data-nested={nested}>
  <div className="rule-group-header flex flex-wrap items-center justify-between gap-1.5">
   {!nested&&<h3 className="font-semibold">{heading}</h3>}
   <div className="rule-group-actions flex flex-wrap items-center gap-2">
    <span className="rule-group-operator">
          <span className="rule-group-operator-summary">{operatorSummary}</span>
          <button type="button" className="rule-operator-toggle" aria-label={`${title}组合方式`} title={`点击切换为${group.operator==='and'?'或':'且'}`} onClick={toggleOperator}>{operatorLabel}</button>
        </span>
    <button type="button" aria-label={`${title}添加条件`} disabled={group.conditions.length>=20} onClick={()=>onChange({...group,conditions:[...group.conditions,makeCondition()]})} className="flex items-center gap-1 text-xs" style={{color:'var(--accent)'}}><Plus size={12}/>添加条件</button>
    <button type="button" aria-label={`${title}添加分组`} disabled={depth>=4||group.conditions.length>=20} onClick={()=>onChange({...group,conditions:[...group.conditions,{operator:group.operator==='and'?'or':'and',conditions:[makeCondition()]}]})} className="flex items-center gap-1 text-xs" style={{color:'var(--accent)'}}><Plus size={12}/>分组</button>
   </div>
  </div>
  <div className="rule-conditions">
   {!group.conditions.length&&<p className="py-2 text-[11px]" style={{color:'var(--text-muted)'}}>{emptyText}</p>}
   {group.conditions.map((condition,index)=>{
    const label=`${title} ${index+1}`;
    const subgroup='conditions' in condition;
    const connector = index > 0 && (
      <button type="button" className="rule-connector" aria-label={`${title}连接方式`}
        title={`点击切换为${group.operator==='and'?'或':'且'}`} onClick={toggleOperator}>{operatorLabel}</button>
    );
    const row=<div className={subgroup?'rule-subgroup':'rule-row'}>
     {subgroup?<ConditionGroupEditor group={condition} onChange={value=>update(index,value)} title={`${label}分组`} heading={heading} makeCondition={makeCondition} renderCondition={renderCondition} emptyText={emptyText} help={help} phase={phase} depth={depth+1}/>:renderCondition(condition,value=>update(index,value),label)}
     <button type="button" aria-label={`删除${label}${subgroup?'分组':''}`} onClick={()=>remove(index)} className="rule-remove" style={{color:'var(--text-muted)'}}><X size={14}/></button>
    </div>;
    const key=`${index}-${subgroup?'group':condition.type}`;
    return <div key={key} className="rule-clause">{connector}{row}</div>;
   })}
  </div>
  {!nested&&group.conditions.length>0&&<p className="rule-help">{help}</p>}
 </section>;
}
