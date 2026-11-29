import {test,expect} from '@playwright/test';
import {mkdirSync} from 'fs';
import {join} from 'path';

test('cancel retains a tab, stopping preserves history and deleting removes the running session permanently',async({page},testInfo)=>{
  const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const path=join(process.cwd(),'.test-data/e2e/close-action-project');mkdirSync(path,{recursive:true});const {project}=await(await page.request.post('/api/projects',{data:{name:'关闭操作验证',path}})).json();
  const create=async()=>{const response=await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:path,mode:'terminal'}});expect(response.ok()).toBe(true);return (await response.json()).session;};
  const stopped=await create(),deleted=await create();
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:stopped.id,label:'保留历史'},{id:deleted.id,label:'删除记录'}],activeTerminalId:stopped.id,explorerInstances:[],hiddenSessionIds:[]}}});
  await page.goto('/');const tabs=page.getByLabel('会话标签',{exact:true});await expect(tabs.getByTitle('Close session')).toHaveCount(2);
  await tabs.getByTitle('Close session').first().click();let dialog=page.getByRole('dialog');await expect(dialog.getByRole('button',{name:'取消',exact:true})).toBeFocused();await expect(dialog).not.toContainText('隐藏');await dialog.getByRole('button',{name:'取消',exact:true}).click();await expect(tabs.getByTitle('Close session')).toHaveCount(2);
  await tabs.getByTitle('Close session').first().click();dialog=page.getByRole('dialog');await page.screenshot({path:testInfo.outputPath('close-options.png')});await dialog.getByRole('button',{name:'停止并关闭',exact:true}).click();await expect(dialog).toHaveCount(0);await expect(tabs.getByTitle('Close session')).toHaveCount(1);
  let record=await page.request.get(`/api/sessions/${stopped.id}`);expect(record.ok()).toBe(true);expect((await record.json()).session.status).toBe('cancelled');
  await tabs.getByTitle('Close session').click();
  const accepted=page.waitForResponse(response=>response.request().method()==='DELETE'&&response.url().includes(`/sessions/${deleted.id}/record`));
  await page.getByRole('dialog').getByRole('button',{name:'删除会话',exact:true}).click();
  expect((await accepted).status()).toBe(202);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(tabs.getByTitle('Close session')).toHaveCount(0);
  await expect.poll(async()=> (await page.request.get(`/api/sessions/${deleted.id}`)).status()).toBe(404);
  await page.reload();await expect(tabs.getByTitle('Close session')).toHaveCount(0);const list=await(await page.request.get(`/api/sessions?project_id=${project.id}`)).json();expect(list.sessions.some((s:{id:string})=>s.id===stopped.id)).toBe(true);expect(list.sessions.some((s:{id:string})=>s.id===deleted.id)).toBe(false);
  await page.request.delete(`/api/sessions/${stopped.id}/record`);
});

test('a tab can be deleted after pausing its enabled scheduled task', async ({ page }) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).ok()).toBeTruthy();
  const path = join(process.cwd(), '.test-data/e2e/guard-scheduled-tab');
  mkdirSync(path, { recursive: true });
  const { project } = await (await page.request.post('/api/projects', {
    data: { name: '定时任务关闭保护', path },
  })).json();
  const { session } = await (await page.request.post('/api/sessions', {
    data: { project_id: project.id, project_path: path, mode: 'terminal' },
  })).json();
  const taskResponse = await page.request.post('/api/scheduled-tasks', { data: {
    project_id: project.id, name: '关闭前暂停', prompt: 'Fixture', target_type: 'existing',
    target_session_id: session.id, schedule_kind: 'interval', schedule_value: '60', timezone: 'UTC',
  } });
  expect(taskResponse.ok()).toBeTruthy();
  const { task } = await taskResponse.json();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: {
    projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}`,
  } } });
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, { data: { value: {
    terminalInstances: [{ id: session.id, label: '关联任务的标签页' }], activeTerminalId: session.id,
    explorerInstances: [], hiddenSessionIds: [],
  } } });

  await page.goto('/');
  const tabClose = page.getByLabel('会话标签', { exact: true }).getByTitle('Close session');
  await tabClose.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toContainText('请先停用所有关联任务');
  await expect(dialog.getByRole('button', { name: '删除会话' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '停止并关闭' })).toBeDisabled();
  await dialog.getByRole('button', { name: '前往定时任务' }).click();

  const row = page.getByRole('row').filter({ hasText: '关闭前暂停' });
  await row.getByRole('button', { name: '关闭前暂停 的更多操作' }).click();
  await page.getByText('暂停', { exact: true }).click();
  await expect(row).toContainText('已暂停');
  await tabClose.click();
  await dialog.getByRole('button', { name: '删除会话' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(tabClose).toHaveCount(0);
  await expect.poll(async () => (await page.request.get(`/api/sessions/${session.id}`)).status()).toBe(404);
  await page.request.delete(`/api/scheduled-tasks/${task.id}`);
});
