import {beforeEach,expect,it,vi} from 'vitest';
import {buildHtmlPreview} from '../src/lib/html-preview';
import {conversationHtmlPreview} from '../src/lib/conversation-html';
import type {api} from '../src/lib/api';
const read=vi.fn(),preview=vi.fn();const files={read,preview} as unknown as typeof api.files;
beforeEach(()=>{read.mockReset();preview.mockReset();vi.stubGlobal('URL',Object.assign(URL,{createObjectURL:vi.fn(()=> 'blob:image'),revokeObjectURL:vi.fn()}));});
it('bundles local styles and scripts, isolates the document and blocks project escapes',async()=>{
 read.mockImplementation(async(path:string)=>({content:path.endsWith('.css')?'h1{color:blue}':'window.previewLoaded=true;'}));preview.mockResolvedValue(new Blob(['svg'],{type:'image/svg+xml'}));
 const result=await buildHtmlPreview('<html><head><link rel="stylesheet" href="style.css"></head><body><h1>网页</h1><script src="main.js"></script><img src="assets/diagram.svg"><img src="../../private.png"></body></html>','/project/index.html','/project',files,new AbortController().signal);
 const doc=new DOMParser().parseFromString(result.html,'text/html');expect(doc.querySelector('script[src]')?.getAttribute('src')).toMatch(/^data:text\/javascript/);expect(doc.querySelector('link')?.getAttribute('href')).toMatch(/^data:text\/css/);expect(doc.querySelector('img')?.getAttribute('src')).toBe('blob:image');expect(doc.querySelectorAll('img')[1].hasAttribute('src')).toBe(false);expect(preview).toHaveBeenCalledTimes(1);expect(result.html).toContain("connect-src blob: data:");result.dispose();expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:image');
});
it('does not fetch external URLs or unsafe embedded frames',async()=>{
 const result=await buildHtmlPreview('<base href="https://outside.test/"><iframe src="/private"></iframe><img src="https://outside.test/a.png"><form action="/api/settings"></form>','/project/index.html','/project',files,new AbortController().signal);
 expect(read).not.toHaveBeenCalled();expect(preview).not.toHaveBeenCalled();expect(result.html).not.toContain('<iframe');expect(result.html).toContain("form-action 'none'");expect(result.warnings).toContain('外部资源');
});
it('isolates a self-contained reply while keeping stylesheet rules and local SVG references',()=>{
 const preview=conversationHtmlPreview(`<!doctype html><html lang="zh-CN">
  <head><title>网页</title><meta http-equiv="refresh" content="0;url=/unsafe">
  <link rel="preload" href="https://example.invalid/preload"><style>.pulse{animation:pulse 1s infinite}</style></head>
  <body onload="window.fixture=true"><script>window.fixture=true</script><iframe src="/unsafe"></iframe>
  <noscript><a href="/unsafe">脚本关闭时的链接</a></noscript>
  <a href="#content" target="_top" ping="/unsafe">标题</a><a href="/unsafe">外部链接</a>
  <svg><defs><path id="shape" d="M0 0H30"/></defs><use href="#shape">
  <set attributeName="xlink:href" to="/unsafe"/></use></svg><h1 id="content">内容</h1></body></html>`)!;
 const doc=new DOMParser().parseFromString(preview.srcDoc,'text/html');
 expect(doc.documentElement.lang).toBe('zh-CN');
 expect(doc.head.firstElementChild?.getAttribute('http-equiv')).toBe('Content-Security-Policy');
 expect(doc.head.firstElementChild?.getAttribute('content')).toContain("default-src 'none'; style-src 'unsafe-inline'");
 expect(doc.querySelector('script,iframe,link,noscript,[onload],meta[http-equiv="refresh"],[ping],[target],svg set')).toBeNull();
 expect(doc.querySelector('a')?.getAttribute('href')).toBe('about:srcdoc#content');
 expect(doc.querySelectorAll('a')[1].getAttribute('href')).toBeNull();
 expect(doc.querySelector('svg use')?.getAttribute('href')).toBe('#shape');
 expect(doc.querySelector('style')?.textContent).toContain('animation:pulse');
 expect(preview.srcDoc).not.toContain('/unsafe');
});

it('keeps fragment links in a sandboxed file preview', async () => {
 const result = await buildHtmlPreview('<a href="#code">代码与公式</a><h2 id="code">Python</h2>', '/project/index.html', '/project', files, new AbortController().signal);
 const doc = new DOMParser().parseFromString(result.html, 'text/html');
 expect(doc.querySelector('a')?.getAttribute('href')).toBe('about:srcdoc#code');
});
