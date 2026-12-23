import z from '@deepseek-ai/schemastery';

export const Config = z.object({
  parentOrigins: z.array(z.string()).default([]),
});

export function apply(ctx, config) {
  const origins = config.parentOrigins.map(value => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value) {
      throw new Error('Agents 工作区插件的 parentOrigins 必须是完整的 HTTP(S) 来源地址，末尾不能包含斜杠。');
    }
    return url.origin;
  });
  ctx.on('webserver/index-inject', (table, peer) => {
    if (peer?.principal?.kind === 'owner') {
      table.push({ kind: 'global', name: '__OCTOALLY_HARNESS_PARENT_ORIGINS__', value: origins });
    }
  });
}
