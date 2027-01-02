import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {getDb,closeDb,initDb} from '../src/db/index.js';
import {readProviderUsage} from '../src/services/provider-usage.js';

let fixture:ReturnType<typeof createTestDatabase>;
beforeEach(()=>{
  fixture=createTestDatabase();
  getDb().prepare(`INSERT INTO session_statistics_sources VALUES('s','claude','id','native',100,'file',0,0,'','','',0,1,1,'null','{}','{}')`).run();
});
afterEach(()=>{vi.useRealTimers();fixture.cleanup();});
const at=(index:number)=>new Date(Date.UTC(2026,11,1)-(index%365)*3600000).toISOString();
function insert(count:number,time=at){
  const db=getDb();
  const add=db.prepare(`INSERT INTO session_statistics_requests VALUES('s',?,'g',0,NULL,0,?)`);
  db.transaction(()=>{
    for(let i=0;i<count;i++)add.run(String(i),JSON.stringify({at:time(i),dimensions:{model:'M'},
      tokens:{input_tokens:80,cached_input_tokens:30,output_tokens:20,total_tokens:100},
      cost:{basis:'api',unit:'USD',amount:0,complete:true}}));
  })();
}
const read=(query:Parameters<typeof readProviderUsage>[4]={})=>readProviderUsage(getDb(),'claude',['native'],'day',query);
it('counts incomplete sources independently of received and priced requests',()=>{
  getDb().exec(`UPDATE session_statistics_sources SET caught_up=0,length=22,summary='{"reasons":["missing_usage"]}'`);
  expect(read()).toMatchObject({initialized:false,partial:true,sources:{issues:1,total:1,lag_bytes:22}});
  insert(1);
  expect(read()).toMatchObject({initialized:true,partial:true,summary:{unassigned:1,native:1,api_cost:{amount:0,coverage:{covered:1,total:1}}}});
});
it('keeps full summaries, earliest date and stable pages past 20,000 hourly groups',()=>{
  insert(20001,i=>new Date(Date.UTC(2026,11,1)-i*3600000).toISOString());
  const day=read({dimension:'day'});
  const hour=read({dimension:'hour'});
  expect(hour.summary.tokens.total_tokens).toBe(2000100);
  expect(day.summary.tokens).toEqual(hour.summary.tokens);
  expect(hour.groups).toHaveLength(10);
  expect(read({dimension:'hour',page:2000,version:hour.version}).groups).toHaveLength(1);
  expect(read({dimension:'hour',to:day.range.from}).groups.length).toBeGreaterThan(0);
},20000);
it('recomputes both hours on correction, removes inherited and deleted receipts and invalidates on midnight',()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date(at(0)));
  insert(2);
  const original=read();
  expect(original.api_pricing.today.amount).toBe(0);
  vi.setSystemTime(new Date(Date.UTC(2026,11,3)));
  expect(read().api_pricing.today.amount).toBeNull();
  const db=getDb();
  db.prepare(`UPDATE session_statistics_requests SET fact=json_set(fact,'$.at',?,'$.cost',null) WHERE request_id='0'`).run(at(50));
  db.exec(`UPDATE session_statistics_requests SET fact=json_set(fact,'$.inherited',1) WHERE request_id='1'`);
  expect(read({dimension:'day',page:1,version:original.version})).toMatchObject({page:0,summary:{tokens:{total_tokens:100},api_cost:{amount:null}}});
  db.exec('DELETE FROM session_statistics_requests');
  expect(read().rows).toEqual([]);
});
it('retains unique project evidence after closing a tab and deleting the project',()=>{
  insert(1);
  getDb().exec(`INSERT INTO session_tab_usage_sources(tab_id,source,project_id) VALUES('tab','s','old');
    DELETE FROM session_tab_usage_sources`);
  expect(read().rows[0]).toMatchObject({project_id:'old',project_name:'已删除项目',cwd:''});
});
it('only rebuilds selected hours and today, with strict week and month bounds and post-group filters',()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date(at(0)));
  insert(365);
  const week=read({dimension:'week',from:'2026-11-24',to:'2026-11-24',filters:{total:{min:'2000'}}});
  expect(week.range).toEqual({from:'2026-11-24',to:'2026-11-24'});
  expect(week.summary.tokens.total_tokens).toBe(2400);
  expect(read({dimension:'month',from:'2026-11-24',to:'2026-11-24'}).summary.tokens.total_tokens).toBe(2400);
  expect(week.api_pricing.today.amount).toBe(0);
  expect(getDb().prepare('SELECT 1 FROM provider_usage_hours WHERE metrics IS NULL LIMIT 1').get()).toBeTruthy();
  const child=read({dimension:'week',from:'2026-11-24',to:'2026-11-24',parent:JSON.parse(week.groups[0].key),version:week.version});
  expect(child.groups[0].label).toBe('未归属项目');
  expect(read({dimension:'week',page:1,version:'expired'}).page).toBe(0);
});

it('publishes the same hour and model totals after migrating to multiple writers',async()=>{
  const {splitStatistics}=await import('../src/db/statistics-database.js');
  insert(30);
  const before=read({dimension:'hour'});
  getDb().exec("UPDATE provider_usage_hours SET metrics=NULL");
  splitStatistics(getDb(),4);
  closeDb();await initDb();
  const after=read({dimension:'hour'});
  expect(after.summary).toEqual(before.summary);
  expect(after.groups).toEqual(before.groups);
  expect(getDb().prepare('SELECT count(*) FROM provider_usage_hours WHERE metrics IS NOT NULL').pluck().get()).toBe(30);
});
