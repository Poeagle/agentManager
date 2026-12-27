import {compactOffline,prepareUpgrade,splitOffline,requestSplitOnRestart} from './maintenance.js';

process.umask(0o077);
const [command,path,count] = process.argv.slice(2);
if (!path || !['prepare','compact','split','split-on-restart'].includes(command)) {
  throw Error('Usage: npm run db:maintenance -- prepare|compact|split|split-on-restart <database-path> [1|2|4|8]');
}
if (command==='prepare') {
  await prepareUpgrade(path);
  console.log('Verified statistics staging complete');
} else if(command==='split-on-restart') {
  requestSplitOnRestart(path,Number(count));
  console.log('Restart within 120 seconds to request an exclusive split.');
} else if(command==='split') {
  const result=await splitOffline(path,count===undefined?1:Number(count));
  console.log(result);
  if(result.state==='busy')process.exitCode=2;
} else {
  console.log(compactOffline(path));
}
