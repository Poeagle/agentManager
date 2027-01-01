import {accountManagement} from './CodexProviderEditor';
export {upstreamBalance} from './CodexProviderEditor';
export type {CodexEnvironment as ManagedEnvironment} from '../lib/api';

import {CodexAccountModelExpansion,CodexAccountProvider} from './CodexAccountProvider';
import {CodexAccountProviderEditor} from './CodexAccountProviderEditor';

// Only engines with native account management supply specialized editors.
interface NativeEditors {
  management?:typeof accountManagement;
  imagesInNativeConfig?:boolean;
  accounts?: {
    Editor:typeof CodexAccountProviderEditor;
    Details:typeof CodexAccountProvider;
    Models:typeof CodexAccountModelExpansion;
  };
}
const nativeEditors=new Map<string,NativeEditors>([
  ['codex',{management:accountManagement,imagesInNativeConfig:true,accounts:{Editor:CodexAccountProviderEditor,Details:CodexAccountProvider,Models:CodexAccountModelExpansion}}],
]);
export function providerEditors(agent?:{id:string}){
  return agent && nativeEditors.get(agent.id);
}
export const accountManagementFor=(id:string)=>nativeEditors.get(id)?.management;
