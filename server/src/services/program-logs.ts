import { StringDecoder } from 'node:string_decoder';
import { constants } from 'node:fs';
import { mkdir, open, opendir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { attachmentStorageRoot } from './attachment-storage.js';
import { broadcastEphemeral } from './event-store.js';
import { getDb } from '../db/index.js';
import type { Execution, StageReceipt } from './program-execution.js';

type Channel = 'stdout' | 'stderr';
type Entry = { seq: number; at: number; stream: Channel; text: string };
type Archive = { entries: Entry[]; stdout: string; stderr: string };
const active = new Map<string, Entry[]>();
const key = (run: string, stage: number) => run + ':' + stage;
const rawLimit = 65536;
const logLimit = 1024 * 1024;

async function directory(run: string, create = false) {
  if (!/^[\w-]{1,128}$/.test(run)) throw Error('无效运行编号');
  let path = attachmentStorageRoot();
  for (const name of ['program-logs', run]) {
    path = join(path, name);
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    if (await realpath(path) !== path) throw Error('日志目录无效');
  }
  return path;
}

async function load(run: string, stage: number): Promise<Archive> {
  const file = await open(join(await directory(run), stage + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 2 * logLimit) throw Error('日志文件无效');
    return JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}

export async function removeProgramLogs(run: string) {
  try {
    const path = await directory(run);
    for await (const file of await opendir(path)) {
      if (file.isFile() && /^\d+\.(json|tmp)$/.test(file.name)) await unlink(join(path, file.name));
    }
    await rmdir(path);
  } catch { /* Absent, unsafe, or deferred to the next sweep. */ }
}

// Foreign-key cascades (project, user, session deletion) bypass the task route.
export async function sweepProgramLogs() {
  try {
    const db = getDb();
    const root = join(attachmentStorageRoot(), 'program-logs');
    if (await realpath(root) !== root) return;
    const exists = db.prepare('SELECT 1 FROM program_results WHERE run_id=?');
    for await (const item of await opendir(root)) {
      if (!db.open) return;
      if (item.isDirectory() && !exists.get(item.name)) await removeProgramLogs(item.name);
    }
  } catch { /* No archive directory yet, or storage unavailable. */ }
}

// Decode independently. Hold a possible credential prefix across pipe reads,
// including when the second half arrives after a notification has been sent.
function pipe(stream: Channel, emit: (channel: Channel, value: string) => void, secret?: string) {
  const decoder = new StringDecoder('utf8');
  const tail = Buffer.allocUnsafe(rawLimit);
  let pending = '', offset = 0, total = 0;
  function append(value: string, final: boolean) {
    let text = pending + value;
    pending = '';
    if (secret && !final) {
      text = text.replaceAll(secret, '[redacted]');
      for (let n = Math.min(secret.length - 1, text.length); n > 0; n--) {
        if (text.endsWith(secret.slice(0, n))) {
          pending = text.slice(-n);
          text = text.slice(0, -n);
          break;
        }
      }
    }
    if (!text) return;
    const bytes = Buffer.from(text);
    // A fixed-size raw preview avoids copying the previous 64 KiB for every line.
    total += bytes.length;
    if (bytes.length >= rawLimit) {
      bytes.copy(tail, 0, bytes.length - rawLimit);
      offset = 0;
    } else {
      const written = bytes.copy(tail, offset);
      if (written < bytes.length) bytes.copy(tail, 0, written);
      offset = (offset + bytes.length) % rawLimit;
    }
    emit(stream, text);
  }
  return {
    write: (chunk: Buffer) => append(decoder.write(chunk), false),
    end() {
      append(decoder.end(), true);
      const overflow = total > rawLimit;
      const preview = overflow ? Buffer.concat([tail.subarray(offset), tail.subarray(0, offset)]) : tail.subarray(0, total);
      let i = 0;
      while ((preview[i] & 0xc0) === 0x80) i++;
      return { text: preview.toString('utf8', i), overflow };
    },
  };
}

export async function priorProgramLog(run: string) {
  try { return (await load(run, 0)).entries; }
  catch { return []; }
}

export function captureProgramLog(run: string, stage: number, user: string, secret?: string, entries: Entry[] = []) {
  // Resume the timeline, but parse only this process's stdout as its final report.
  const sizes = entries.map(entry => Buffer.byteLength(JSON.stringify(entry)) + 1);
  let seq = entries.at(-1)?.seq ?? 0, size = sizes.reduce((a, b) => a + b, 0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    timer = undefined;
    broadcastEphemeral({ type: 'program-log.changed', data: { user_id: user, run_id: run, stage } });
  };
  active.set(key(run, stage), entries);
  function emit(stream: Channel, text: string) {
    const at = Date.now();
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 8192, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      const entry = { seq: ++seq, at, stream, text: text.slice(start, end) };
      const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
      entries.push(entry);
      sizes.push(bytes);
      size += bytes;
      while (size > logLimit || entries.length > 4096) {
        entries.shift();
        size -= sizes.shift()!;
      }
      start = end;
    }
    timer ??= setTimeout(changed, 150);
  }
  const stdout = pipe('stdout', emit, secret), stderr = pipe('stderr', emit, secret);
  return {
    stdout: stdout.write, stderr: stderr.write,
    async finish() {
      const out = stdout.end(), err = stderr.end();
      clearTimeout(timer);
      const raw = { stdout: out.text, stderr: err.text, stdout_truncated: out.overflow, stderr_truncated: err.overflow };
      try {
        const path = await directory(run, true);
        const body = JSON.stringify({ entries, stdout: out.text, stderr: err.text });
        const tmp = join(path, stage + '.tmp');
        // A crash between writing and renaming can leave a partial temporary file.
        await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error; });
        try {
          await writeFile(tmp, body, { mode: 0o600, flag: 'wx' });
          await rename(tmp, join(path, stage + '.json'));
        } catch (error) {
          await unlink(tmp).catch(() => {});
          throw error;
        }
        return { ...raw, log_bytes: Buffer.byteLength(body) };
      } catch {
        return { ...raw, log_error: '日志归档失败，请检查存储空间和目录权限' };
      } finally {
        active.delete(key(run, stage));
        changed();
      }
    },
  };
}

