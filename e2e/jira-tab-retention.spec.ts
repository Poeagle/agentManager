import {seedConversation} from './session-fixture';
import {test,expect} from '@playwright/test';
import {mkdirSync} from 'fs';import {join} from 'path';
test('an old Jira agent survives missing global rows, delayed hydration and reload',async({page},testInfo)=>{
 const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 const path=join(process.cwd(),'.test-data/e2e/jira-retention');mkdirSync(path,{recursive:true});const {project}=await(await page.request.post('/api/projects',{data:{name:'标签保留测试',path}})).json();const {session}=await(await seedConversation(page, project.id)).json();
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'Jira',customLabel:'Jira'}],terminalLabels:{[session.id]:'Jira'},activeTerminalId:session.id,hiddenSessionIds:[],explorerInstances:[]}}});
 const sessions=await (await page.request.get('/api/sessions')).json();
 sessions.sessions=sessions.sessions.filter((item:{id:string})=>item.id!==session.id);
 const saved=await (await page.request.get('/api/user-state')).json();
 await page.route('**/api/sessions',route=>route.fulfill({json:sessions}));
 await page.route('**/api/user-state',async route=>{
   await new Promise(resolve=>setTimeout(resolve,350));
   await route.fulfill({json:saved});
 });
 try{await page.goto('/');const tab=page.getByRole('button',{name:'Jira',exact:true});await expect(tab).toBeVisible();await expect(page.locator('.session-pane').filter({visible:true})).toBeVisible();await page.reload();await expect(tab).toBeVisible();await expect(page.locator('.session-pane').filter({visible:true})).toBeVisible();await expect.poll(async()=>{const {state}=await(await page.request.get('/api/user-state')).json();return state[`project:${project.id}`].terminalInstances.map((item:{id:string})=>item.id);}).toContain(session.id);await page.screenshot({path:testInfo.outputPath('jira-preserved.png')});}finally{await page.request.delete(`/api/sessions/${session.id}`);}
});
