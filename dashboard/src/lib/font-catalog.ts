import {APP_FONT_OPTIONS, bundledFont, HUMANIST_FONT, validAppFont} from './app-font';

export type LocalFace = {family: string; fullName?: string; postscriptName?: string};
export const fontStyles = ['黑体', '宋体', '楷体', '仿宋', '等宽', '其他'] as const;
type FontStyle = typeof fontStyles[number];

export function fontKey(name: string) {
  return name.normalize('NFKC').toLowerCase().replace(/[\s._-]+/g, '');
}

// Font Access exposes names, not typographic classifications.
function category(name: string): FontStyle {
  if (/仿宋|fangsong|fandolfang|^stfs/.test(name)) return '仿宋';
  if (/楷|kaiti|stkai|wenkai|fandolkai|kaisc/.test(name)) return '楷体';
  if (/等宽|mono|courier|consolas|menlo|code|fixed/.test(name)) return '等宽';
  if (/黑|sans|gothic|simhei|heiti|yahei|pingfang|arial|helvetica|verdana/.test(name)) return '黑体';
  if (/宋|明朝|明體|明体|serif|song|simsun|mincho|georgia|palatino|timesnewroman/.test(name)) return '宋体';
  return '其他';
}

// Some platforms expose only one localized name.
const translations = [
  ['朱雀仿宋', 'zhuquefangsong'], ['霞鹜文楷', 'lxgwwenkai'], ['思源宋体', 'sourcehanserif'],
  ['思源黑体', 'sourcehansans'], ['苹方', 'pingfang'], ['微软雅黑', 'microsoftyahei'],
];

export function fontCatalog(faces: LocalFace[]) {
  const local = new Map<string, {family: string; aliases: Set<string>}>();
  for (const face of faces) {
    const family = face.family.trim();
    if (!family || !validAppFont(family)) continue;
    const key = family.toLowerCase();
    const entry = local.get(key) ?? {family, aliases: new Set<string>()};
    for (const alias of [face.fullName, face.postscriptName]) {
      if (alias) entry.aliases.add(fontKey(alias));
    }
    local.set(key, entry);
  }

  function row(family: string, label: string) {
    const installed = local.get(family.toLowerCase());
    const source = bundledFont(family) ? '内置' : installed ? '本机' : '待确认';
    const name = fontKey(family) + ' ' + fontKey(label);
    const aliases = installed ? [...installed.aliases].join(' ') : '';
    const names = name + ' ' + aliases;
    const style = !family ? '宋体' : family === HUMANIST_FONT ? '黑体' : category(names);
    const search = [names, style, ...translations.filter(([zh, en]) =>
      names.includes(zh) || names.includes(en)).flat()].join(' ');
    return {family, label, style, source, search, installed: !!installed};
  }
  const presets = APP_FONT_OPTIONS.map(option => row(option.family, option.label));
  const known = new Set(presets.map(font => font.family.toLowerCase()));
  const extra = [...local].filter(([key]) => !known.has(key)).map(([,entry]) => row(entry.family, entry.family));
  return [...presets.filter(font => font.source !== '待确认'), ...extra,
    ...presets.filter(font => font.source === '待确认')];
}
