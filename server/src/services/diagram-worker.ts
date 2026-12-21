import {parentPort,workerData} from 'node:worker_threads';
import {access} from 'node:fs/promises';
import {join} from 'node:path';
import type {DiagramInput, RenderedDiagram} from './diagram-renderer.js';

class DiagramError extends Error {}
type Layout = {error?:string; width?:number; height?:number; svg?:string};
const origin = 'https://octoally-diagram.invalid';
const policy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src blob: data:; connect-src blob: data:; font-src 'self' data:; base-uri 'none'; form-action 'none'";
const timeout = 12000;

async function capture(input: DiagramInput, assets: string): Promise<RenderedDiagram> {
  await access(join(assets,'diagram.html'));
  const {chromium} = await import('playwright-core');
  const browser = await chromium.launch({
    chromiumSandbox:true, timeout:5000, env:{PATH:process.env.PATH, LANG:process.env.LANG},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const render = async () => {
      const page = await browser.newPage({
        viewport:{width:input.width,height:900}, deviceScaleFactor:input.scale, offline:true, serviceWorkers:'block',
      });
      // Only Vite's flat, trusted build artifacts exist on this virtual origin.
      // No dev server, platform cookie, API, workspace or network fallback.
      await page.context().route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || url.search || route.request().method() !== 'GET') return route.abort();
        if (url.pathname === '/diagram.html' && route.request().isNavigationRequest()) {
          return route.fulfill({path:join(assets,'diagram.html'),headers:{'content-security-policy':policy}});
        }
        if (!/^\/assets\/[\w.-]+\.(js|css|woff2?|ttf)$/.test(url.pathname)) return route.abort();
        await route.fulfill({path:join(assets,url.pathname)}).catch(() => route.abort());
      });
      await page.goto(origin + '/diagram.html');
      const layout = await page.evaluate(value =>
        (window as unknown as {drawDiagram:(input:DiagramInput)=>Promise<Layout>}).drawDiagram(value), input);
      if (layout.error) throw new DiagramError(layout.error);
      const width = Math.ceil(layout.width ?? 0), height = Math.ceil(layout.height ?? 0);
      if (!(width > 0 && height > 0) || Math.max(width,height)*input.scale > 8192 ||
          width*height*input.scale**2 > 16000000) throw new DiagramError('输出尺寸超限，请拆分内容或降低倍率');
      if (input.type === 'table' && width > input.width) await page.setViewportSize({width,height:900});
      const png = await page.locator('#output').screenshot({animations:'disabled'});
      if (png.length > 8*1024*1024) throw new DiagramError('PNG 超过 8 MiB，请降低倍率');
      // Report encoded dimensions, including browser rounding at fractional CSS edges.
      return {png, width:png.readUInt32BE(16), height:png.readUInt32BE(20), svg:layout.svg};
    };
    return await Promise.race([render(),new Promise<never>((_,reject) => {
      timer = setTimeout(() => reject(new DiagramError('渲染超时，请拆分内容后重试')),timeout);
    })]);
  } finally {
    clearTimeout(timer);
    await browser.close();
  }
}

// Only send a result after Chromium has exited. Transfer the bytes rather
// than making the HTTP thread serialize a screenshot.
try {
  const {png,...meta} = await capture(workerData.input,workerData.assets);
  const bytes = Uint8Array.from(png);
  parentPort!.postMessage({...meta,bytes},[bytes.buffer]);
} catch (error) {
  parentPort!.postMessage({error:error instanceof DiagramError ? error.message : null});
}
