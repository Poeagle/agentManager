export const DEFAULT_APP_FONT='"Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC Variable", sans-serif';
export const HUMANIST_FONT = '人文阅读';
const sansStack = '"Inter Variable", "Noto Sans SC Variable", sans-serif';
export const bundledFonts = [
  {label:'阅读默认 · 宋体正文与黑体界面', family:'', stack:DEFAULT_APP_FONT},
  {label:'人文阅读 · Newsreader', family:HUMANIST_FONT, stack:sansStack},
  {label:'内置黑体 · Noto Sans SC', family:'Noto Sans SC', stack:sansStack},
  {label:'内置宋体 · Noto Serif SC', family:'Noto Serif SC', stack:'"Lora Variable", "Noto Serif SC Variable", serif'},
  {label:'霞鹜文楷 · 屏幕版', family:'LXGW WenKai Screen', stack:'"LXGW WenKai Screen", "Noto Serif SC Variable", serif'},
  {label:'站酷小薇体', family:'ZCOOL XiaoWei', stack:'"ZCOOL XiaoWei", "Noto Serif SC Variable", serif'},
  {label:'Source Sans 3 · 搭配黑体', family:'Source Sans 3', stack:'"Source Sans 3 Variable", "Noto Sans SC Variable", sans-serif'},
  {label:'Source Serif 4 · 搭配宋体', family:'Source Serif 4', stack:'"Source Serif 4 Variable", "Noto Serif SC Variable", serif'},
];

export const APP_FONT_OPTIONS = [
  ...bundledFonts,
  {label:'微软雅黑',family:'Microsoft YaHei'},
  {label:'苹方',family:'PingFang SC'},
  {label:'思源黑体',family:'Source Han Sans SC'},
  {label:'Noto Sans CJK',family:'Noto Sans CJK SC'},
  {label:'鸿蒙黑体',family:'HarmonyOS Sans SC'},
  {label:'黑体',family:'SimHei'},
  {label:'华文宋体 · Songti SC',family:'Songti SC'},
  {label:'宋体',family:'SimSun'},
  {label:'思源宋体',family:'Source Han Serif SC'},
  {label:'Noto Serif CJK',family:'Noto Serif CJK SC'},
  {label:'楷体',family:'KaiTi'},
  {label:'楷体 · Kaiti SC',family:'Kaiti SC'},
  {label:'华文仿宋',family:'STFangsong'},
  {label:'Fandol 仿宋',family:'FandolFang'},
  {label:'仿宋',family:'FangSong'},
  {label:'霞鹜文楷 · 本机版',family:'LXGW WenKai'},
  {label:'Arial',family:'Arial'},
  {label:'Georgia',family:'Georgia'},
  {label:'Helvetica Neue',family:'Helvetica Neue'},
  {label:'Palatino',family:'Palatino'},
  {label:'Times New Roman',family:'Times New Roman'},
  {label:'Verdana',family:'Verdana'},
];

export function bundledFont(name: string) {
  return bundledFonts.find(option => option.family === name);
}

export function validAppFont(value:string):boolean {
  return /^[\p{L}\p{N}\p{M} _.()（）·&+'-]{0,100}$/u.test(value);
}
export function appFontStack(value:string|null|undefined):string {
  const name=value?.trim()||'';
  const preset = bundledFont(name);
  if (preset) return preset.stack;
  return name&&validAppFont(name)?`"${name}", ${DEFAULT_APP_FONT}`:DEFAULT_APP_FONT;
}
export function applyAppFont(value:string|null|undefined):void {
  const style = document.documentElement.style;
  const font = appFontStack(value);
  style.setProperty('--app-font-family', font);
  const humanist = value?.trim() === HUMANIST_FONT;
  if (humanist) style.setProperty('--reading-heading-font', 'var(--humanist-heading-font)');
  else style.removeProperty('--reading-heading-font');
  if (humanist || font === DEFAULT_APP_FONT) style.removeProperty('--prose-text');
  else style.setProperty('--prose-text', 'var(--app-font-weight) 1rem/var(--type-prose-leading) var(--app-font-family)');
}

export function applyAppFontSize(value?:string) {
  document.documentElement.style.setProperty('--app-font-size', `${value || '16'}px`);
}

export type ClientFont = {family: string; size: string};

function fontKey(userId: string) {
  return 'agents:font:' + userId;
}

function readFont(storage: 'sessionStorage' | 'localStorage', key: string): ClientFont | undefined {
  try {
    const value = JSON.parse(window[storage].getItem(key) ?? 'null');
    if (typeof value?.family === 'string' && validAppFont(value.family)
        && typeof value.size === 'string' && /^(?:1[0-9]|2[0-9]|3[0-2])$/.test(value.size)) {
      return {family: value.family, size: value.size};
    }
  } catch {
    // Storage may be disabled or contain an obsolete entry.
  }
}

export function clientFont(userId: string): ClientFont {
  const key = fontKey(userId);
  // A session-only snapshot may have inherited the old platform font.
  // Explicit choices always have a per-account localStorage record.
  const saved = readFont('localStorage', key);
  const current = readFont('sessionStorage', key);
  if (saved && current) return current;
  const initial = saved ?? {family: '', size: '16'};
  // Snapshot the starting choice. A save in another tab must not affect a reload here.
  try { sessionStorage.setItem(key, JSON.stringify(initial)); } catch { /* read-only storage */ }
  return initial;
}

export function saveClientFont(userId: string, font: ClientFont) {
  const key = fontKey(userId);
  const value = JSON.stringify(font);
  try {
    const previous = sessionStorage.getItem(key);
    sessionStorage.setItem(key, value);
    try {
      localStorage.setItem(key, value);
    } catch (error) {
      if (previous === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, previous);
      throw error;
    }
  } catch {
    throw new Error('无法保存字体，请允许此网站使用浏览器存储。');
  }
}
