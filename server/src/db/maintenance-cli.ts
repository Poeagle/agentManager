import {compactOffline,prepareUpgrade} from './maintenance.js';

process.umask(0o077);
const [command,path] = process.argv.slice(2);
if (!path || !['prepare','compact'].includes(command)) {
  throw Error('Usage: npm run db:maintenance -- prepare|compact <database-path>');
}
if (command==='prepare') {
  await prepareUpgrade(path);
  console.log('Verified statistics staging complete');
} else {
  console.log(compactOffline(path));
}
