// The original provider stores predate the shared API library. Only these
// namespaces have persisted non-hashed routes, native settings and grants.
// Remove with the corresponding aliases once all old bindings are migrated.
export const apiGrantOwner='codex';
interface LegacyBinding {
  imports?:string;

  native?:string;
  reserved?:string;
  routePrefix?:string;
  bindingPrefix?:string;
  protocol?:string;
  importsWindows?:boolean;
}
const bindings=new Map<string,LegacyBinding>([
  [apiGrantOwner,{native:'native',importsWindows:true}],
  ['claude',{imports:'_codex_',reserved:'anthropic',routePrefix:'_claude_',bindingPrefix:'claude-provider:',protocol:'anthropic_messages'}],
]);
export const legacySources=()=>bindings.keys();
export const legacyBinding=(agent:string)=>bindings.get(agent);
export function legacyOwner(route:string):[string,string] {
  for(const [agent,binding] of bindings){
    if(binding.routePrefix && route.startsWith(binding.routePrefix))return [agent,route.slice(binding.routePrefix.length)];
  }
  return [apiGrantOwner,route];
}

export function legacyRouteBindings(route:string){
  const ids=['provider:'+route];
  for(const {imports,bindingPrefix} of bindings.values())
    if(imports&&bindingPrefix)ids.push(bindingPrefix+imports+route);
  return ids;
}
export function hasNativeBinding(value:unknown){
  return Array.isArray(value)&&value.includes(apiGrantOwner+':'+bindings.get(apiGrantOwner)!.native);
}