export async function programLogPage(run: string, stage: number, after: number, running: boolean) {
  let rows = active.get(key(run, stage));
  if (!rows) {
    try { rows = (await load(run, stage)).entries; }
    catch { if (!running) return; rows = []; }
  }
  const first = rows[0]?.seq ?? 1;
  const reset = after > (rows.at(-1)?.seq ?? 0) || after < first - 1;
  const start = reset ? 0 : after + 1 - first;
  const entries: Entry[] = [];
  let size = 0;
  for (let i = start; i < rows.length && size < 96 * 1024 && entries.length < 512; i++) {
    entries.push(rows[i]);
    size += Buffer.byteLength(rows[i].text);
  }
  return { entries, first, next: entries.at(-1)?.seq ?? first - 1, more: start + entries.length < rows.length,
    reset, truncated: first > 1 };
}

// Keep the parsed report and workflow inputs in SQLite. Raw pipes belong only
// in the private archive. Old database-backed receipts stay readable as-is.
export function storedSteps(steps: StageReceipt[]) {
  return steps.map(step => step.runtime === 'ai' || !step.output ? step :
    { ...step, output: { ...step.output, stdout: '', stderr: '' } });
}

export async function restoreProgramOutput(run: string, row: { result: Execution; stdout?: string; stderr?: string }) {
  const steps = row.result.steps;
  async function read(output: NonNullable<StageReceipt['output']>, stage: number) {
    if (!output.log_bytes) return;
    try {
      const { stdout, stderr } = await load(run, stage);
      Object.assign(output, { stdout, stderr });
    } catch { output.log_error = '日志文件不可用'; }
  }
  if (steps) {
    for (const [i, step] of steps.entries()) if (step.output) await read(step.output, i + 1);
    const last = [...steps].reverse().find(step => step.output)?.output;
    if (last) Object.assign(row, { stdout: last.stdout, stderr: last.stderr });
  } else if (row.result.log_bytes) {
    const output = { ...row.result };
    await read(output, 0);
    Object.assign(row, { stdout: output.stdout, stderr: output.stderr });
    if (output.log_error) row.result.log_error = output.log_error;
  }
}
