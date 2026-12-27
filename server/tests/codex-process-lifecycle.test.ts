import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mock = vi.hoisted(() => ({spawnSync: vi.fn()}));
vi.mock('child_process', async original => ({
  ...await original<typeof import('child_process')>(),
  spawnSync: mock.spawnSync,
  execFile: (file:string,args:string[],options:object,done:(e:Error|null,out:string)=>void)=>{
    const {status}=mock.spawnSync(file,args,options);
    setImmediate(()=>done(status?Error('unavailable'):null,''));
  },
}));
vi.mock('fs', async original => {
  const fs = await original<typeof import('fs')>();
  return {
    ...fs,
    readFileSync: (path: Parameters<typeof fs.readFileSync>[0], options: Parameters<typeof fs.readFileSync>[1]) =>
      path === '/proc/self/cgroup' ? '0::/system.slice/octoally.service\n' : fs.readFileSync(path, options),
  };
});

describe.skipIf(process.platform !== 'linux')('durable Codex processes under a system service', () => {
  beforeEach(() => {
    vi.resetModules();
    mock.spawnSync.mockReset();
    vi.stubEnv('XDG_RUNTIME_DIR', undefined);
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('finds the Linux user bus when the system service has no login environment', async () => {
    const runtimeDir = `/run/user/${process.getuid!()}`;
    mock.spawnSync.mockImplementation((_command, _args, options) => ({
      status: options.env?.XDG_RUNTIME_DIR === runtimeDir ? 0 : 1,
    }));
    const {durableProcessCommand} = await import('../src/services/agents/codex/process-lifecycle.js');
    const launch = durableProcessCommand('/fixture/codex', ['app-server']);

    expect(launch).toBeInstanceOf(Promise);
    expect(await launch).toMatchObject({
      command: 'systemd-run',
      args: expect.arrayContaining(['--user', '--scope', '/fixture/codex', 'app-server']),
      scoped: true,
      env: {XDG_RUNTIME_DIR: runtimeDir},
    });
    expect(process.env.XDG_RUNTIME_DIR).toBeUndefined();
  });

  it('retains the detached launch when the user manager cannot start a scope', async () => {
    mock.spawnSync.mockReturnValue({status: 1});
    const {durableProcessCommand} = await import('../src/services/agents/codex/process-lifecycle.js');
    expect(await durableProcessCommand('/fixture/codex', ['app-server'])).toEqual({
      command: '/fixture/codex', args: ['app-server'], scoped: false,
    });
  });
});
