import {deriveAgentSecret} from './management-store.js';

export function isXaiResponsesHost(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return host === 'api.x.ai' || host.endsWith('.x.ai') || host === 'cli-chat-proxy.grok.com';
  } catch {
    return false;
  }
}

// Existing local clients use this route and credential purpose.
export function responsesBridgeUrl(id:string,port:number){
  return 'http://127.0.0.1:'+port+'/api/codex-providers/'+encodeURIComponent(id)+'/v1';
}
export function responsesBridgeKey(id:string){
  return deriveAgentSecret('codex-responses-bridge:'+id);
}
