import {homedir} from 'node:os';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {vi} from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authHook, createSession, createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { effectiveSettings, getSetting, settingsRoutes } from '../src/routes/settings.js';
import { createTestDatabase } from './helpers/database.js';

describe('settings defaults', () => {
  it('always exposes Claude and Codex commands with all-permissions flags', () => {
    expect(effectiveSettings([])).toMatchObject({
      session_claude_command: 'claude --dangerously-skip-permissions',
      session_codex_command: 'codex --dangerously-bypass-approvals-and-sandbox',
    });

    expect(effectiveSettings([
      { key: 'agent_claude_command', value: 'CLAUDE_CODE_DISABLE_MOUSE=1 claude' },
      { key: 'session_codex_command', value: 'codex --yolo' },
    ])).toMatchObject({
      session_codex_command: 'codex --yolo',
    });
  });

  it('does not publish legacy cleanup settings or private keys',()=>{
    const settings = effectiveSettings([
      { key: 'memory_cleanup_enabled', value: 'true' },
      { key: 'memory_cleanup_threshold_percent', value: '90.5' },
      { key: 'memory_cleanup_idle_minutes', value: '15' },
      { key: 'llm_api_key', value: 'private' },
    ]);
    expect(Object.keys(settings).some(key=>key.startsWith('memory_cleanup_'))).toBe(false);
    expect(settings).not.toHaveProperty('llm_api_key');
  });
});

describe('memory cleanup settings API', () => {
  let fixtureDir:string;
  let cleanup: () => void;
  let app: FastifyInstance;
  let adminHeaders: { cookie: string };

  beforeEach(async () => {
    ({ dir:fixtureDir,cleanup } = createTestDatabase());
    const admin = createUser({ username: 'admin', password: 'password1', role: 'admin' });
    adminHeaders = { cookie: `agentmanager_session=${createSession(admin.id)}` };
    app = Fastify({ logger: false });
    app.addHook('onRequest', authHook);
    await app.register(settingsRoutes, { prefix: '/api' });
  });

  afterEach(async () => { await app.close(); cleanup(); });

  it('manages only the platform status line in a temporary home',async()=>{
    const home=fixtureDir;
    vi.stubEnv('HOME',home);
    try {
      expect(homedir()).toBe(home);
      const put=(installed:unknown)=>app.inject({method:'PUT',url:'/api/settings/statusline',headers:adminHeaders,payload:{installed}});
      expect((await put('true')).statusCode).toBe(400);
      for (const installed of [true,true,false,false]) {
        expect((await put(installed)).json()).toEqual({ok:true,installed});
        expect((await app.inject({url:'/api/settings/statusline',headers:adminHeaders})).json()).toEqual({installed});
      }
      const file=join(home,'.claude','settings.json');
      const settings=JSON.stringify({statusLine:{command:'another-tool'}});
      writeFileSync(file,settings);
      expect((await put(false)).statusCode).toBe(409);
      expect(readFileSync(file,'utf8')).toBe(settings);
    } finally {vi.unstubAllEnvs();}
  });


  it('ignores retired web settings on read and write while allowing current settings', async () => {
    const legacy = { deepseek_harness_url: 'https://old.example/', deepseek_harness_model: 'old' };
    for (const [key, value] of Object.entries(legacy)) {
      getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value);
    }
    const read = await app.inject({ url: '/api/settings', headers: adminHeaders });
    const update = await app.inject({
      method: 'PUT', url: '/api/settings', headers: adminHeaders,
      payload: { settings: { deepseek_harness_url: '', deepseek_harness_model: '', app_font_size: '18' } },
    });
    expect(update.statusCode).toBe(200);
    expect(update.json().settings.app_font_size).toBe('18');
    for (const [key, value] of Object.entries(legacy)) {
      expect(read.json().settings).not.toHaveProperty(key);
      expect(update.json().settings).not.toHaveProperty(key);
      expect(getSetting(key)).toBe(value);
    }
  });

  it('persists custom font names and can restore the default without accepting CSS syntax',async()=>{
    for(const family of ['霞鹜文楷','Microsoft YaHei','']){
      const update=await app.inject({method:'PUT',url:'/api/settings',headers:adminHeaders,payload:{settings:{app_font_family:family}}});expect(update.statusCode).toBe(200);expect((await app.inject({url:'/api/settings',headers:adminHeaders})).json().settings.app_font_family).toBe(family);
    }
    for(const family of ['x; color:red','url(https://example.com/font)','A'.repeat(101),123]){
      const update=await app.inject({method:'PUT',url:'/api/settings',headers:adminHeaders,payload:{settings:{app_font_family:family,app_theme:'light'}}});expect(update.statusCode).toBe(400);expect(getSetting('app_theme')).toBe('midnight');
    }
  });

  it('rejects member settings writes even with retired keys', async () => {
    const member = createUser({ username: 'member', password: 'password2' });
    const headers = { cookie: `agentmanager_session=${createSession(member.id)}` };
    expect((await app.inject({url:'/api/settings',headers})).json().settings).not.toHaveProperty('memory_cleanup_enabled');
    const response = await app.inject({ method: 'PUT', url: '/api/settings', headers, payload: { settings: { memory_cleanup_enabled: 'true' } } });
    expect(response.statusCode).toBe(403);
  });
});
