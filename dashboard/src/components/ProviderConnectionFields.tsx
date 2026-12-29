import type {ReactNode} from 'react';
import type {AgentManagementField} from '../lib/api';

interface RateInput {
  field?: AgentManagementField;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  onChange: (value:string)=>void;
}

export function ProviderRateInput({field,value,disabled,onChange,placeholder}:RateInput) {
  const label=field?.label || 'Provider 计费倍率';
  const invalid=value.trim() && (!/^\d{1,4}(?:\.\d{1,6})?$/.test(value.trim()) || Number(value)<=0);
  return <label className="agent-management-field provider-rate-input" title={field?.description}>
    <span>{label}</span>
    <input aria-label={label} inputMode="decimal" placeholder={placeholder??'留空按参考价'} value={value}
      disabled={disabled} readOnly={field?.readOnly} aria-invalid={!!invalid} onChange={event=>onChange(event.target.value)}/>
    {invalid&&<small>请输入正数，最多 4 位整数和 6 位小数</small>}
  </label>;
}

export function DefaultModelSelect({models,value,disabled,onChange}:{
  models:string[];value:string;disabled:boolean;onChange:(model:string)=>void;
}) {
  return <label className="provider-default-model">默认模型
    <select aria-label="默认模型" disabled={disabled||!models.length} value={models.includes(value)?value:models[0]??''}
      onChange={event=>onChange(event.target.value)}>
      {!models.length&&<option value="">请先启用模型</option>}
      {models.map(model=><option key={model}>{model}</option>)}
    </select>
  </label>;
}


export function ProviderConnectionFields({id,rate,name,endpoint,apiKey,configured,disabled,endpointLabel='API 地址',endpointHint,labelPrefix='',onChange}: {
  id?:string;rate?:RateInput;name:string;endpoint:string;apiKey:string;configured?:boolean;disabled?:boolean;
  endpointLabel?:string;endpointHint?:string;labelPrefix?:string;
  onChange:(field:'id'|'name'|'endpoint'|'apiKey',value:string)=>void;
}) {
  return <div className="provider-connection-fields">
    {id!==undefined&&<label className="agent-management-field"><span>Provider ID<b>*</b></span><input aria-label={`${labelPrefix}Provider ID`} value={id} disabled={disabled} onChange={event=>onChange('id',event.target.value.toLowerCase().replace(/[^a-z0-9_.-]/g,''))}/></label>}
    <label className="agent-management-field"><span>显示名称</span><input aria-label={labelPrefix?`${labelPrefix}Provider 名称`:'显示名称'} value={name} disabled={disabled} onChange={event=>onChange('name',event.target.value)}/></label>
    <label className="agent-management-field" title={endpointHint}><span>{endpointLabel}<b>*</b></span><input aria-label={`${labelPrefix}${endpointLabel}`} title={endpointHint} inputMode="url" value={endpoint} disabled={disabled} onChange={event=>onChange('endpoint',event.target.value)}/></label>
    <label className="agent-management-field"><span>API Key{configured&&<small className="agent-management-configured">已配置</small>}{id!==undefined&&!configured&&<b>*</b>}</span><input aria-label={`${labelPrefix}API Key`} type="password" autoComplete="new-password" value={apiKey} placeholder={configured?'留空保持不变':'输入 API Key'} disabled={disabled} onChange={event=>onChange('apiKey',event.target.value)}/></label>
    {rate&&<ProviderRateInput {...rate} disabled={disabled}/>}
  </div>;
}

export function ProviderAdvancedSettings({label,children}:{label:string;children:ReactNode}) {
  return <details className="provider-advanced-settings"><summary>{label}</summary>{children}</details>;
}
