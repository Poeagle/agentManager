import {bundledFont, HUMANIST_FONT} from '../lib/app-font';
import {useEffect, useState} from 'react';

// A CSS family name and FontFaceSet.check() can both report success when a
// local face is missing. Compare the selected sample with two known fallbacks.
// Check only this sample and keep the pixels local.
async function checkSample(family: string, sample: string, sans: string, serif: string) {
  const canvas = document.createElement('canvas');
  canvas.width = 300;
  canvas.height = 48;
  const ctx = canvas.getContext('2d', {willReadFrequently: true});
  if (!ctx) return '待确认';
  const faces = [sans, serif].map(name => '32px "' + name + '"');
  await Promise.all(faces.map(font => document.fonts.load(font, sample)));
  const draw = (font: string) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.font = font;
    ctx.fillText(sample, 0, 36);
    return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  };
  const same = (a: Uint8ClampedArray, b: Uint8ClampedArray) => a.every((v, i) => v === b[i]);
  const [first, second] = faces.map(draw);
  if (same(first, second)) return '待确认';
  const [a, b] = [sans, serif].map(name => draw('32px "' + family + '", "' + name + '"'));
  if (same(a, b)) return '可用';
  return same(a, first) && same(b, second) ? '已回退' : '部分回退';
}

export function FontStatus({family}: {family: string}) {
  const bundled = bundledFont(family);
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (bundled || !document.fonts) return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const [zh, en] = await Promise.all([
          checkSample(family, '项目与对话', 'Noto Sans SC Variable', 'Noto Serif SC Variable'),
          checkSample(family, 'Agent 0123', 'Inter Variable', 'Lora Variable'),
        ]);
        if (current) setStatus('中文' + zh + ' · 英文' + en);
      } catch {
        if (current) setStatus('浏览器无法检查字形，请对照预览');
      }
    }, 180);
    return () => { current = false; clearTimeout(timer); };
  }, [family, bundled]);

  return <div role="status" className="mb-2 text-xs" style={{color:status.includes('回退')?'var(--accent-ink)':'var(--text-secondary)'}}>
    {!family ? '默认字体 · 无需安装' : bundled ? '内置字体 · 无需安装' : status || (document.fonts ? '正在检查本机字形…' : '请对照预览')}
    {status.includes('回退') && '，可改选内置字体'}
  </div>;
}

export function HumanistHeading() {
  return <div style={{fontFamily:'var(--reading-heading-font)', fontSize:'var(--type-heading-2)',
    fontWeight:'var(--type-strong)', letterSpacing:'var(--type-heading-tracking)', lineHeight:'var(--type-heading-leading)'}}>
    下一步 · What’s next
  </div>;
}

export function FontPreview({family}: {family: string}) {
  return <div className="rounded-xl border p-3" style={{overflowWrap:'anywhere', borderColor:'var(--border)',background:'var(--bg-secondary)'}}>
    <FontStatus key={family} family={family} />
    {family === HUMANIST_FONT && <HumanistHeading/>}
    <div aria-label="字体预览" style={{font:'var(--prose-text)'}}>项目、对话与<strong className="reading-emphasis">任务进展</strong> · Agent 0123</div>
    <div style={{font:'var(--user-message-text)'}}>输入框 · Agent 0123</div>
    <code style={{fontFamily:'var(--code-font-family)',fontSize:'var(--code-font-size)'}}>const count = 123</code>
  </div>;
}
