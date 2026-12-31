import {agentDescriptors,getAgent} from '../agents/index.js';
export interface WorkAgent {
  cli_type: string; label: string;
  status: 'available' | 'unavailable' | 'unknown'; reason: string;
}

export async function detectWorkAgent(cli: WorkAgent['cli_type'], cwd?: string, fresh = false): Promise<WorkAgent> {
  const {descriptor,launch}=getAgent(cli);
  if(descriptor.sessionHost==='managed') {
    if (launch.availability) return {cli_type:cli,label:descriptor.label,...await launch.availability()};
    return {cli_type:cli,label:descriptor.label,status:'unknown',reason:'通过服务或 SDK 连接；启动时验证连接和访问权限'};
  }
  return {cli_type:cli,label:descriptor.label,status:'unavailable',reason:'需要托管引擎'};
}

export async function detectWorkAgents(cwd?: string): Promise<WorkAgent[]> {
  return Promise.all(agentDescriptors().filter(agent=>agent.capabilities.launch).map(agent=>detectWorkAgent(agent.id,cwd)));
}
