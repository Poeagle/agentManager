import {test,expect} from '@playwright/test';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';

test('a project reader sees only a shared agent and cannot create or delete it',async({page})=>{
  const status=await(await page.request.get('/api/auth/status')).json();
  const login=await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  });
  expect(login.ok()).toBe(true);
  const path=join(process.cwd(),'.test-data','e2e','permission-hierarchy-project');
  mkdirSync(path,{recursive:true});
  const projectResponse=await page.request.post('/api/projects',{data:{name:'权限层级验收项目',path}});
  expect(projectResponse.ok()).toBe(true);
  const project=(await projectResponse.json()).project;
  const userResponse=await page.request.post('/api/users',{data:{username:'permission-reader',password:'test-password'}});
  expect(userResponse.ok()).toBe(true);
  const member=(await userResponse.json()).user;
  const create=async()=>{
    const response=await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:path,mode:'terminal'}});
    expect(response.ok()).toBe(true);
    return (await response.json()).session.id as string;
  };
  const shared=await create(),privateTab=await create();
  expect((await page.request.put(`/api/projects/${project.id}/access/${member.id}`,{
    data:{access_level:'read',can_session:false,can_terminal:false,session_clients:[]},
  })).ok()).toBe(true);
  expect((await page.request.put(`/api/sessions/${shared}/access/${member.id}`,{data:{level:'read'}})).ok()).toBe(true);

  await page.request.post('/api/auth/logout');
  expect((await page.request.post('/api/auth/login',{data:{username:'permission-reader',password:'test-password'}})).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button',{name:'项目列表',exact:true}).click();
  const directory=page.getByRole('table',{name:'项目列表',exact:true});
  await expect(directory.getByRole('row').filter({hasText:'权限层级验收项目'})).toBeVisible();
  const list=await page.request.get(`/api/sessions?project_id=${project.id}`);
  expect(list.ok()).toBe(true);
  expect((await list.json()).sessions.map((session:{id:string})=>session.id)).toContain(shared);
  expect((await list.json()).sessions.map((session:{id:string})=>session.id)).not.toContain(privateTab);
  const detail=await page.request.get(`/api/sessions/${shared}`);
  expect((await detail.json()).session.my_access_level).toBe('read');
  expect((await page.request.get(`/api/sessions/${privateTab}`)).status()).toBe(404);
  expect((await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:path,mode:'terminal'}})).status()).toBe(403);
  expect((await page.request.delete(`/api/sessions/${shared}/record`)).status()).toBe(403);

  await page.request.post('/api/auth/logout');
  expect((await page.request.post('/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBe(true);
  expect((await page.request.delete(`/api/sessions/${shared}/access/${member.id}`)).ok()).toBe(true);
  await page.request.post('/api/auth/logout');
  expect((await page.request.post('/api/auth/login',{data:{username:'permission-reader',password:'test-password'}})).ok()).toBe(true);
  expect((await page.request.get(`/api/sessions/${shared}`)).status()).toBe(404);
});
