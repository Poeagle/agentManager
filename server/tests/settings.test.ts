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

  it('defaults to disabled cleanup and exposes persisted memory settings without exposing private keys', () => {
    expect(effectiveSettings([])).toMatchObject({
      memory_cleanup_enabled: 'false',
      memory_cleanup_threshold_percent: '85',
      memory_cleanup_idle_minutes: '10',
    });
    const settings = effectiveSettings([
      { key: 'memory_cleanup_enabled', value: 'true' },
      { key: 'memory_cleanup_threshold_percent', value: '90.5' },
      { key: 'memory_cleanup_idle_minutes', value: '15' },
      { key: 'llm_api_key', value: 'private' },
    ]);
    expect(settings).toMatchObject({ memory_cleanup_enabled: 'true', memory_cleanup_threshold_percent: '90.5', memory_cleanup_idle_minutes: '15' });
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

  it('persists valid configuration and immediately exposes it to the server and settings page', async () => {
    const settings = { memory_cleanup_enabled: 'true', memory_cleanup_threshold_percent: '90.5', memory_cleanup_idle_minutes: '15' };
    const update = await app.inject({ method: 'PUT', url: '/api/settings', headers: adminHeaders, payload: { settings } });
    expect(update.statusCode).toBe(200);
    expect(update.json().settings).toMatchObject(settings);
    expect(getSetting('memory_cleanup_threshold_percent')).toBe('90.5');
    const read = await app.inject({ url: '/api/settings', headers: adminHeaders });
    expect(read.json().settings).toMatchObject(settings);
  });

  it('saves, normalizes and clears the Harness root URL without storing credentials', async () => {
    const write = (value: unknown, headers = adminHeaders) => app.inject({
      method: 'PUT', url: '/api/settings', headers, payload: { settings: { deepseek_harness_url: value } },
    });
    expect((await write('https://harness.example.net/app')).json().settings.deepseek_harness_url).toBe('https://harness.example.net/app/');
    for (const value of ['javascript:alert(1)', 'https://test:secret@harness.example.net/',
      'https://harness.example.net/?token=test', 'https://harness.example.net/#token', 12]) {
      expect((await write(value)).statusCode).toBe(400);
      expect(getSetting('deepseek_harness_url')).toBe('https://harness.example.net/app/');
    }
    const member = createUser({ username: 'member', password: 'password2' });
    const cookie = `agentmanager_session=${createSession(member.id)}`;
    expect((await write('http://127.0.0.1:3080/', { cookie })).statusCode).toBe(403);
    expect((await write('')).json().settings.deepseek_harness_url).toBe('');
  });

  it('stores only the Harness model identity for the current instance and clears it when the address changes', async () => {
    const url = 'https://harness.example.net/';
    const model = { url, provider: 'gateway', model: 'deepseek/v4-flash' };
    const write = (settings: Record<string, unknown>, headers = adminHeaders) => app.inject({
      method: 'PUT', url: '/api/settings', headers, payload: { settings },
    });
    expect((await write({ deepseek_harness_url: url })).statusCode).toBe(200);
    const saved = await write({ deepseek_harness_model: JSON.stringify({ ...model, apiKey: 'discard-this' }) });
    expect(saved.statusCode).toBe(200);
    expect(JSON.parse(saved.json().settings.deepseek_harness_model)).toEqual(model);
    const member = createUser({ username: 'member', password: 'password2' });
    expect((await write({ deepseek_harness_model: '' }, { cookie: `agentmanager_session=${createSession(member.id)}` })).statusCode).toBe(403);
    expect((await write({ deepseek_harness_model: JSON.stringify({ ...model, model: 'invalid model' }) })).statusCode).toBe(400);
    const switched = await write({ deepseek_harness_url: 'https://another-harness.example.net/' });
    expect(switched.json().settings.deepseek_harness_model).toBe('');
    expect((await write({ deepseek_harness_model: JSON.stringify(model) })).statusCode).toBe(400);
  });

  it('persists custom font names and can restore the default without accepting CSS syntax',async()=>{
    for(const family of ['霞鹜文楷','Microsoft YaHei','']){
      const update=await app.inject({method:'PUT',url:'/api/settings',headers:adminHeaders,payload:{settings:{app_font_family:family}}});expect(update.statusCode).toBe(200);expect((await app.inject({url:'/api/settings',headers:adminHeaders})).json().settings.app_font_family).toBe(family);
    }
    for(const family of ['x; color:red','url(https://example.com/font)','A'.repeat(101),123]){
      const update=await app.inject({method:'PUT',url:'/api/settings',headers:adminHeaders,payload:{settings:{app_font_family:family,app_theme:'light'}}});expect(update.statusCode).toBe(400);expect(getSetting('app_theme')).toBe('midnight');
    }
  });

  it('rejects invalid values before writing any part of the settings request', async () => {
    const invalid = [
      { memory_cleanup_enabled: 'yes' },
      ...['', '0', '101', 'NaN', 'Infinity'].map((value) => ({ memory_cleanup_threshold_percent: value })),
      ...['', '0', '-1', '1.5', '10081', 'NaN'].map((value) => ({ memory_cleanup_idle_minutes: value })),
    ];
    for (const settings of invalid) {
      const response = await app.inject({ method: 'PUT', url: '/api/settings', headers: adminHeaders,
        payload: { settings: { server_port: '43000', memory_cleanup_enabled: 'true', ...settings } } });
      expect(response.statusCode).toBe(400);
      expect(getDb().prepare('SELECT COUNT(*) AS count FROM settings').get()).toEqual({ count: 0 });
    }
  });

  it('allows members to read cleanup settings but only admins to change them', async () => {
    const member = createUser({ username: 'member', password: 'password2' });
    const headers = { cookie: `agentmanager_session=${createSession(member.id)}` };
    expect((await app.inject({ url: '/api/settings', headers })).json().settings.memory_cleanup_enabled).toBe('false');
    const response = await app.inject({ method: 'PUT', url: '/api/settings', headers, payload: { settings: { memory_cleanup_enabled: 'true' } } });
    expect(response.statusCode).toBe(403);
    expect(getSetting('memory_cleanup_enabled')).toBe('false');
  });
});
