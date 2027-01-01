import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { managedBin } from '../management-cli.js';
import type { Gateway } from './provider.js';

// Only the installed SDK profile we verified may inherit the upstream key.
// Invoke its package entry directly, never an arbitrary shell wrapper on PATH.
export function nodeClient(
  command: () => string,
  binary: string,
  name: string,
  version: string,
  entry: string,
  runtime: 'node' | 'node24' | 'bun' = 'node',
) {
  const observer = new URL('../../../data/model-events.mjs', import.meta.url).href;
  function resolve() {
    const configured = command();
    if (process.platform !== 'linux' || (configured !== binary && configured !== join(managedBin(), binary))) return;
    try {
      const root = realpathSync(dirname(managedBin()));
      const file = realpathSync(join(managedBin(), binary));
      if (!file.startsWith(root + sep)) return;
      const modules = file.includes('/node_modules/')
        ? file.slice(0, file.lastIndexOf('/node_modules/')) + '/node_modules'
        : join(file === join(root, 'bin', binary) ? root : dirname(file), 'node_modules');
      const pkg = join(modules, name);
      const metadata = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
      if (metadata.name !== name || metadata.version !== version) return;
      const script = realpathSync(join(pkg, entry));
      if (!script.startsWith(pkg + sep) || (file !== script && runtime !== 'node24')) return;
      const node =
        runtime !== 'node24'
          ? process.execPath
          : [join(modules, '.bin/node'), join(root, 'node24/node_modules/node-linux-x64/bin/node')].find((path) =>
              existsSync(path),
            );
      if (node) return { node, script };
    } catch {
      /* Unrecognized installations keep the scoped proxy. */
    }
  }
  return {
    observer,
    directClient: () => !!resolve(),
    launch(gateway: Gateway, args: string[], env: Record<string, string>) {
      if (!gateway.direct) return { command: command(), args, env };
      const client = resolve();
      if (!client) throw Error('模型客户端已变化，请重新启动');
      if (runtime === 'bun') return { command: client.script, args, env, control: gateway.direct };
      if (!gateway.credential) throw Error('缺少启动凭据');
      return {
        command: client.node,
        args: ['--import', observer, client.script, ...args],
        control: gateway.direct,
        env: { ...env, OCTO_KEY: gateway.credential() },
      };
    },
  };
}
