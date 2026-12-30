export const DEFAULT_APP_FONT='"Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC Variable", sans-serif';
export const APP_FONT_OPTIONS=[
  {id:'system',label:'阅读默认 · 宋体正文与黑体界面',family:''},
  {id:'sans',label:'内置黑体 · Noto Sans SC',family:'Noto Sans SC'},
  {id:'serif',label:'内置宋体 · Noto Serif SC',family:'Noto Serif SC'},
  {id:'yahei',label:'微软雅黑',family:'Microsoft YaHei'},
  {id:'pingfang',label:'苹方',family:'PingFang SC'},
  {id:'source-han',label:'思源黑体',family:'Source Han Sans SC'},
  {id:'noto',label:'Noto Sans CJK',family:'Noto Sans CJK SC'},
  {id:'wenkai',label:'霞鹜文楷',family:'LXGW WenKai'},
  {id:'arial',label:'Arial',family:'Arial'},
] as const;

export function validAppFont(value:string):boolean {
  return /^[\p{L}\p{N} _.-]{0,100}$/u.test(value);
}
export function appFontStack(value:string|null|undefined):string {
  const name=value?.trim()||'';
  if (name === 'Noto Sans SC') return '"Inter Variable", "Noto Sans SC Variable", sans-serif';
  if (name === 'Noto Serif SC') return '"Lora Variable", "Noto Serif SC Variable", serif';
  return name&&validAppFont(name)?`"${name}", ${DEFAULT_APP_FONT}`:DEFAULT_APP_FONT;
}
export function applyAppFont(value:string|null|undefined):void {
  const style = document.documentElement.style;
  const font = appFontStack(value);
  style.setProperty('--app-font-family', font);
  // A user-selected font also takes precedence over platform-specific reading defaults.
  if (font === DEFAULT_APP_FONT) style.removeProperty('--custom-app-font');
  else style.setProperty('--custom-app-font', font);
}

export function applyAppFontSize(value?:string) {
  document.documentElement.style.setProperty('--app-font-size', `${value || '16'}px`);
}
