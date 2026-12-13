import type {InputHTMLAttributes} from 'react';
import './StatusToggle.css';

type Props = InputHTMLAttributes<HTMLInputElement> & {
  states?: readonly [string, string];
  unknown?: boolean;
};

export function StatusToggle({states = ['未启用', '已启用'], unknown, ...input}: Props) {
  return <span className="status-toggle">
    <input {...input} type="checkbox" />
    <span>{unknown ? '未知' : states[input.checked ? 1 : 0]}</span>
  </span>;
}

export function ImageInputToggle({model, value, disabled, onChange}: {
  model: string;
  value: boolean | null | undefined;
  disabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return <label><StatusToggle aria-label={`${model} 图片输入`} states={['不支持', '支持']}
    checked={value === true} unknown={value == null} disabled={disabled}
    onChange={event => onChange(event.target.checked)} /></label>;
}
