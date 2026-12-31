import {accountManagement} from './CodexProviderEditor';
export {upstreamBalance} from './CodexProviderEditor';
export type {CodexEnvironment as ManagedEnvironment} from '../lib/api';

import {CodexAccountModelExpansion,CodexAccountProvider} from './CodexAccountProvider';
import {CodexAccountProviderEditor} from './CodexAccountProviderEditor';
import {ClaudeProviderEditor} from './ClaudeProviderEditor';

// Only engines with native account management supply specialized editors.
// The shared API editor is selected by providerManagement.editor.
interface NativeEditors {
  management?:typeof accountManagement;
  imagesInNativeConfig?:boolean;
  accounts?: {
    Editor:typeof CodexAccountProviderEditor;
    Details:typeof CodexAccountProvider;
    Models:typeof CodexAccountModelExpansion;
  };
  messages?:{label:string;Editor:typeof ClaudeProviderEditor};
}
const nativeEditors=new Map<string,NativeEditors>([
  ['codex',{management:accountManagement,imagesInNativeConfig:true,accounts:{Editor:CodexAccountProviderEditor,Details:CodexAccountProvider,Models:CodexAccountModelExpansion}}],
  ['claude',{messages:{label:'Anthropic Messages',Editor:ClaudeProviderEditor}}],
]);
export function providerEditors(agent?:{id:string}){
  return agent && nativeEditors.get(agent.id);
}
export const accountManagementFor=(id:string)=>nativeEditors.get(id)?.management;
