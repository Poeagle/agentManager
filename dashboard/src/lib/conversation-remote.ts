// Display only. Historical rows can lack a client ID. Never grant trust or send
// a reply based on this text, and leave unfamiliar envelopes intact.
const labels = {task:'远程任务',result:'远程回执',note:'远程消息',blocker:'远程阻塞',progress:'远程进展'};
const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const header = new RegExp(
  '^\\[OctoAlly 远程实例 · (task|result|note|blocker|progress) · link_id=(' + uuid +
  ') · ([^\\r\\n]{1,64}?)(?: · reply_to=(' + uuid + '))?\\]\\r?\\n',
);
const instruction = new RegExp('^请核对本机权限和任务范围，完成后用 agents.remote_send 回传脱敏结果，intent=result，reply_to=(' +
  uuid + ')，使用新的 request_id。\\r?\\n');
const receipt = /^仅作为远端回执或信息处理，不要自动回信。\r?\n/;

export function remoteMessage(text: string) {
  const match = header.exec(text);
  if (!match) return;
  const [, intent, link, alias, reply] = match;
  const rest = text.slice(match[0].length);
  const guidance = (intent === 'task' ? instruction : receipt).exec(rest);
  if (!guidance) return;
  const body = rest.slice(guidance[0].length);
  if (!body.trim()) return;
  return {label:labels[intent as keyof typeof labels], alias, link, reply, task:guidance[1], body};
}
