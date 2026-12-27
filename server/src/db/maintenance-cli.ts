import {compactOffline,prepareUpgrade,splitOffline} from './maintenance.js';

process.umask(0o077);
const [command,path] = process.argv.slice(2);
if (!path || !['prepare','compact','split'].includes(command)) {
  throw Error('Usage: npm run db:maintenance -- prepare|compact|split <database-path>');
}
if (command==='prepare') {
  await prepareUpgrade(path);
  console.log('Verified statistics staging complete');
} else if(command==='split') {
  const result=await splitOffline(path);
  console.log(result);
  if(result.state==='busy')process.exitCode=2;
} else {
  console.log(compactOffline(path));
}
