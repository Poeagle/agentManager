// The original provider stores predate the shared API library. Only these
// namespaces have persisted non-hashed routes, native settings and grants.
// Remove with the corresponding aliases once all old bindings are migrated.
interface LegacyBinding {
  native?:string;
  reserved?:string;
  routePrefix?:string;
  bindingPrefix?:string;
  protocol?:string;
  importsWindows?:boolean;
}
const bindings=new Map<string,LegacyBinding>([
  ['codex',{native:'native',importsWindows:true}],
  ['claude',{reserved:'anthropic',routePrefix:'_claude_',bindingPrefix:'claude-provider:',protocol:'anthropic_messages'}],
]);
export const legacySources=()=>bindings.keys();
export const legacyBinding=(agent:string)=>bindings.get(agent);
export function legacyOwner(route:string):[string,string] {
  for(const [agent,binding] of bindings){
    if(binding.routePrefix && route.startsWith(binding.routePrefix))return [agent,route.slice(binding.routePrefix.length)];
  }
  return ['codex',route];
}
