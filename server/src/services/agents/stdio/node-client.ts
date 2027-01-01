import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, join, sep } from 'node:path';
import { satisfies } from 'semver';
import { managedBin, toolPath } from '../management-cli.js';
import type { Gateway } from './provider.js';

function trustedFile(path: string) {
  const info = lstatSync(path);
  return info.isFile() && !(info.mode & 0o022) && (info.uid === 0 || info.uid === process.getuid?.());
}

function manifest(dir: string) {
  const file = join(dir, 'package.json');
  if (!trustedFile(file) || statSync(file).size > 256 * 1024 || realpathSync(dir) !== dir) return;
  return JSON.parse(readFileSync(file, 'utf8'));
}

// Follow the selected executable, never skip a custom wrapper earlier on PATH.
// macOS also supports npm global packages in the standard Homebrew prefixes.
function installation(configured: string, binary: string) {
  const bin = managedBin();
  const selected = configured === binary
    ? toolPath().split(delimiter).map(dir => join(dir, binary)).find(path => existsSync(path))
    : configured;
  if (!selected) return;
  const managed = selected === join(bin, binary);
  if (!managed && (process.platform !== 'darwin' ||
      ![`/opt/homebrew/bin/${binary}`, `/usr/local/bin/${binary}`].includes(selected) ||
      !lstatSync(selected).isSymbolicLink())) return;
  const file = realpathSync(selected);
  if (managed) {
    const root = realpathSync(dirname(bin));
    if (!file.startsWith(root + sep)) return;
    const modules = file.includes('/node_modules/')
      ? file.slice(0, file.lastIndexOf('/node_modules/')) + '/node_modules'
      : join(dirname(file), 'node_modules');
    return { file, modules, root, managed: true };
  }
  const modules = join(dirname(dirname(selected)), 'lib/node_modules');
  if (!file.startsWith(modules + sep)) return;
  return { file, modules, root: dirname(bin), managed: false };
}

// A global dsh can require a newer Node than the server. Only use the private
// runtime installed alongside the CLI or inside managed-tools/node24.
function node24(root: string, modules: string, managed: boolean, engines?: string) {
  const local = join(modules, '.bin/node');
  if (managed && existsSync(local)) {
    const node = realpathSync(local);
    if (!node.startsWith(root + sep) || !trustedFile(node)) return;
    const pkg = dirname(dirname(node));
    const metadata = manifest(pkg);
    if (node === join(pkg, 'bin/node') && metadata?.name === 'node' &&
        satisfies(metadata.version, '24') && (!engines || satisfies(metadata.version, engines))) return node;
    return;
  }
  const name = process.platform === 'darwin' && process.arch === 'arm64'
    ? 'node-bin-darwin-arm64' : `node-${process.platform}-${process.arch}`;
  const pkg = join(realpathSync(root), 'node24/node_modules', name);
  const metadata = manifest(pkg);
  const node = join(pkg, 'bin/node');
  if (metadata?.name === name && satisfies(metadata.version, '24') && (!engines || satisfies(metadata.version, engines)) &&
      trustedFile(node) && realpathSync(node) === node) return node;
}

// Only the verified package entry may receive the private startup channel.
export function nodeClient(
  command: () => string,
  binary: string,
  name: string,
  versions: readonly string[],
  entry: string,
  runtime: 'node' | 'node24' | { wrapper: string; bin: string } = 'node',
) {
  const standalone = typeof runtime === 'object';
  const observer = new URL('../../../data/model-events.mjs', import.meta.url).href;
  function resolve() {
    if (!['linux', 'darwin'].includes(process.platform)) return;
    try {
      const source = installation(command(), binary);
      if (!source) return;
      const { file, modules, root, managed } = source;
      let pkg = join(modules, name);
      // npm may hard-link the selected CLI to its platform package.
      if (standalone && file === join(modules, runtime.wrapper, runtime.bin)) {
        const wrapper = join(modules, runtime.wrapper);
        const metadata = manifest(wrapper);
        if (metadata?.name !== runtime.wrapper || !versions.includes(metadata.version)) return;
        const nested = join(wrapper, 'node_modules', name);
        if (existsSync(nested)) pkg = nested;
      }
      const metadata = manifest(pkg);
      if (metadata?.name !== name || !versions.includes(metadata.version)) return;
      const script = join(pkg, entry);
      if (!trustedFile(script) || realpathSync(script) !== script) return;
      if (file !== script) {
        if (standalone) {
          if (file !== join(modules, runtime.wrapper, runtime.bin)) return;
          const a = statSync(file), b = statSync(script);
          if (a.dev !== b.dev || a.ino !== b.ino) return;
        } else if (runtime !== 'node24' || !managed || file !== join(dirname(modules), binary)) return;
      }
      const node = runtime === 'node24' ? node24(root, modules, managed, metadata.engines?.node) : process.execPath;
      if (node) return { script, node };
    } catch { /* Unrecognized installations keep the scoped proxy. */ }
  }
  return {
    observer,
    directClient: () => !!resolve(),
    launch(gateway: Gateway, args: string[], env: Record<string, string>) {
      if (!gateway.direct) return { command: command(), args, env };
      const client = resolve();
      if (!client) throw Error('模型客户端已变化，请重新启动');
      if (standalone) return { command: client.script, args, env, control: gateway.direct };
      // The SDK requires a non-empty placeholder. Only the preloaded transport
      // receives the actual credential via fd 3 after the process starts.
      return {
        command: client.node,
        args: ['--import', observer, client.script, ...args],
        control: gateway.direct,
        env: { ...env, OCTO_KEY: 'managed' },
      };
    },
  };
}
