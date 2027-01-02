import { describe, expect, it } from 'vitest';
import { getAgentApiContract } from '../src/routes/agent.js';

describe('Agent API contract', () => {
  it('documents the current supported automation surface without duplicate endpoints', () => {
    const contract = getAgentApiContract();
    expect(contract.description).toContain('Agents');
    expect(contract.description).not.toContain('AgentManager');
    const keys = contract.endpoints.map((endpoint) => `${endpoint.method} ${endpoint.path}`);

    for(const retired of ['display','output','rendered-output','execute','cancel','agent']){
      expect(contract.endpoints.some(e=>e.path==='/api/sessions/:id/'+retired)).toBe(false);
    }
    expect(contract.endpoints.find(e=>e.path==='/api/sessions'&&e.method==='POST')?.request?.mode?.type).toBe('session');
    expect(new Set(keys).size).toBe(keys.length);
    expect(contract.version).toBe('7.117.0');
    expect(JSON.stringify(contract)).toContain('Duplicate credentials across DeepSeek');
    expect(JSON.stringify(contract)).toContain('accounts[].sdk.agent_id and environment_id');
    for (const path of ['/api/scheduled-tasks','/api/scheduled-tasks/:id/run','/api/agent-docs/scheduled-tasks','/api/agent-docs/messages','/api/agent-docs/tabs']) {
      expect(contract.endpoints.find(e=>e.method==='POST'&&e.path===path)?.description).toMatch(/Scheduled prompts.*current permissions.*Result notifications grant no delegation/);
    }
    const compact=contract.endpoints.find(e=>e.path==='/api/sessions/:id/compact');
    expect(compact?.keywords).toContain('压缩后清理旧会话');
    expect(compact?.description).toContain('new native ID');
    expect(compact?.request?.before_send?.type).toBe('boolean');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/record')?.request).toHaveProperty('platform_only');
    for(const path of ['/api/sessions/:id/environment','/api/sessions/:id/engine'])
      expect(contract.endpoints.find(e=>e.path===path)?.response).toHaveProperty('previous_conversation_deletion');
    expect(keys.some(key=>key.includes('/api/platform-ai/config'))).toBe(false);
    const dream=contract.endpoints.find(e=>e.path==='/api/agent-docs/knowledge/dreams' && e.method==='POST');
    expect(dream?.request?.command?.description).toContain('authorized default account model');
    const revisions = contract.endpoints.find(e => e.path === '/api/agent-docs/knowledge/:scope/revisions');
    expect(revisions?.description).toContain('reusable decisions');
    expect(JSON.stringify(contract)).toContain('session_<agent.id>_command');
    expect(contract.tips.join(' ')).toContain('registered grant targets');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/environment')?.request?.provider?.description).toContain('catalog model provider');
    const guard = contract.endpoints.find(endpoint => endpoint.path === '/api/sessions/:id/input-check');
    expect(guard?.keywords).toContain('原生上下文管理');
    expect(guard?.description).toContain('off by default');
    expect(guard?.response?.enabled).toContain('switch');
    const mcp = contract.endpoints.find(endpoint => endpoint.path === '/api/agent-docs/mcp');
    expect(mcp?.description).toContain('describe_tool without tool_action');
    expect(mcp?.response?.result).toContain('typed fields');
    expect(contract.tips.join(' ')).toContain('"tool_action":"add"');
    const history=contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation');
    expect(history?.keywords).toContain('回答分项模型单价和倍率');
    expect(history?.response?.messages).toContain('cost.tariffs');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/environment')?.description).toContain('session.preflight');
    const breakdown=contract.endpoints.find(e=>e.path==='/api/sessions/:id/context-breakdown');
    expect(breakdown?.operations).toContain('context');
    expect(breakdown?.response?.context).toContain('model_request');
    expect(breakdown?.response?.context).toContain('journal');
    expect(contract.endpoints.find(e=>e.path==='/api/codex/environments/:id/insights')?.keywords)
      .toEqual(expect.arrayContaining(['共享 API Key 全引擎项目用量','Grok 订阅今日项目用量','Grok 每日额度和每点美元估值','Gemini 订阅每小时项目用量']));
    expect(contract.endpoints.find(e=>e.path==='/api/codex/environments'&&e.method==='GET')?.description).toContain('wallet_key_id');
    for (const agent of ['codex','claude']) {
      const balance=contract.endpoints.find(e=>e.path===`/api/${agent}/environments/:id/balance`);
      expect(balance?.request?.refresh?.type).toBe('1');
      expect(balance?.response?.rateLimits).toContain('resetAt');
      expect(balance?.response?.upstreamStatus).toContain('model access');
      expect(JSON.stringify(balance?.response)).toContain('dailyUsage');
      expect(JSON.stringify(balance?.response)).toContain('modelStats');
    }
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/brief')?.response?.prefix).toContain('history_hint');
    const wallet = contract.endpoints.find(e=>e.path==='/api/codex/balance-groups/:group/insights');
    expect(wallet?.description).toContain('Unlabeled keys');
    expect(wallet?.request?.group?.description).toContain('balance_group');
    expect(wallet?.keywords).toContain('按上游账号查询用量');
    expect(contract.tips.join(' ')).toContain('key_group_id');
    expect(contract.tips.join(' ')).toContain('excludes notices from explicitly closed agents');
    expect(contract.authentication.customerModels).toContain('/chat/completions');
    expect(contract.authentication.customerModels).toContain('max_tokens=16');
    expect(contract.authentication.customerModels).toContain('x-codex-beta-features');
    expect(contract.authentication.customerModels).toContain('x-codex-turn-metadata');
    expect(contract.authentication.customerModels).toContain('service_tier (fast maps to priority');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation')?.description).toContain('first_input_tokens');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/stream')?.description).toContain('freshInterestIntervalMs');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions'&&e.method==='POST')?.keywords).toContain('dsh');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/controls'&&e.method==='GET')?.response?.effort)
      .toContain('default preserves native reasoning');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions'&&e.method==='GET')?.description)
      .toContain('without the source prefix');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/controls'&&e.method==='GET')?.description)
      .toContain('fields.providerRateMultiplier');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation')?.response?.startup_context)
      .toContain('openCode, dsh, Pi and Freehand');
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/tabs/:id/controls'&&e.method==='POST')?.description)
      .toContain('openCode, dsh, Pi and Freehand send model_id or an advertised reasoning_effort');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/stream')?.description)
      .toContain('progress_label');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation')?.response?.messages).toContain('client_id');
    const create = contract.endpoints.find(e=>e.path==='/api/sessions'&&e.method==='POST');
    expect(create?.request?.environment_id?.description).toContain('launch_providers');
    expect(create?.keywords).toEqual(expect.arrayContaining(['Pi Coding Agent', 'Freehand ACP', 'Freehand 宿主机', 'Freehand 沙箱']));
    expect(create?.request?.cli_type?.description).toContain('submitting administrator owns both the project and the agent');
    expect(create?.request?.cli_type?.description).toContain('direct browser input');
    expect(create?.request?.cli_type?.description).toContain('sandbox without direct network access');
    expect(create?.request?.environment_id?.description).toContain('opencode, deepseek, pi, freehand');
    expect(contract.endpoints.find(e=>e.path==='/api/projects'&&e.method==='GET')?.response?.agents).toContain('launch_providers');
    for (const method of ['POST','PATCH','DELETE']) {
      const endpoint = contract.endpoints.find(e => e.method === method && e.path === (method === 'POST' ? '/api/projects' : '/api/projects/:id'));
      expect(endpoint?.response?.snapshot_warning).toContain('Do not resubmit');
    }
    expect(contract.endpoints.find(e=>e.path==='/api/scheduled-tasks/:id/logs/:runId'))
      .toMatchObject({resource:'scheduled_task',operations:['logs'],request:{after:{type:'integer'},stage:{type:'integer'}}});
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/invoke')?.request?.select?.description)
      .toContain('Unselected runtime probes');
    expect(contract.authentication.login).toContain('Omit keep_user_id');
    expect(contract.endpoints.find(e=>e.path==='/api/auth/login')?.request)
      .toMatchObject({keep_user_id:{required:false}});
    expect(keys).not.toContain('POST /api/auth/accounts/switch');
    for (const path of ['messages','tabs','batches','batches/:id/seal'])
      expect(contract.endpoints.find(e=>e.method==='POST' && e.path==='/api/agent-docs/'+path)?.description).toMatch(/notification-only/i);
    const quota=contract.endpoints.find(e=>e.path==='/api/codex/environments/:id/insights')?.response?.usage;
    expect(contract.endpoints.find(e=>e.path==='/api/codex/environments/:id/insights')?.request?.dimension?.type).toBe('project | user');
    expect(quota).toContain('start_ms and end_ms echo the selected hour starts');
    expect(quota).toContain('quota_segments[].rows');
    expect(quota).toContain('unattributed');
    expect(quota).toContain('directory_requests');
    expect(quota).toContain('/home/xlli/<project> belongs to xlli');
    expect(quota).toContain('directory_count');
    expect(quota).toContain('view=rankings or usage.rankings');
    expect(quota).toContain('last_active_ms');
    expect(quota).toContain('accelerated_requests');
    expect(quota).toContain('view=cycle');
    expect(quota).toContain('7 or 30 days');
    expect(quota).toContain('quota_basis=period');
    expect(quota).toContain('per request');
    expect(quota).toContain('unallocated_reasons');
    expect(quota).toContain('gap_reasons');
    for(const path of ['/api/codex/environments/:id/insights','/api/codex/balance-groups/:group/insights']){
      expect(contract.endpoints.find(e=>e.path===path)?.response?.usage).toContain('super_agent');
      expect(contract.endpoints.find(e=>e.path===path)?.response?.usage).toContain('recovered_requests');
    }
    expect(contract.authorization.conversationArchive).toContain('statistics.conclusion');
    expect(contract.authorization.conversationArchive).toContain('before_window and after_window');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation'&&e.method==='GET')?.description)
      .toContain('before_window and after_window');
    for (const operation of ['dream_settings','dream','revise']) {
      const endpoint = contract.endpoints.find(e=>e.resource==='knowledge' && e.operations?.includes(operation));
      expect(endpoint?.request?.project_id).toMatchObject({type:'string',required:false});
    }
    for (const prefix of ['','/agent-docs']) for (const method of ['GET','POST'])
      expect(keys).toContain(method+' /api'+prefix+'/knowledge/dreams');
    for (const path of ['/api/scheduled-tasks/:id/runs','/api/agent-docs/scheduled-tasks/:id/runs']) {
      expect(contract.endpoints.find(e=>e.path===path)?.response?.runs).toContain('result.interrupted=true');
      expect(contract.endpoints.find(e=>e.path===path)?.response?.runs).toContain('account handoff');
    }
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation'&&e.method==='GET')?.response)
      .toMatchObject({artifact_directory:expect.stringContaining('absolute file links')});
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/messages')?.description).toContain('original task remains open');
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/batches/:id')?.description).toContain('wake_error');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation'&&e.method==='GET')?.description)
      .toContain('tokens, requests, tool_calls, costs[].breakdown');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/new-conversation')?.request)
      .toMatchObject({brief:{type:'boolean', required:false},brief_check_input:{type:'string',required:false},preparation_ms:{type:'integer',required:false}});
    for (const path of ['/api/scheduled-tasks/:id/run','/api/agent-docs/messages']) {
      expect(contract.endpoints.find(e=>e.method==='POST' && e.path===path)?.description)
        .toContain('archives and deletes the previous conversation');
    }
    for (const path of ['/api/sessions/:id/controls','/api/sessions/:id/conversation/stream']) {
      expect(contract.endpoints.find(e=>e.path===path && e.method!=='PUT')?.response?.usage).toContain('usage.costs');
      expect(contract.endpoints.find(e=>e.path===path && e.method!=='PUT')?.response?.usage).toContain('last.total_tokens');
      expect(contract.endpoints.find(e=>e.path===path && e.method!=='PUT')?.response?.usage).toContain('openCode, dsh, Pi and Freehand');
    }
    expect(contract.endpoints.find(e=>e.method==='PUT'&&e.path==='/api/sessions/:id/access/:userId')?.request).toHaveProperty('shared_history');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/resume')?.request).toHaveProperty('initial_input');
    expect(keys).toContain('GET /api/claude/environments/:id/insights');
    expect(keys).toContain('GET /api/claude/environments/:id/balance');
    expect(contract.endpoints.find(e => e.method==='GET' && e.path==='/api/sessions/:id/conversation')?.request)
      .toMatchObject({include_runtime:{default:true}});
    expect(contract.endpoints.find(e => e.method==='POST' && e.path==='/api/sessions')?.request)
      .toMatchObject({background_start:{default:false}});
    expect(contract.endpoints.find(e => e.method==='POST' && e.path==='/api/scheduled-tasks/:id/run')?.response?.run)
      .toContain('HTTP 202');
    expect(contract.endpoints.find(endpoint=>endpoint.path==='/api/sessions/:id/reload')).toMatchObject({
      method:'POST',keywords:expect.arrayContaining(['旧终端切换为对话']),
      request:{when_idle:{required:false}},response:{scheduled:expect.any(String)},
    });
    expect(contract.endpoints.find(endpoint=>endpoint.path==='/api/sessions/:id/resume')).toMatchObject({
      method:'POST',keywords:expect.arrayContaining(['重连原生线程']),
      request:{automatic:{required:false}},errors:{404:expect.any(String),503:expect.any(String)},
    });
    expect(contract.endpoints.find(endpoint => endpoint.method === 'POST' && endpoint.path === '/api/scheduled-tasks'))
      .toMatchObject({request:{start_conditions:{description:expect.stringContaining('Managed targets use Agent runtime state')}}});
    expect(contract.endpoints.find(endpoint=>endpoint.method==='POST'&&endpoint.path==='/api/agent-docs/tabs/:id/environments'))
      .toMatchObject({request:{expected_native_id:{required:true},model:{required:false},effort:{required:false}}});
    expect(contract.endpoints.find(endpoint=>endpoint.method==='GET'&&endpoint.path==='/api/agent-docs/tabs/:id/environments')?.response?.environments)
      .toContain('system_username');
    expect(contract.endpoints.find(endpoint => endpoint.method === 'POST' && endpoint.path === '/api/agent-docs/scheduled-tasks'))
      .toMatchObject({ request: { request_id: { required: true }, task: { type: 'object', description: expect.stringContaining('program.execution_project_id') } } });
    expect(contract.endpoints.find(endpoint => endpoint.path === '/api/agent-docs/knowledge')?.request)
      .toMatchObject({project_id:expect.any(Object),read_match:{type:'1',required:false}});
    expect(contract.endpoints.find(endpoint => endpoint.path === '/api/agent-docs/knowledge')).toMatchObject({
      request: { offset: { default: 0 } }, response: { next_offset: expect.any(String) },
    });
    expect(contract.endpoints.find(endpoint => endpoint.method === 'GET' && endpoint.path === '/api/agent-docs/feedback'))
      .toMatchObject({ request: { time_field: { default: 'created_at', type: expect.stringContaining('updated_at') } } });
    expect(contract.endpoints.find(e => e.path === '/api/agent-docs/knowledge/:scope/revisions')).toMatchObject({
      keywords: expect.arrayContaining(['纠正长期偏好']), request: {
        preference_signal: { required:false },
        keywords: { required:false, description: expect.stringMatching(/12.*80.*Omit.*keep.*\[\].*clear/) },
      },
    });
    expect(contract.endpoints.find(endpoint => endpoint.path === '/api/agent-docs/knowledge/:scope/revisions')?.request?.revision.description)
      .toContain('pre-merge');
    expect(contract.endpoints.find(endpoint => endpoint.path === '/api/agent-docs/messages')?.description).toContain('result_already_reported');
    expect(contract.endpoints.find(endpoint => endpoint.path === '/api/agent-docs/knowledge')?.response)
      .toHaveProperty('items', expect.stringContaining('agent_read_count'));
    expect(contract.endpoints.find(e => e.path === '/api/sessions/:id/native-children')).toMatchObject({
      method: 'GET', request: {child_id: {required: false}}, response: {children: expect.any(String), replies: expect.any(String)},
    });
    const readTab = contract.endpoints.find(endpoint => endpoint.method === 'GET' && endpoint.path === '/api/agent-docs/tabs/:id');
    expect(readTab).toMatchObject({ description: expect.stringContaining('owned or directly shared agent in an accessible project'),
      errors: { 404: expect.stringContaining('outside the current user’s access') } });
    const skillFiles = contract.endpoints.find(e => e.path === '/api/knowledge/items/skill/:id/files');
    expect(skillFiles).toMatchObject({ method: 'GET', request: { project_id: expect.any(Object), revision: expect.any(Object), file: expect.any(Object) } });
    expect(skillFiles?.description).toContain('Browser-session API');
    const closeChild = contract.endpoints.find(e=>e.path==='/api/agent-docs/tabs/:id/delete')?.description;
    expect(closeChild).toContain('reviewed_result_id');
    expect(closeChild).toContain('child_close_not_ready');
    expect(closeChild).toContain('/回收批次');
    expect(closeChild).toContain('cleanup_completed');
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/messages')?.description).toContain('cleanup_completed=true');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/tab-usage')?.description).toContain('verified native children');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/tab-usage'&&e.method==='GET')?.description).toContain('descendant agents');
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/tabs'&&e.method==='POST')?.description).toMatch(/project_id.*cross-project.*execution.agent_id.*environment_id/);
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/channel-send')?.operations).toEqual(['send']);
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/channel-targets')?.operations).toEqual(['list']);
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/execution-options')?.description).toMatch(/source_execution.*default_model_id.*reasoning_efforts/);
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/tabs'&&e.method==='POST')?.description)
      .toMatch(/reasoning_effort alone.*Codex requires model_id.*initial_message_status/);
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/tabs'&&e.method==='GET')?.description).toContain('cleanup_review');
    for (const path of ['/api/agent-docs/tabs','/api/agent-docs/messages']) {
      expect(contract.endpoints.find(endpoint=>endpoint.method==='POST'&&endpoint.path===path)?.description).toContain('No prior child cleanup is required');
    }
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/messages')?.description).toContain('stored immediately');
    const handoff = contract.endpoints.find(e=>e.path==='/api/agent-docs/messages');
    expect(handoff?.keywords).toContain('向运行中的 agent 即时发送消息');
    expect(handoff?.description).not.toContain('after_current_turn');
    expect(handoff?.description).toContain('guard_action=brief');
    expect(handoff?.description).toContain('wake_status=not_attempted');
    expect(handoff?.description).toContain('an advisory send reminder allows immediate delivery');
    expect(handoff?.description).toContain('An explicit automatic rule still applies before submission');
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/inbox')?.description).toContain('internal blockers for the parent agent');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/input')?.description).toContain('child agents is rejected with 403');
    expect(contract.endpoints.find(e=>e.keywords?.includes('Codex 共享引擎重连'))).toMatchObject({
      resource:'session', operations:['input'], errors:{409:expect.stringContaining('submission=rejected before dispatch'),503:expect.stringContaining('submission=unknown')},
    });
    expect(contract.endpoints.find(e=>e.keywords?.includes('Freehand 子 agent 回报'))?.description)
      .toContain('paired deliveries and project schedules');
    expect(contract.endpoints.find(e=>e.keywords?.includes('Freehand QQ 私聊读取桌面')))
      .toMatchObject({path:'/api/sessions/:id/input',method:'POST',description:expect.stringContaining('inbound channel messages cannot grant desktop access')});
    for (const keyword of ['Pi 运行中插话', 'Freehand 运行中插话']) expect(contract.endpoints.find(e=>e.keywords?.includes(keyword)))
      .toMatchObject({path:'/api/sessions/:id/input',method:'POST',description:expect.stringContaining('same-writer steering')});
    for (const keyword of ['dsh 粘贴截图', 'Pi 图片附件', 'OpenCode 图片附件', 'Freehand 图片附件', 'Freehand 粘贴截图']) {
      const input = contract.endpoints.find(e => e.keywords?.includes(keyword));
      expect(input).toMatchObject({resource:'session', operations:['input'], method:'POST'});
      expect(input?.request?.attachments?.description).toContain('native images and file references');
      expect(input?.request?.attachments?.description).toContain('Freehand');
    }
    const inputModes = contract.endpoints.find(e=>e.keywords?.includes('运行中能否插话'));
    expect(inputModes).toMatchObject({path:'/api/sessions/:id/controls',method:'GET'});
    for (const key of ['immediateInput','followUpInput','cancelQueuedInput']) expect(inputModes?.response?.agent).toContain(key);
    const sendDescription=contract.endpoints.find(e=>e.path==='/api/sessions/:id/input')?.description;
    expect(sendDescription).toContain('Immediate browser input');
    expect(sendDescription).toContain('Advisory context reminders are skipped while the Agent is running');
    expect(sendDescription).toContain('including at zero displayed quota');
    expect(sendDescription).toContain('Codex explicitly rejects submission because its subscription quota is exhausted or its ChatGPT account does not support the selected model');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/input-check')?.description).toContain('expected_native_id');
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/batches/:id/seal')?.description).toContain('one consolidated report');
    expect(contract.endpoints.find(e=>e.path==='/api/agent-docs/mcp')?.description).toContain('describe_tool');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation')?.description).toContain('include_context=true adds startup_context with launch prompts only');
    for (const path of ['/api/sessions','/api/sessions/:id']) {
      const description = contract.endpoints.find(endpoint=>endpoint.method==='GET'&&endpoint.path===path)?.description;
      expect(description).toContain('record_deletion');
      expect(description).toContain('agent_account_label');
      expect(description).toContain('stop_reason');
    }
    expect(contract.endpoints.find(e=>e.method==='POST'&&e.path==='/api/sessions')?.response?.session).toContain('agent_account_label');
    expect(contract.endpoints.find(e=>e.path==='/api/files/upload')?.description).toContain('maximum 500 MiB');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/input')?.request?.attachments?.description).toContain('500 MiB');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/controls')?.response).toMatchObject({models:expect.stringContaining('reference_only')});
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/controls')?.response?.models).toContain('provider_multiplier');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation')?.description).toContain('verified project attachment references');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation')?.description).toContain('visible thinking fragments');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/stream')?.description).toContain('error.code=rate_limit');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/new-conversation')?.description).toContain('environment_id');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/new-conversation')?.request).toHaveProperty('environment_id');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/new-conversation')?.response).toHaveProperty('previous_conversation_deletion');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/new-conversation')?.response).toHaveProperty('account_handoff');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/controls')?.response).toMatchObject({
      engine_targets:expect.any(String),provider:expect.stringContaining('_codex_'),model:expect.any(String),
    });
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/engine-models')?.request).toHaveProperty('environment_id');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/engine')?.request).toMatchObject({
      expected_native_id:{required:true},mode:{type:'full | brief | empty',required:true},
    });
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/metadata')?.description).toContain('decreases in recorded cached input tokens');
    const intervals=contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/usage-intervals');
    expect(intervals?.description).toContain('kind=item with phase=final');
    expect(intervals).toMatchObject({
      keywords:expect.arrayContaining(['agent 完整生命周期']),
      request:{scope:{description:expect.stringContaining('previous native bindings')},parent:expect.any(Object),before:expect.any(Object)},
    });
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/usage-report')).toMatchObject({
      request:{query:{description:expect.stringContaining('next_offset')}},
      keywords:expect.arrayContaining(['agent 累计按模型用量']),
      errors:{503:expect.stringContaining('temporarily unavailable')},
    });
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/stream')?.description).toContain('last_request_at');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/stream')?.description).toContain('quota_handoff');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/stream')?.description).toContain('progress_statistics.step');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/stream')?.description).toContain('cost estimate');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/stream')?.description).toContain('cost.breakdown');
    const stream=contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation/stream');
    expect(stream?.description).toContain('Browser-only optional fresh_interest');
    expect(stream?.description).toContain('currently bound idle Claude SDK');
    expect(stream?.description).toContain('before the first validated tool call');
    expect(stream?.description).toContain('tool_command_result');
    expect(stream?.description).toContain('write_preview');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/conversation' && e.method==='GET')).toMatchObject({
      keywords: expect.arrayContaining(['实时额度耗用']),
      response: {messages: expect.stringMatching(/statistics.interval.*statistics.segment.*statistics.conclusion/)},
    });
    expect(stream?.keywords).toContain('新开预热');
    expect(stream?.description).toContain('after_message_id');
    expect(stream?.description).toContain('tool_name, input_preview, arguments_preview and result_preview');
    expect(stream?.description).toContain('original tool name');
    expect(stream?.keywords).toContain('查看工具调用详情');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/input')?.request?.batch?.description).toContain('client_id');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/input')?.request?.attachments?.description).toContain('outside project/Git');
    const prepare=contract.endpoints.find(e=>e.path==='/api/sessions/prepare');
    expect(prepare?.description).toContain('Browser only');
    expect(prepare?.keywords).toContain('批量准备备用线程');
    expect(prepare?.description).toContain('idle_prepare');
    expect(prepare?.request?.count?.description).toContain('OpenCode, dsh, Pi and Freehand');
    expect(prepare?.request).toHaveProperty('count');
    expect(contract.endpoints.find(e=>e.method==='POST'&&e.path==='/api/sessions')?.request).toHaveProperty('require_prepared');
    const inputCheck=contract.endpoints.find(e=>e.path==='/api/sessions/:id/input-check');
    expect(inputCheck).toMatchObject({
      method:'POST',description:expect.stringContaining('selected Provider identities'),response:{required_action:expect.any(String),cache_miss_estimate:expect.stringContaining('ordinary input rate'),token:expect.stringContaining('null')},
    });
    expect(inputCheck?.keywords).toContain('缓存提醒');
    expect(inputCheck?.description).toContain('advisory context reminders and their cost estimates are suppressed');
    for(const field of ['switch_account','target_account','account_remaining_percent'])expect(inputCheck?.response).not.toHaveProperty(field);
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/compact')?.request).toHaveProperty('expected_native_id');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/input')?.request).toHaveProperty('guard_token');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/input')?.request?.source?.description).toContain('reconnect once before dispatch');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/input')?.request).toHaveProperty('expected_native_id');
    expect(contract.endpoints.find(e=>e.path==='/api/sessions/:id/input')?.request).toHaveProperty('expected_environment_id');
    expect(contract.scope).toContain('scheduled tasks');
    expect(contract.endpoints.find(e=>e.path==='/api/agent-quota/:agent')?.description).toContain('refresh=true only rereads this cache');
    expect(contract.endpoints.find(endpoint=>endpoint.path==='/api/sessions/:id/input')?.request?.client_id?.description).toContain('409');

    expect(contract.endpoints.find(endpoint => endpoint.path === '/api/knowledge/tabs/:tabId/changes')?.response)
      .toEqual({ changes: 'Up to eight changes written by this agent' });
    const knowledgeChange = contract.endpoints.find(endpoint => endpoint.path === '/api/knowledge/tabs/:tabId/changes/:scope/:kind/:id/:revision')?.response;
    expect(knowledgeChange).toHaveProperty('marks');
    expect(knowledgeChange).toHaveProperty('is_current');
    expect(knowledgeChange).not.toHaveProperty('before');
    for (const [path, field] of [['/api/knowledge/items/:kind/:id', 'body_path'],
      ['/api/skills/library/:source/:id', 'file_path'], ['/api/integrations/agent-docs', 'file_path']]) {
      expect(contract.endpoints.find(endpoint => endpoint.path === path)?.response).toHaveProperty(field);
    }

    expect(keys).toEqual(expect.arrayContaining([
      'GET /api/agent/capabilities',
      'GET /api/agent-docs/capabilities',
      'GET /api/agent-docs/apis',
      'GET /api/agent-docs/memory/find',
      'GET /api/agent-docs/memory/file',
      'GET /api/agent-docs/memory/global',
      'GET /api/agent-docs/memory/context',
      'GET /api/agent-docs/memory/artifacts',
      'GET /api/agent-docs/memory/artifact',
      'GET /api/agent-docs/knowledge/working',
      'POST /api/agent-docs/knowledge/working',
      'GET /api/agent-docs/meter',
      'POST /api/agent-docs/batches/:id/review',
      'GET /api/agent-docs/memory',
      'GET /api/agent-docs/memory/:id',
      'GET /api/agent-docs/knowledge',
      'POST /api/agent-docs/mcp',
      'GET /api/agent-docs/knowledge/:scope/:kind/:id',
      'POST /api/agent-docs/knowledge/:scope/revisions',
      'GET /api/knowledge/drafts/:id',
      'POST /api/knowledge/drafts/:id/save',
      'GET /api/knowledge/tabs/:tabId/changes',
      'GET /api/knowledge/tabs/:tabId/changes/:scope/:kind/:id/:revision',
      'POST /api/knowledge/promote',
      'GET /api/skills/tab',
      'GET /api/skills/tab/:source/:id',
      'GET /api/agent-docs/inbox',
      'POST /api/agent-docs/batches',
      'POST /api/agent-docs/batches/:id/seal',
      'GET /api/agent-docs/batches/:id',
      'POST /api/agent-docs/messages',
      'POST /api/agent-docs/tabs',
      'POST /api/agent-docs/tabs/:id/delete',
      'POST /api/agent-docs/tabs/:id/stop',
      'GET /api/agent-docs/tabs/:id/controls',
      'POST /api/agent-docs/tabs/:id/controls',
      'GET /api/projects',
      'POST /api/diagrams/render',
      'GET /api/diagrams/render/:id/:format',
      'POST /api/files/upload-directory',
      'POST /api/files/upload',
      'POST /api/sessions',
      'DELETE /api/sessions/:id',
      'POST /api/sessions/:id/resume',
      'GET /api/sessions/:id/state',
      'GET /api/sessions/:id/controls',
      'PUT /api/sessions/:id/controls',
      'GET /api/sessions/:id/conversation/metadata',
      'GET /api/sessions/:id/conversation/usage-intervals',
      'GET /api/sessions/:id/conversation/usage-report',
      'GET /api/sessions/:id/completed-turn',
      'POST /api/sessions/:id/input',
      'POST /api/sessions/:id/conversation/stop',
      'GET /api/context',
      'WS /api/sessions/:id/conversation/stream',
      'POST /api/prompt-enhancer/enhance',
      'GET /api/scheduled-tasks?project_id=:projectId',
      'POST /api/scheduled-tasks',
      'PATCH /api/scheduled-tasks/:id',
      'DELETE /api/scheduled-tasks/:id',
      'POST /api/scheduled-tasks/:id/run',
      'GET /api/agent-quota/:agent',
      'GET /api/codex/environments',
      'GET /api/scheduled-tasks/codex-models?project_id=:projectId&environment_id=:environmentId',
    ]));
  });

  it('states effective agent write access, creator-only administrator kill, and user-owned schedule boundaries', () => {
    const contract = getAgentApiContract();
    const kill = contract.endpoints.find((endpoint) => endpoint.method === 'DELETE' && endpoint.path === '/api/sessions/:id');
    const scheduledCreate = contract.endpoints.find((endpoint) => endpoint.method === 'POST' && endpoint.path === '/api/scheduled-tasks');

    expect(kill?.description).toContain('effective agent write access');
    expect(kill?.description).toContain("cannot kill another user's session");
    expect(kill?.description).toContain('close_tab=true');
    expect(kill?.errors?.[409]).toContain('scheduled_tasks_enabled');
    const tabClose = contract.endpoints.find(endpoint => endpoint.path === '/api/agent-docs/tabs/:id/delete');
    expect(tabClose?.description).toContain('scheduled_tasks_enabled');
    expect(contract.authorization.sessions).toContain('may kill only their own session');
    expect(scheduledCreate?.description).toContain('existing Channels session');
    expect(scheduledCreate?.request).toMatchObject({ project_id: { type: 'string | null', required: false } });
    expect(scheduledCreate?.request).toHaveProperty('new_environment_id');
    expect(scheduledCreate?.request).toHaveProperty('new_model_preference');
    expect(contract.authentication.usage).toContain('API Key');
    expect(contract.endpoints.find(e=>e.path==='/api/prompt-enhancer/enhance')?.request).toHaveProperty('attachments');
    expect(scheduledCreate?.request?.program.description).toContain('program.steps[].timeout');
    expect(contract.endpoints.find(e => e.method === 'PATCH' && e.path === '/api/scheduled-tasks/:id')?.description)
      .toContain('program.steps[].timeout');
    expect(contract.endpoints.find(e => e.method === 'POST' && e.path === '/api/agent-docs/scheduled-tasks')?.request?.task.description)
      .toContain('program.steps[].timeout');
    expect(scheduledCreate?.request?.program.description).toContain('platform_api:true');
    expect(scheduledCreate?.request?.program.description).toContain('AGENT_MANAGER_COLLABORATION_SESSION');
    expect(scheduledCreate?.request?.program.description).toContain('display');
    expect(scheduledCreate?.request?.program.description).toContain('{{previous.result}}');
    expect(scheduledCreate?.request?.program.description).toContain('depends_on');
    expect(scheduledCreate?.request?.program.description).toContain('macOS sandbox-exec');
    expect(scheduledCreate?.request?.schedule_value.description).toContain('1,3@09:00,13:30');
    expect(scheduledCreate?.request).toHaveProperty('daily_stop_time');
    expect(scheduledCreate?.request).toHaveProperty('daily_start_time');
    expect(scheduledCreate?.request).toHaveProperty('daily_end_time');
    expect(scheduledCreate?.request).toHaveProperty('quota_remaining_below');
    expect(scheduledCreate?.request).toHaveProperty('start_conditions');
    expect(scheduledCreate?.request).toHaveProperty('daily_stop_conditions');
    expect(scheduledCreate?.request?.condition_unmet_policy.default).toBe('skip');
    const run = contract.endpoints.find(e=>e.path==='/api/scheduled-tasks/:id/run');
    expect(run?.description).toContain('brief context');
    expect(run?.description).toContain('An occupied queue skips the run');
    expect(run?.response?.run).toContain('HTTP 200 for sent (success) or queued');
    expect(run?.response?.run).toContain('Check the target conversation for the Agent result.');
    expect(run?.errors?.['409']).toContain('目标 agent 已有排队消息，跳过本次发送');
  });
});
