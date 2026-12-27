import {getAgent} from './agents/index.js';
export {shellSingleQuote} from './agents/shell.js';
export type CliType=string;
export function withAllPermissions(command:string,cliType:CliType):string{return getAgent(cliType).commands.permissions(command);}
