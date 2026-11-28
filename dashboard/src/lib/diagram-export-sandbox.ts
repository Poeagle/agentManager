/** Fetch bundled converter code as text for use only inside the sandbox. */
export async function loadDiagramScript(url: string, signal?: AbortSignal): Promise<string> {
  const response = await fetch(url, { signal, redirect: 'error' });
  if (!response.ok) throw new Error('无法加载 draw.io 组件，请重试。');
  return response.text();
}

/** Run local third-party converters without application or network access. */
export async function runDiagramExport(scripts: string[], operation: string, label: string, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:600px;opacity:0;pointer-events:none';

  const script = (code: string) => `<script nonce="${nonce}">${code.replace(/<\/script/gi, '<\\/script')}</script>`;
  iframe.srcdoc = `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'">
    <body>${scripts.map(script).join('')}
    ${script(`(async () => {
      try {
        const output = await (${operation});
        parent.postMessage({ nonce: '${nonce}', output }, '*');
      } catch {
        parent.postMessage({ nonce: '${nonce}', failed: true }, '*');
      }
    })()`)}`;

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      signal?.removeEventListener('abort', abort);
      iframe.remove();
    };
    const fail = (error: unknown) => { cleanup(); reject(error); };
    const abort = () => fail(signal?.reason);
    const receive = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow || event.data?.nonce !== nonce) return;
      if (event.data.failed) return fail(new Error(`此图表无法转换为 ${label}，请尝试下载 Mermaid 源码或 SVG。`));
      cleanup();
      resolve(event.data.output);
    };
    const timer = setTimeout(() => fail(new Error(`${label} 转换超时，请重试。`)), 15000);
    window.addEventListener('message', receive);
    signal?.addEventListener('abort', abort, { once: true });
    document.body.append(iframe);
  });
}

export function diagramScriptInput(value: string): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}
