import {spawnSync} from 'node:child_process';
import {CONTEXT_SCAN} from './context-scanner.js';

const [, , path, home = process.env.CODEX_HOME] = process.argv;
if (!path || process.argv.length > 4) {
  console.error('Usage: node first-request-cli.js <rollout.jsonl> [codex-home]');
  process.exit(2);
}
const result = spawnSync('python3', ['-c', CONTEXT_SCAN], {
  input: JSON.stringify({path, home, firstRequest:true, offlineTokenizer:true}),
  encoding: 'utf8',
  timeout: 30_000,
  maxBuffer: 512 * 1024,
});
if (result.status !== 0) {
  const reason = result.stderr?.match(/ValueError: (FIRST_REQUEST_INHERITED|FIRST_REQUEST_UNAVAILABLE|HISTORY_ACCESS)/);
  console.error(reason?.[1] ?? result.error?.message ?? 'First request scan failed');
  process.exit(1);
}
process.stdout.write(result.stdout);
