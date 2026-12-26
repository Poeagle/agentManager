import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUser, getUserCount, hashPassword, verifyPasswordAsync } from '../src/auth.js';
import { config, resolveListenHost } from '../src/config.js';
import { getDb } from '../src/db/index.js';
import { authRoutes } from '../src/routes/auth.js';
import { createTestDatabase } from './helpers/database.js';
import { registerUserConnection } from '../src/services/user-connections.js';

let app: FastifyInstance;
let cleanup: () => void;
let username: string;
let userId: string;
let addressCounter = 1;
let userCounter = 1;
let originalRateLimit: number;
let originalBlockMs: number;
let originalSecureCookies: boolean;

beforeEach(async () => {
  ({ cleanup } = createTestDatabase());
  username = `security-user-${userCounter++}`;
  userId = createUser({ username, password: 'correct-password', role: 'admin' }).id;
  originalRateLimit = config.loginRateLimitMax;
  originalBlockMs = config.loginBlockMs;
  originalSecureCookies = config.secureCookies;
  app = Fastify({ logger: false });
  await app.register(authRoutes, { prefix: '/api' });
});

afterEach(async () => {
  config.loginRateLimitMax = originalRateLimit;
  config.loginBlockMs = originalBlockMs;
  config.secureCookies = originalSecureCookies;
  await app.close();
  cleanup();
});

describe('authentication security controls', () => {
  it('verifies scrypt passwords asynchronously', async () => {
    const stored = hashPassword('correct horse battery staple');
    let eventLoopTurnRan = false;
    const verification = verifyPasswordAsync('correct horse battery staple', stored);
    await new Promise<void>((resolve) => setImmediate(() => {
      eventLoopTurnRan = true;
      resolve();
    }));

    expect(eventLoopTurnRan).toBe(true);
    expect(await verification).toBe(true);
    expect(await verifyPasswordAsync('wrong', stored)).toBe(false);
  });

  it('rate-limits failures across both account and IP keys', async () => {
    config.loginRateLimitMax = 2;
    config.loginBlockMs = 60_000;
    const firstAddress = `198.51.100.${addressCounter++}`;
    const secondAddress = `198.51.100.${addressCounter++}`;

    const first = await app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: firstAddress,
      payload: { username, password: 'wrong-password' },
    });
    const second = await app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: secondAddress,
      payload: { username, password: 'wrong-password' },
    });
    const blocked = await app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: `198.51.100.${addressCounter++}`,
      payload: { username, password: 'correct-password' },
    });

    expect(first.statusCode).toBe(401);
    expect(second.statusCode).toBe(429);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('rate-limits a concurrent login burst before it can all enter password hashing', async () => {
    config.loginRateLimitMax = 2;
    config.loginBlockMs = 60_000;
    const remoteAddress = `192.0.2.${addressCounter++}`;

    const responses = await Promise.all(Array.from({ length: 12 }, () => app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress,
      payload: { username, password: 'wrong-password' },
    })));

    const statusCounts = responses.reduce<Record<number, number>>((counts, response) => {
      counts[response.statusCode] = (counts[response.statusCode] ?? 0) + 1;
      return counts;
    }, {});
    expect(statusCounts[401]).toBe(1);
    expect(statusCounts[429]).toBe(11);
  });

  it('rejects oversized passwords before hashing and marks HTTPS cookies Secure', async () => {
    const oversized = await app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: `203.0.113.${addressCounter++}`,
      payload: { username, password: 'x'.repeat(257) },
    });
    expect(oversized.statusCode).toBe(400);

    config.secureCookies = true;
    const login = await app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: `203.0.113.${addressCounter++}`,
      payload: { username, password: 'correct-password' },
    });
    expect(login.statusCode).toBe(200);
    expect(login.headers['set-cookie']).toContain('Secure');
  });

  it('closes live sockets authenticated by the token being logged out', async () => {
    const login = await app.inject({
      method: 'POST', url: '/api/auth/login',
      payload: { username, password: 'correct-password' },
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const token = cookie.slice(cookie.indexOf('=') + 1);
    class Socket extends EventEmitter {
      readyState = 1;
      closeCode: number | undefined;
      close(code?: number) { this.closeCode = code; this.readyState = 3; this.emit('close'); }
    }
    const socket = new Socket();
    expect(registerUserConnection(userId, token, socket)).toBeTypeOf('function');

    const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect(logout.statusCode).toBe(200);
    expect(socket.closeCode).toBe(1008);
  });

  it('listens on loopback by default and requires an explicit LAN opt-in', () => {
    expect(resolveListenHost({})).toBe('127.0.0.1');
    expect(resolveListenHost({ AGENTMANAGER_ALLOW_LAN: 'true' })).toBe('::');
    expect(resolveListenHost({ HOST: '0.0.0.0' })).toBe('0.0.0.0');
  });

  async function resetForSetup() {
    await app.close();
    cleanup();
    ({ cleanup } = createTestDatabase());
    app = Fastify({ logger: false });
    await app.register(authRoutes, { prefix: '/api' });
  }

  it('finishes first-run setup when another WAL writer races the admin insert', async () => {
    await resetForSetup();
    const status = await app.inject({ method: 'GET', url: '/api/auth/status' });
    expect(status.statusCode).toBe(200);
    expect(status.json().needsSetup).toBe(true);

    // Interleave a real second connection between the empty check and the write.
    // With a deferred transaction the reader cannot upgrade while this writer holds the lock.
    const db = getDb();
    const writer = new Database(db.name, { timeout: 0 });
    const prepare = db.prepare.bind(db);
    let contended = false;
    const hook = vi.spyOn(db, 'prepare').mockImplementation(sql => {
      const statement = prepare(sql);
      if (db.inTransaction && !statement.readonly && !contended) {
        try {
          writer.exec('BEGIN IMMEDIATE');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'SQLITE_BUSY') throw error;
          contended = true;
        }
      }
      return statement;
    });
    try {
      const setup = await app.inject({
        method: 'POST', url: '/api/auth/setup',
        payload: { username: 'first-admin', password: 'first-password' },
      });
      expect(setup.statusCode, setup.json().code).toBe(200);
      expect(setup.json().user.role).toBe('admin');
      expect(setup.headers['set-cookie']).toBeDefined();
      expect(getUserCount()).toBe(1);
      expect(contended).toBe(true);
    } finally {
      hook.mockRestore();
      writer.close();
    }
  });

  it('atomically allows only one concurrent first-run setup request', async () => {
    await resetForSetup();
    const oversized = await app.inject({
      method: 'POST', url: '/api/auth/setup',
      payload: { username: `oversized-admin-${userCounter++}`, password: 'x'.repeat(257) },
    });
    expect(oversized.statusCode).toBe(400);
    expect(getUserCount()).toBe(0);

    const responses = await Promise.all([
      app.inject({
        method: 'POST', url: '/api/auth/setup',
        payload: { username: `first-admin-${userCounter++}`, password: 'first-password' },
      }),
      app.inject({
        method: 'POST', url: '/api/auth/setup',
        payload: { username: `second-admin-${userCounter++}`, password: 'second-password' },
      }),
    ]);

    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(getUserCount()).toBe(1);
  });
});

