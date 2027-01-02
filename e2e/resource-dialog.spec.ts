import {expect,test} from '@playwright/test';

test('CPU process list scrolls without moving pagination',async({page})=>{
  const auth=await (await page.request.get("/api/auth/status")).json();
  expect((await page.request.post(auth.needsSetup?"/api/auth/setup":"/api/auth/login",{data:{username:"e2e-admin",password:"test-password"}})).ok()).toBeTruthy();
  await page.route('**/api/admin/resource-breakdown?kind=cpu',route=>route.fulfill({json:{
    kind:'cpu',sampled_at:'2027-01-02T02:33:26Z',cpu_method:'sampled',
    rows:Array.from({length:100},(_,i)=>({pid:100+i,program:`/Applications/Example/program-${i}`,user:'fixture',cpu_percent:100-i,memory_bytes:12345678}))
  }}));
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/');
  await page.getByRole('button',{name:/^CPU usage /}).first().click();
  const dialog=page.getByRole('dialog',{name:'CPU usage'});
  await expect(dialog.getByRole('heading')).toHaveCount(0);
  const pages=dialog.getByRole('group',{name:'Process usage分页'});
  const list=dialog.getByRole('region',{name:/Process usage/});
  await expect(pages).toContainText('1 / 10');
  await expect(pages).toBeInViewport({ratio:1});
  const box=(await dialog.boundingBox())!;
  expect(box.width).toBeGreaterThan(1050);
  expect(box.height).toBeLessThan(680);
  await pages.getByRole('button',{name:'下一页'}).click();
  await expect(list.getByText('/Applications/Example/program-10',{exact:true})).toBeVisible();
  await pages.getByLabel('每页条数').selectOption('50');
  for(const width of [1440,1004,390]){
    await page.setViewportSize({width,height:760});
    await expect(pages).toBeInViewport({ratio:1});
    const y=(await pages.boundingBox())!.y;
    expect(await list.evaluate(node=>{node.scrollTop=node.scrollHeight;return node.scrollTop;})).toBeGreaterThan(0);
    expect((await pages.boundingBox())!.y).toBe(y);
    await expect(dialog.getByRole('button',{name:'Refresh'})).toBeInViewport({ratio:1});
    await list.evaluate(node=>{node.scrollTop=0;});
  }
  await dialog.getByRole('button',{name:'关闭CPU usage'}).click();
  await page.route('**/api/admin/resource-breakdown?kind=disk*',route=>route.fulfill({json:{
    kind:'disk',sampled_at:'2027-01-02T02:33:26Z',mount:'/',path:'/',
    rows:Array.from({length:48},(_,i)=>({path:`/dir-${i}`,bytes:1000-i}))
  }}));
  await page.setViewportSize({width:1280,height:720});
  await page.getByRole('button',{name:/^Disk usage /}).first().click();
  const disk=page.getByRole('dialog',{name:'Disk usage'});
  await expect(disk.getByRole('heading')).toHaveCount(0);
  const pager=disk.getByRole('group',{name:'Directory usage分页'});
  await expect(pager).toBeInViewport({ratio:1});
  await pager.getByRole('button',{name:'下一页'}).click();
  await expect(disk.getByText('/dir-10',{exact:true})).toBeVisible();
});
