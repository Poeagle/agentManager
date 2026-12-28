import {execFileSync} from 'node:child_process';
import {copyFileSync,renameSync,chmodSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const library={linux:'libusage_native.so',darwin:'libusage_native.dylib',win32:'usage_native.dll'}[process.platform];
if(!library)throw Error('Unsupported native platform');
const cwd=root+'native/usage';
const windows=process.platform==='win32';
execFileSync('cargo',['build',...windows?['--lib']:[],'--locked','--release','--target-dir','target'],{cwd,stdio:'inherit'});
const output=root+'node_modules/usage-native.node';
copyFileSync(cwd+'/target/release/'+library,output+'.'+process.pid);
chmodSync(output+'.'+process.pid,0o755);
if(!windows){
 const scanner=root+'node_modules/usage-scanner';
 copyFileSync(cwd+'/target/release/usage-native',scanner+'.'+process.pid);
 chmodSync(scanner+'.'+process.pid,0o755);
 renameSync(scanner+'.'+process.pid,scanner);
}
renameSync(output+'.'+process.pid,output);
