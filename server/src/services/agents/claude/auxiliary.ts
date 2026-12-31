import {homedir} from 'node:os';
import {join} from 'node:path';
import {type AuxiliaryClient, json, validModel, expiry} from '../auxiliary.js';

export const claudeClient: AuxiliaryClient = {
  sandbox: {
    variable:'CLAUDE_CONFIG_DIR',directory:'.claude',
    accessOnly: value=>value.claudeAiOauth ? {...value,claudeAiOauth:{...value.claudeAiOauth,refreshToken:''}} : value,
  },
  home: () => process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude'),
  credentialFile: '.credentials.json',
  environmentKeys: ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN'],
  login(credentials) {
    const token=credentials?.claudeAiOauth?.accessToken;
    return {present:typeof token==='string' && !!token, until:expiry(credentials?.claudeAiOauth?.expiresAt)};
  },
  async models(root,result) {
    const settings=await json(join(root,'settings.json'));
    if(validModel(settings?.model)) result.default_model=settings.model;
  },
  request({model,outputSchema,text,images}) {
    const args=['--print','--tools','','--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--setting-sources','','--no-session-persistence','--output-format','json','--json-schema',JSON.stringify(outputSchema),...(model?['--model',model]:[])];
    if(!images.length) return {args,stdin:text};
    args.push('--input-format','stream-json');
    const blocks=images.map(({media,data})=>({type:'image',source:{type:'base64',media_type:media,data}}));
    return {args,stdin:JSON.stringify({type:'user',message:{role:'user',content:[{type:'text',text},...blocks]}})+'\n'};
  },
  response(raw) {
    const data=JSON.parse(raw);
    if(data.is_error) throw Error('Claude 请求失败，请检查登录和额度');
    return data.structured_output ?? JSON.parse(data.result||'null');
  },
};