it('switches only verified live users from this browser, without exposing other sessions',async()=>{
  const other=createUser({username:'phone-user',password:'second-password'});
  const third=createUser({username:'other-device',password:'third-password'});
  const login=(name:string,password:string,cookie='',keep_user_id?:string)=>app.inject({
    method:'POST',url:'/api/auth/login',headers:{cookie},payload:{username:name,password,keep_user_id},
  });
  const cookies=(response:{headers:Record<string,unknown>})=>
    [response.headers['set-cookie']].flat().map(v=>String(v).split(';')[0]).join('; ');
  const first=cookies(await login(username,'correct-password'));
  const separate=cookies(await login(third.username,'third-password'));
  const accounts=(cookie:string)=>app.inject({url:'/api/auth/accounts',headers:{cookie}});
  const change=(cookie:string,user_id:string,action='switch')=>app.inject({
    method:'POST',url:'/api/auth/accounts/'+action,headers:{cookie},payload:{user_id},
  });
  expect((await accounts(first)).json()).toEqual({accounts:[]});
  expect((await login(other.username,'wrong',first,userId)).statusCode).toBe(401);
  expect((await login(other.username,'second-password',first,third.id)).statusCode).toBe(403);
  const second=await login(other.username,'second-password',first,userId);
  expect(second.statusCode).toBe(200);
  expect([second.headers['set-cookie']].flat().every(raw=>String(raw).includes('HttpOnly'))).toBe(true);
  const both=cookies(second);
  const listed=await accounts(both);
  expect(listed.headers['cache-control']).toContain('no-store');
  expect(listed.json()).toEqual({accounts:[{id:userId,username,display_name:username}]});
  expect((await change(separate,userId)).statusCode).toBe(403);
  expect((await change(both,third.id)).statusCode).toBe(403);
  const back=await change(both,userId);
  expect(back.statusCode).toBe(200);
  expect((await accounts(cookies(back))).json().accounts[0].id).toBe(other.id);
  const quit=await change(cookies(back),other.id,'logout');
  expect(quit.statusCode).toBe(200);
  expect((await change(cookies(back),other.id)).statusCode).toBe(403);
  expect((await accounts(both)).statusCode).toBe(403);
  const again=cookies(await login(other.username,'second-password',cookies(back),userId));
  getDb().prepare("UPDATE auth_sessions SET expires_at=datetime('now','-1 day') WHERE user_id=?").run(userId);
  expect((await accounts(again)).json().accounts).toEqual([]);
  expect((await change(again,userId)).statusCode).toBe(403);
  expect((await accounts(separate)).statusCode).toBe(200);
});

it('ends all linked browser sessions on logout and leaves independent logins intact',async()=>{
  const second=createUser({username:'phone-quits',password:'second-password'});
  const post=(url:string,payload:object,cookie='')=>app.inject({method:'POST',url,headers:{cookie},payload});
  const first=await post('/api/auth/login',{username,password:'correct-password'});
  const cookie=String(first.headers['set-cookie']).split(';')[0];
  const linked=await post('/api/auth/login',{username:second.username,password:'second-password',keep_user_id:userId},cookie);
  const both=[linked.headers['set-cookie']].flat().map(v=>String(v).split(';')[0]).join('; ');
  const read=(cookie:string)=>app.inject({url:'/api/auth/accounts',headers:{cookie}});
  expect((await read(both)).json().accounts[0].id).toBe(userId);
  const separate=await post('/api/auth/login',{username,password:'correct-password'});
  expect((await post('/api/auth/logout',{},both)).statusCode).toBe(200);
  expect((await read(both)).statusCode).toBe(403);
  expect((await read(cookie)).statusCode).toBe(403);
  expect((await read(String(separate.headers['set-cookie']).split(';')[0])).statusCode).toBe(200);
});
