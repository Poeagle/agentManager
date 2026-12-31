import {open} from 'node:fs/promises';

export interface AiClientDiscovery {
 kind:keyof typeof import('./auxiliary-clients.js').auxiliaryClients;installed:boolean;executable:string|null;version:string|null;
 login:'detected'|'expired'|'not_detected';credential_source:'local'|'environment'|null;
 expires_at:string|null;default_model:string|null;models:Array<{id:string;name:string}>;models_observed_at:string|null;
}
export const validModel=(value:unknown):value is string=>typeof value==='string'&&/^[\w.:/+\-]{1,160}$/.test(value);
export async function limitedText(path:string,limit=512000){const file=await open(path,'r');try{const info=await file.stat();if(info.size>limit)throw Error('large metadata');return await file.readFile('utf8');}finally{await file.close();}}
export async function json(path:string,limit?:number):Promise<any>{try{return JSON.parse(await limitedText(path,limit));}catch{return null;}}
export function expiry(value:unknown){if(typeof value!=='number'||!Number.isFinite(value)||value<=0)return null;const timestamp=value<1e11?value*1000:value;return timestamp<=8640000000000000?timestamp:null;}

export type ClientOptions = {credentials: Record<string, unknown>; effort?: 'max'; tier?: 'priority'; background?: boolean};
export interface AuxiliaryClient {
  sandbox: {
    variable: string;
    directory: string;
    sessions?: string;
    acceptProvided?: boolean;
    executable?(command: string): Promise<string>;
    accessOnly(credentials: any): unknown;
  };
  home(): string;
  credentialFile: string;
  environmentKeys: string[];
  login(credentials: any): {present: boolean; until: number | null};
  models(root: string, result: AiClientDiscovery): Promise<void>;
  request(params: {
    model?: string; schemaPath: string; outputSchema: object; text: string;
    images: Array<{path:string; media:string; data:string}>; account?: ClientOptions; fastDraft?: boolean;
  }): {args:string[]; stdin:string};
  response(raw:string): unknown;
  quotaExhausted?(output:string): boolean;
}
