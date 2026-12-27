import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, normalizePath, type DepOptimizationMetadata } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ command, mode }) => {
  const port = Number(process.env.VITE_PORT) || 42011;
  const renderer = mode === 'diagram-renderer';
  return {
    ...(renderer && {base: './', publicDir: false}),
    plugins: [react(), tailwindcss(), {
      // The dev client reloads the entire document after its socket recovers.
      // A backgrounded phone must reconnect the platform streams independently.
      // Keep the module's CSS helpers and desktop HMR intact. The phone and
      // desktop socket assertions in phone-settings.spec guard Vite upgrades.
      name: 'keep-phone-workspace-on-reconnect',
      apply: 'serve',
      enforce: 'post',
      transform(code, id) {
        if (!id.endsWith('/vite/dist/client/client.mjs')) return;
        const connect = 'transport.connect(createHMRHandler(handleMessage));';
        if (!code.includes(connect)) {
          this.warn('Vite client changed. Check the phone reconnect test before upgrading.');
          return;
        }
        const phone = '(pointer: coarse) and (max-width: 767px), (pointer: coarse) and (max-width: 960px) and (max-height: 500px)';
        return code.replace(connect, `if (!globalThis.matchMedia?.('${phone}').matches) ${connect}`);
      },
    }, {
      name: 'check-optimized-dependencies',
      apply: 'serve',
      config({ root = process.cwd(), cacheDir }) {
        if (!cacheDir) return;
        const deps = resolve(root, cacheDir, 'deps');
        try {
          // A single missing source breaks re-optimization of every new import.
          const { optimized }: DepOptimizationMetadata = JSON.parse(readFileSync(resolve(deps, '_metadata.json'), 'utf8'));
          if (Object.values(optimized).some(({ src }) => src && !existsSync(resolve(deps, src)))) {
            return { optimizeDeps: { force: true } };
          }
        } catch {
          // Vite already rebuilds missing or unreadable metadata.
        }
      },
      configResolved(config) {
        // Vite 7 checks npm's hidden lockfile, which can survive a checkout
        // that removes a package. Recheck on changes to the tracked lockfile.
        config.configFileDependencies.push(normalizePath(resolve(config.root, 'package-lock.json')));
      },
    }, {
      name: 'watch-shared-server-sources',
      apply: 'serve',
      configureServer({ config, watcher }) {
        // Dashboard imports these files from outside the Vite root. Watch their
        // directory so replacing a file during a Git checkout keeps HMR working.
        if (mode !== 'e2e') watcher.add(resolve(config.root, '../server/src/shared'));
      },
    }],
    // Dev and Playwright servers run concurrently from the same source tree.
    // Sharing optimized files lets one server overwrite another server's React
    // chunks while its transform cache still points at the previous graph.
    cacheDir: process.env.VITE_CACHE_DIR || (command === 'serve' ? `node_modules/.vite-dev-${port}` : 'node_modules/.vite-build'),
    resolve: {
      dedupe: ['react', 'react-dom'],
      // Mermaid's ELK loader doesn't expose port constraints through initialize().
      alias: [{ find: /^elkjs\/lib\/elk\.bundled\.js$/, replacement: resolve(__dirname, 'src/lib/mermaid-elk.ts') }],
    },
    optimizeDeps: {
      // Mermaid imports the local adapter via this alias. Keep it live even
      // when Vite reuses the prebundled CommonJS engine across checkouts.
      exclude: ['elkjs/lib/elk.bundled.js'],
      // Prebundle the lazy Markdown editor alongside the application's runtime.
      include: [
        'elkjs/lib/elk.bundled', 'fflate',
        'react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime',
        '@tiptap/react', '@tiptap/starter-kit', '@tiptap/markdown', '@tiptap/extension-image',
        '@tiptap/extension-table', '@tiptap/extension-task-list', '@tiptap/extension-task-item',
      ],
    },
    build: {
      ...(renderer && {outDir: 'dist/diagram-renderer'}),
      rollupOptions: {
        input: renderer ? resolve(__dirname, 'diagram.html') : {
          index: resolve(__dirname, 'index.html'),
          iphone: resolve(__dirname, 'iphone.html'),
        },
        output: {
          manualChunks(id) {
            if (!id.includes('/node_modules/')) return undefined;
            if (id.includes('/@tiptap/') || id.includes('/prosemirror-')) return 'markdown-editor';
            if (/\/@codemirror\/lang-(css|html|javascript|json|markdown)\//.test(id)
              || /\/@lezer\/(css|html|javascript|json|markdown)\//.test(id)) return 'editor-web-languages';
            if (/\/@codemirror\/lang-(cpp|java|python|rust)\//.test(id)
              || /\/@lezer\/(cpp|java|python|rust)\//.test(id)) return 'editor-code-languages';
            if (id.includes('/@codemirror/') || id.includes('/@lezer/') || id.includes('/@uiw/')) return 'editor-core';
            if (id.includes('/react-markdown/') || id.includes('/remark-') || id.includes('/micromark') || id.includes('/mdast-')) return 'markdown-vendor';
            if (id.includes('/lucide-react/')) return 'icons-vendor';
            if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/') || id.includes('/@tanstack/') || id.includes('/zustand/')) return 'react-vendor';
            return undefined;
          },
        },
      },
    },
    server: {
      // A checkout can briefly truncate a module. Wait for the write to settle
      // before invalidating its cached exports. E2E uses a fixed source tree.
      ...(mode === 'e2e'
        ? { watch: null, hmr: false }
        : { watch: { awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 20 } } }),
      // dev server 端口;agentmanager-dev 用 VITE_PORT 覆盖。仅影响 dev——vite build 不读 server.*
      port,
      // 监听所有网卡，让局域网内的其他设备也能打开并登录 dev dashboard。
      host: true,
      // Vite 7 默认拒绝 Host 头不在白名单里的请求(返回 "Blocked request. This host is
      // not allowed.")。放行所有 host，否则用局域网 IP、域名、反代或隧道打开会
      // 403。仅 dev 生效——生产是 Fastify 托管的静态构建，不受影响。
      allowedHosts: true,
      proxy: {
        '/api': {
          // 默认连本机生产后端 :42010;agentmanager-dev 设 VITE_API_TARGET 指向 dev 后端 :42020
          target: process.env.VITE_API_TARGET || 'http://127.0.0.1:42010',
          ws: true,
          configure(proxy) {
            // Replace supplied values. The API accepts this header only from
            // loopback, where this development proxy connects to the backend.
            const clientIp=(outgoing:{setHeader:(name:string,value:string)=>void},incoming:{socket:{remoteAddress?:string}})=>{
              outgoing.setHeader('x-agentmanager-client-ip',incoming.socket.remoteAddress||'');
            };
            proxy.on('proxyReq',clientIp);
            proxy.on('proxyReqWs',clientIp);
          },
        },
      },
    },
  };
});
