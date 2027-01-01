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
