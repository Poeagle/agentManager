import {CodexAccountModelExpansion,CodexAccountProvider} from './CodexAccountProvider';
import {CodexAccountProviderEditor} from './CodexAccountProviderEditor';
import {ClaudeProviderEditor} from './ClaudeProviderEditor';

// Only engines with native account management supply specialized editors.
// The shared API editor is selected by providerManagement.editor.
interface NativeEditors {
  imagesInNativeConfig?:boolean;
  accounts?: {
    Editor:typeof CodexAccountProviderEditor;
    Details:typeof CodexAccountProvider;
    Models:typeof CodexAccountModelExpansion;
  };
  messages?:typeof ClaudeProviderEditor;
}
const nativeEditors=new Map<string,NativeEditors>([
  ['codex',{imagesInNativeConfig:true,accounts:{Editor:CodexAccountProviderEditor,Details:CodexAccountProvider,Models:CodexAccountModelExpansion}}],
  ['claude',{messages:ClaudeProviderEditor}],
]);
export function providerEditors(agent?:{id:string}){
  return agent && nativeEditors.get(agent.id);
}
