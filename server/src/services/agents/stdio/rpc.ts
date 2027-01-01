import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { AgentSubmissionError } from '../submission.js';

export type Json = Record<string, any>;
// Each process owns its framing state. Drivers normalize other JSONL protocols here.
export interface RpcCodec {
  encode(request: Json): Json;
  decode(record: Json): Json | undefined;
}
export type PrivateChannel = (pipe: import('node:stream').Duplex) => void;
export type Program = { control?: PrivateChannel; command: string; args: string[]; env: Record<string, string>; codec?: RpcCodec; dispose?(): Promise<void> };
export class Rpc {
  private codec?: RpcCodec;
  private child: ChildProcessWithoutNullStreams;
  private exited: Promise<void>;
  private pending = new Map<
    number,
    { resolve: (result: Json) => void; reject: (err: Error) => void; timer: NodeJS.Timeout; accept?: () => void }
  >();
  private seq = 0;
  private closed = false;
  constructor(
    program: Program,
    cwd: string,
    receive: (method: string, params: Json, id?: number | string) => void,
    onClose: () => void,
  ) {
    this.codec = program.codec;
    this.child = spawn(program.command, program.args, {
      env: program.env,
      cwd,
      stdio: program.control ? ['pipe','pipe','pipe','pipe'] : 'pipe',
      detached: process.platform !== 'win32',
    });
    if (program.control) program.control(this.child.stdio[3] as import('node:stream').Duplex);
    this.child.stderr.resume();
    const fail = () => {
      if (this.closed) return;
      this.closed = true;
      for (const call of this.pending.values()) {
        clearTimeout(call.timer);
        call.reject(new AgentSubmissionError('进程断开，提交结果未知', 'unknown'));
      }
      this.pending.clear();
      onClose();
    };
    this.exited = new Promise((resolve) =>
      this.child.once('close', () => {
        fail();
        resolve();
      }),
    );
    this.child.on('error', fail);
    this.child.stdin.on('error', fail);
    this.child.stdout.on('error', fail);
    let input = '';
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.closed) return;
      input += chunk;
      if (input.length > 16 * 1024 * 1024) return fail();
      let end;
      while ((end = input.indexOf('\n')) >= 0) {
        const line = input.slice(0, end);
        input = input.slice(end + 1);
        if (!line.trim()) continue;
        try {
          const raw = JSON.parse(line);
          if (!this.codec && raw.jsonrpc !== '2.0') throw Error();
          const frame = this.codec ? this.codec.decode(raw) : raw;
          if (!frame) continue;
          if (typeof frame.method === 'string') {
            receive(frame.method, frame.params ?? {}, frame.id);
            continue;
          }
          const call = this.pending.get(frame.id);
          if (!call) continue;
          if (this.codec && frame.accepted) {
            call.accept?.();
            // A receipt may complete a short request or leave a long prompt open.
            if (frame.result === undefined) continue;
          }
          this.pending.delete(frame.id);
          clearTimeout(call.timer);
          if (frame.error) call.reject(new Error('Agent RPC 请求失败 (' + Number(frame.error.code) + ')'));
          else call.resolve(frame.result ?? {});
        } catch {
          fail();
          return;
        }
      }
    });
  }
  send(data: Json) {
    if (this.closed || !this.child.stdin.writable || this.child.stdin.writableLength > 4 * 1024 * 1024)
      throw Error('Agent 通道不可写');
    this.child.stdin.write(JSON.stringify(this.codec ? this.codec.encode(data) : { jsonrpc: '2.0', ...data }) + '\n');
  }
  call(method: string, params: Json, timeout = method === 'initialize' ? 120000 : 45000, accept?: () => void) {
    return new Promise<Json>((resolve, reject) => {
      if (this.pending.size >= 16) throw Error('待处理请求过多');
      const id = ++this.seq;
      this.send({ method, params, id });
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AgentSubmissionError('原生请求超时，提交结果未知', 'unknown'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, accept });
    });
  }
  async stop() {
    this.child.stdin.end();
    const signal = (sig: NodeJS.Signals) => {
      const pid = this.child.pid;
      if (!pid) return;
      try {
        if (process.platform === 'win32') this.child.kill(sig);
        else process.kill(-pid, sig);
      } catch {
        /* exited */
      }
    };
    const soft = setTimeout(() => signal('SIGTERM'), 1200);
    const hard = setTimeout(() => signal('SIGKILL'), 4000);
    await this.exited;
    clearTimeout(soft);
    clearTimeout(hard);
    signal('SIGKILL');
  }
}
