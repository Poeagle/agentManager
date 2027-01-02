import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSourceRevision } from '../server/scripts/dev-source.mjs';

async function verify() {
  const token = process.env.AGENT_MANAGER_COLLABORATION_SESSION;
  const url = process.env.AGENT_MANAGER_COLLABORATION_URL;
  if (!url || !token || /[^\x21-\x7e]/.test(token)) throw new Error('请从本机受管项目 agent 运行检查');
  const base = new URL(url);
  if (!['127.0.0.1', '[::1]'].includes(base.hostname) || !['http:', 'https:'].includes(base.protocol)
      || base.pathname.replace(/\/$/, '') !== '/api/agent-docs' || base.username || base.password || base.search || base.hash) {
    throw new Error('需要本机回环协作地址');
  }

  async function request(path, body) {
    const response = await fetch(base.origin + path, {
      method: body ? 'POST' : 'GET',
      headers: path === '/api/health' ? {} : { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error((body?.endpoint_id ?? path) + ' HTTP ' + response.status);
    try { return await response.json(); }
    catch { throw new Error(path + ' 未返回有效 JSON'); }
  }

  const revision = createSourceRevision(fileURLToPath(new URL('../server/', import.meta.url)));
  const expectedRevision = revision();
  const health = await request('/api/health');
  if (health.status !== 'running') throw new Error('/api/health 未就绪');
  console.log('/api/health running');
  if (health.dev_revision !== expectedRevision) {
    throw new Error('运行后端 dev_revision 与当前源码不匹配，或开发监听器尚未启用');
  }

  const query = { path: fileURLToPath(new URL('../package.json', import.meta.url)) };
  const file = action => request('/api/agent-docs/invoke', { endpoint_id: 'GET /api/files/' + action, query });
  const stat = await file('stat');
  const read = await file('read');
  if (typeof stat.data?.version !== 'string' || !stat.data.version.trim() || read.data?.version !== stat.data.version) {
    throw new Error('/api/files/stat 与 /api/files/read 缺少 version 或版本不一致');
  }
  console.log('files/stat + files/read version 一致');

  // Read the checkout's declared version without initializing the server or its database.
  const source = readFileSync(new URL('../server/src/routes/agent.ts', import.meta.url), 'utf8');
  const expected = source.match(/^\s*version:\s*['"]([\d.]+)['"]/m)?.[1];
  if (!expected) throw new Error('无法读取源码契约版本');
  for (const id of ['POST /api/scheduled-tasks', 'PATCH /api/scheduled-tasks/:id']) {
    const { catalog_version, endpoint } = await request('/api/agent-docs/apis?endpoint_id=' + encodeURIComponent(id));
    if (catalog_version !== expected) throw new Error('目录版本 ' + catalog_version + ' 与源码 ' + expected + ' 不一致');
    const help = endpoint?.request?.program?.description ?? endpoint?.description;
    if (endpoint?.endpoint_id !== id || !help?.includes('platform_api')) throw new Error(id + ' 缺少 platform_api');
  }
  const pause = await request('/api/agent-docs/apis?resource=scheduled_task&operation=pause');
  const endpoint = pause.endpoints?.[0];
  if (pause.catalog_version !== expected || pause.endpoints?.length !== 1 || pause.next_offset != null ||
      endpoint?.endpoint_id !== 'PATCH /api/scheduled-tasks/:id' || !endpoint.invoke ||
      endpoint.call?.request_id_required !== true || endpoint.call.path_params?.length !== 1 ||
      endpoint.call.path_params[0] !== 'id' || endpoint.call.body?.enabled !== false) {
    throw new Error('scheduled_task.pause 未唯一匹配暂停操作或参数错误');
  }
  console.log('scheduled_task.pause 唯一匹配，路径、写入要求和 enabled=false 均正确');
  const finalHealth = await request('/api/health');
  if (finalHealth.status !== 'running' || finalHealth.dev_revision !== expectedRevision || revision() !== expectedRevision) {
    throw new Error('检查期间运行后端或源码已变更，请重新检查 dev_revision');
  }
  console.log('运行后端源码 ' + expectedRevision.slice(0, 12) + '，目录 ' + expected + '，定时任务声明均正确');
}

verify().catch(error => {
  console.error('开发实例验收未通过，未重启服务。' + error.message);
  process.exitCode = 1;
});
