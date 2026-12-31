import {CodexCreateEnvironment} from './CodexCreateEnvironment';
import {ClaudeCreateEnvironment} from './ClaudeCreateEnvironment';
import {accountCatalog,messagesCatalog,launchCatalog} from './launch-queries';

const widgets=new Map([
  [accountCatalog,{component:CodexCreateEnvironment,initialClientId:false}],
  [messagesCatalog,{component:ClaudeCreateEnvironment,initialClientId:true}],
]);
export function launchWidget(agent:Parameters<typeof launchCatalog>[0]){
  const catalog=launchCatalog(agent);
  return catalog && widgets.get(catalog);
}
