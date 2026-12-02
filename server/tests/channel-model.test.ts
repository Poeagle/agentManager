import { existsSync } from 'node:fs';
import { mkdir,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { createUser } from '../src/auth.js';
import * as accountStatus from '../src/services/agents/codex/account-status.js';
import * as credentials from '../src/services/agents/codex/account-transport.js';
import * as environment from '../src/services/agents/codex/environments.js';
import * as ai from '../src/services/ai-source.js';
import { runChannelModel } from '../src/services/agents/codex/channel-model.js';
import { getDb } from '../src/db/index.js';
import { createTestDatabase } from './helpers/database.js';

let userId: string;
let cleanup: () => void;
let fixtureDir: string;
beforeEach(() => {
  ({cleanup,dir:fixtureDir} = createTestDatabase());
  userId = createUser({username:'channel-coordinator',password:'password'}).id;
  accountStatus.initAccountStatus();
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});
function account(id: string, used: number, authorized = true) {
  const username = 'fixture-' + id;
  const codexHome = '/fixture/' + id;
  const connection = {username,codexHome,port:22,identityFile:'',codexCommand:'codex'};
  getDb().prepare(`INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids)
    VALUES(?,'codex',?,'account',1,?,?)`).run(id,id,JSON.stringify(connection),JSON.stringify(authorized ? [userId] : []));
  getDb().prepare('INSERT INTO codex_account_status VALUES(?,?,?,?,NULL)')
    .run(id,JSON.stringify([username,codexHome]),JSON.stringify({
      account:{email:id+'@invalid.test'},official_subscription:true,windows:[{usedPercent:used,resetsAt:Date.now()/1000+3600}],
    }),new Date().toISOString());
}

it('ranks only usable subscription accounts and retries Luna Max Fast after definite quota rejection', async () => {
  account('less',75);
  account('enough',20);
  account('forbidden',2,false);
  expect(accountStatus.rankedChannelCodexAccounts(userId).map(item=>item.id)).toEqual(['enough','less']);
  vi.spyOn(environment,'environmentConnection').mockImplementation(item=>item.connection!);
  const auth = vi.spyOn(credentials,'accountCommand').mockResolvedValue(JSON.stringify({
    auth_mode:'chatgpt',tokens:{access_token:'test-token',refresh_token:'skip',account_id:'test-id'},
  }));
  const model = vi.spyOn(ai,'runAiClient')
    .mockRejectedValueOnce(new ai.AiClientQuotaError())
    .mockResolvedValueOnce({role:'assistant',content:'已汇总'});
  const result = await runChannelModel(userId,{messages:[{role:'user',content:'汇总'}]},1000);
  expect(result).toMatchObject({account:'less',reply:{content:'已汇总'}});
  expect(accountStatus.rankedChannelCodexAccounts(userId).map(item=>item.id)).toEqual(['less']);
  expect(auth.mock.calls.map(call=>call[0].username)).toEqual(['fixture-enough','fixture-less']);
  for (const [,input,,,options] of model.mock.calls) {
    expect(input.model).toBe('gpt-6-luna');
    expect(options).toMatchObject({effort:'max',tier:'priority',credentials:{tokens:{refresh_token:''}}});
  }
});

const sandboxTest = process.platform === 'linux' && existsSync('/usr/bin/bwrap') ? it : it.skip;
sandboxTest('runs a packaged Codex executable in isolation with the selected effort and tier', async () => {
  const root = join(fixtureDir,'npm-codex');
  const wrapper = join(root,'bin','codex.js');
  const architecture = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const binaryDir = join(root,'vendor',architecture+'-unknown-linux-musl','bin');
  await mkdir(join(root,'bin'), {recursive:true});
  await mkdir(binaryDir, {recursive:true});
  await writeFile(wrapper, `#!${process.execPath}\nprocess.exit(1);\n`, {mode:0o700});
  await writeFile(join(binaryDir,'codex'), `#!${process.execPath}
const fs = require('node:fs');
const value = JSON.parse(fs.readFileSync(process.env.CODEX_HOME + '/auth.json', 'utf8'));
const args = process.argv.slice(2);
if (value.tokens.access_token !== 'synthetic' || value.tokens.refresh_token ||
  process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY ||
  !args.includes('gpt-6-luna') || !args.includes('model_reasoning_effort="max"') ||
  !args.includes('service_tier="priority"')) process.exit(1);
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({type:'item.completed',item:{
  type:'agent_message',text:JSON.stringify({content:'ok',tool_calls:[]}),
}})));
`, {mode:0o700});
  const run = (background = false) => ai.runAiClient({kind:'codex',executable:wrapper}, {
    messages:[{role:'user',content:'fixture'}],model:'gpt-6-luna',
  },6000,undefined,{credentials:{tokens:{access_token:'synthetic',refresh_token:''}},effort:'max',tier:'priority',background});
  const [firstReport, secondReport, foreground] = await Promise.allSettled([run(true),run(true),run()]);
  const reply = {status:'fulfilled',value:{role:'assistant',content:'ok'}};
  expect(firstReport).toEqual(reply);
  expect(secondReport).toMatchObject({status:'rejected',reason:expect.any(ai.AiClientBusyError)});
  expect(foreground).toEqual(reply);
});
