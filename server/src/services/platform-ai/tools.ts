import type { FastifyInstance } from 'fastify';
import { createSession as createAuthSession, destroySession, findUserById, sessionCookieName } from '../../auth.js';
import { userHasPermission } from '../rbac.js';
import { platformInvocationRoute } from './api-registry.js';

/** Reuse real route authorization. The catalog dispatch binds the user to
 * exactly one internal request, without issuing a browser credential. */
export class PlatformApiError extends Error {
  constructor(message: string, public statusCode: number, public submission?: string,
    public sendGuard?: {needs_confirmation: boolean; can_new: boolean; can_compact: boolean; native_id: string | null; required_action?: string; token?: string},
    public response?: { fields?: string[]; error: string; code?: string; run?: unknown }) { super(message); }
}

export async function platformApi(app: FastifyInstance, userId: string, method: string, url: string, body?: Record<string, unknown> | null, expectedEndpoint?: string): Promise<any> {
  if (!expectedEndpoint) {
    const user = findUserById(userId);
    if (!user || user.disabled || !userHasPermission(userId, 'agent_api', method === 'GET' ? 'read' : 'write'))
      throw new PlatformApiError('用户不可用或没有平台工具权限', 403);
  }
  const cookie = expectedEndpoint ? null : createAuthSession(userId,{ip:null,userAgent:null,kind:'internal'});
  try {
    // Fastify inject returns a lazy thenable. Start it inside the delegated
    // identity scope even when the caller runs in a Promise microtask.
    const response = await platformInvocationRoute.run(expectedEndpoint ? { endpoint: expectedEndpoint, userId } : undefined, async () => await app.inject({ method: method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url,
      headers: { ...(cookie && { cookie: `${sessionCookieName()}=${cookie}` }), ...(body === null && { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { payload: body === null ? 'null' : body }) }));
    if (response.statusCode >= 400) {
      let detail = '', submission: string | undefined, code: string | undefined;
      let sendGuard: PlatformApiError['sendGuard'];
      let receipt: unknown, fields: string[]|undefined;
      try {
        const body = response.json();
        if (Array.isArray(body.fields)) fields = body.fields.filter((f:unknown)=>typeof f==='string' && f.length<=160).slice(0,16);
        detail = typeof body.error === 'string' ? body.error : '';
        if (method === 'POST' && /^\/api\/scheduled-tasks\/[\w-]+\/run$/.test(url)) receipt = body.run;
        if (typeof body.code === 'string') code = body.code;
        if (typeof body.submission === 'string') submission = body.submission;
        const guard = body.send_guard;
        if (guard && typeof guard.needs_confirmation === 'boolean' && typeof guard.can_new === 'boolean'
          && (typeof guard.native_id === 'string' || guard.native_id === null))
          sendGuard = {needs_confirmation: guard.needs_confirmation, can_new: guard.can_new, can_compact: guard.can_compact === true, native_id: guard.native_id,
            required_action: typeof guard.required_action === 'string' ? guard.required_action : undefined,
            token: typeof guard.token === 'string' ? guard.token : undefined};
      } catch { /* avoid logging raw HTML/bodies */ }
      const reason = detail.slice(0, 300);
      throw new PlatformApiError(`平台接口失败 (${response.statusCode})${reason ? ': ' + reason : ''}`, response.statusCode, submission, sendGuard, { error: reason, ...(fields && {fields}), ...(code && { code }), run: receipt });
    }
    return response.body ? response.json() : null;
  } finally { if (cookie) destroySession(cookie); }
}

export async function uploadChannelImages(app:FastifyInstance,userId:string,sessionId:string,images:Array<{mime:string;data:Buffer}>):Promise<string[]> {
  const paths:string[]=[];
  for(const image of images){
    const result=await platformApi(app,userId,'POST',`/api/sessions/${encodeURIComponent(sessionId)}/paste-image`,{dataUrl:`data:${image.mime};base64,${image.data.toString('base64')}`});
    paths.push(result.path);
  }
  return paths;
}

export async function copyImagesToSession(app:FastifyInstance,userId:string,sessionId:string,images:Array<{mime:string;data:Buffer}>):Promise<string> {
  const paths=await uploadChannelImages(app,userId,sessionId,images);
  return paths.length?'\n\n用户提供的参考图片（请打开原图查看，不要仅根据文字猜测）：\n'+paths.map((path,index)=>`图片 ${index+1}：${path}`).join('\n'):'';
}
