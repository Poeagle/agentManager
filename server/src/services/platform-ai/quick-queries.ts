import type {AiConfig} from './config.js';
/** Only complete, unambiguous read-only questions qualify. Attachments, compound
 * requests and normal workflow instructions still go through the model loop. */
export function channelGreeting(text: string): string | undefined {
 const input = text.trim().replace(/[?？!！。]+$/u, '').trim();
 if (/^(?:你好|您好)$/u.test(input)) return '你好！有什么项目需要我帮你协调？';
 if (/^(?:hi|hello)$/i.test(input)) return 'Hello! Which project can I help you coordinate?';
}
export function quickQuery(text:string):'projects'|'model'|null {
 const input=text.trim().replace(/[?？!！。]+$/u,'').trim();
 if(/^(?:请|帮我)?(?:现在|当前|目前)?(?:有哪些|有什么|列出(?:所有|全部|可访问的)?|查看(?:所有|全部|可访问的)?)项目(?:呢|啊|呀)?$/u.test(input)||/^(?:现在|当前|目前)?项目有哪些$/u.test(input)||/^(?:list|show)(?: me)?(?: all| available| accessible)? projects$/i.test(input))return 'projects';
 if(/^(?:请问)?你(?:现在|当前)?(?:是(?:什么|哪个|哪种)|用的?是(?:什么|哪个|哪种))模型(?:呢|啊|呀)?$/u.test(input)||/^what model are you(?: using)?$/i.test(input))return 'model';
 return null;
}
const escape=(text:string)=>text.replace(/[\r\n]/g,' ').replace(/([\\`*_\[\]<>])/g,'\\$1');
export function configuredModelReply(config:AiConfig){const sources={api:'外部兼容 API',codex:'服务器 Codex 客户端',claude:'服务器 Claude 客户端',command:'自定义 AI 适配器'};return `当前平台配置使用${sources[config.source?.kind||'api']}，模型为 **${escape(config.model||'客户端默认模型（未指定名称）')}**。`;}
export function projectListReply(result:any):string|null {
 if(!Array.isArray(result?.projects)||typeof result.total!=='number'||result.error)return null;
 if(!result.total)return '当前没有可访问的项目。';
 return `当前可访问的项目共有 **${result.total}** 个${result.has_more?'（以下展示前 100 个）':''}：\n\n`+result.projects.map((project:any)=>`- ${escape(String(project.name))}`).join('\n');
}

export function quickChannelTabQuery(text: string) {
  const query = text.trim().replace(/[?？!！。]+$/u,'').trim();
  const value = query.replace(/^(?:帮我|请)?\s*(?:查看|查询|看看|看一下)\s*/u,'');
  if (/^(?:所有|全部)项目(?:的)?(?:标签页)?(?:状态|进度|进展)$/u.test(value)) {
    return {include_latest:false, limit:30};
  }
  const project = /^(.{1,100}?)\s*项目(?:的)?\s*(?:标签页)?(状态|进度|进展)(?:如何|怎样|怎么样)?$/u.exec(value);
  if (!project) return;
  return {project_name:project[1].trim(),include_latest:project[2]!=='状态',limit:12};
}

const stateLabels: Record<string, string> = {
  busy:'执行中', idle:'空闲', waiting_for_input:'等待输入',
  running:'已启动', detached:'已断开', pending:'待启动', launching:'启动中', released:'已释放', unknown:'状态暂不可用',
};

export function projectTabsReply(result: {
  project_name?: string; total?: number; has_more?: boolean;
  tabs?: Array<{project_name?:string;tab_name?:string;process_state?:string;status?:string;
    latest_agent_message?:{text?:string};latest_update_local?:string}>;
}): string | null {
  if (!Array.isArray(result.tabs) || typeof result.total !== 'number') return null;
  const header = result.project_name ? `「${escape(result.project_name)}」` : '当前可访问项目';
  if (!result.total) return `${header}没有活动标签页。`;
  const body = result.tabs.map(tab => {
    const location = [!result.project_name && tab.project_name, tab.tab_name || '标签页'].filter(Boolean).join(' / ');
    const state = tab.process_state && tab.process_state !== 'unknown' ? tab.process_state : tab.status || 'unknown';
    const label = stateLabels[state] || '状态暂不可用';
    const evidence = tab.latest_agent_message?.text;
    const time = tab.latest_update_local;
    return `- **${escape(location)}** · ${label}${time ? ' · '+time : ''}${evidence ? '\n  '+escape(evidence) : ''}`;
  }).join('\n');
  return `${header}共有 **${result.total}** 个活动标签页${result.has_more ? `（显示 ${result.tabs.length} 个）` : ''}。\n\n${body}`;
}
