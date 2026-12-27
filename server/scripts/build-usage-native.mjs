import {execFileSync} from 'node:child_process';
import {copyFileSync,renameSync,chmodSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const library={linux:'libusage_native.so',darwin:'libusage_native.dylib',win32:'usage_native.dll'}[process.platform];
if(!library)throw Error('Unsupported native platform');
const cwd=root+'native/usage';
execFileSync('cargo',['build','--locked','--release','--target-dir','target'],{cwd,stdio:'inherit'});
const output=root+'node_modules/usage-native.node';
copyFileSync(cwd+'/target/release/'+library,output+'.'+process.pid);
chmodSync(output+'.'+process.pid,0o755);
renameSync(output+'.'+process.pid,output);
