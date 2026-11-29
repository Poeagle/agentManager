import Fastify from 'fastify';
import {once} from 'node:events';
import WebSocket from 'ws';
import {readFile,readdir} from 'fs/promises';
import {expect,it} from 'vitest';
import {authHook,createSession,createUser} from '../src/auth.js';
import {apiRoutePlugins,registerApiRoutes,registerApiWebsocket} from '../src/routes/index.js';
import {installApiFallback} from '../src/http-fallback.js';
import {createTestDatabase} from './helpers/database.js';

it('registers every exported route plugin and keeps hooks/API errors reachable through startup and shutdown',async()=>{
 const dir=new URL('../src/routes/',import.meta.url);
 const exports=(await Promise.all((await readdir(dir)).filter(n=>n.endsWith('.ts')&&n!=='index.ts').map(async n=>[... (await readFile(new URL(n,dir),'utf8')).matchAll(/export const (\w+Routes)\s*:/g)].map(m=>m[1])))).flat();
 expect(Object.keys(apiRoutePlugins).sort()).toEqual(exports.sort());
 const database=createTestDatabase(),app=Fastify();
 try {
  await registerApiWebsocket(app);app.addHook('onRequest',authHook);installApiFallback(app);await registerApiRoutes(app);
  app.get('/*',async(_,reply)=>reply.type('text/html').send('SPA'));
  expect((await app.inject('/api/hooks/events-status')).statusCode).toBe(401);
  const user=createUser({username:'routes-admin',password:'password1',role:'admin'});
  const headers={cookie:`agentmanager_session=${createSession(user.id)}`};
  const status=await app.inject({url:'/api/hooks/events-status',headers});expect(status.statusCode).toBe(400);expect(status.json()).toEqual({error:'path is required'});
  const wrong=await app.inject({method:'POST',url:'/api/files/write',headers,payload:{}});expect(wrong.statusCode).toBe(405);expect(wrong.headers.allow).toContain('PUT');
  const missing=await app.inject({url:'/api/sessions/no-such-session/agent',headers});expect(missing.statusCode).toBe(404);expect(missing.json()).toEqual({error:'Session not found'});
 }finally{
  try{await app.close();}finally{database.cleanup();}
 }
});

it('closes active sockets and removes the API upgrade listener on shutdown',async()=>{
 const app=Fastify();
 await registerApiWebsocket(app);
 app.get('/fixture',{websocket:true},()=>{});
 const address=await app.listen({host:'127.0.0.1',port:0});
 const socket=new WebSocket(address.replace(/^http:/,'ws:')+'/fixture');
 try{
  await once(socket,'open');
  await Promise.all([once(socket,'close'),app.close()]);
  expect(app.websocketServer.clients.size).toBe(0);
  expect(app.server.listenerCount('upgrade')).toBe(0);
 }finally{
  socket.terminate();
  await app.close();
 }
});
