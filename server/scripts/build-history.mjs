import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, renameSync, rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {createRequire} from 'node:module';

if (process.platform!=='linux' || process.arch!=='x64' || !process.report.getReport().header.glibcVersionRuntime)
  throw Error('The history scanner currently targets Linux x64 glibc only');
const crate=fileURLToPath(new URL('../native/history/',import.meta.url));
const target=join(crate,'target');
const dest=fileURLToPath(new URL('../dist/native/',import.meta.url));
const binary=join(dest,'history-linux-x64-gnu.node');
const tmp=join(dest,`history-${process.pid}.node`);
execFileSync('cargo',['build','--locked','--release','--target-dir',target],{cwd:crate,stdio:'inherit'});
mkdirSync(dest,{recursive:true});
try {
  copyFileSync(join(target,'release/liboctoally_history.so'),tmp);
  const native=createRequire(import.meta.url)(tmp);
  const input=Buffer.from('{"type":"test"}');
  const ranges=native.scanV1(input,false,['test'],1);
  if (ranges?.length!==2 || ranges[0]!==0 || ranges[1]!==input.length) throw Error('Native smoke test failed');
  renameSync(tmp,binary);
} finally { rmSync(tmp,{force:true}); }
