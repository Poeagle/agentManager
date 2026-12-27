import {createServiceReader} from './service-reader.js';

export type ArchiveTask={kind:'docx'|'skill';content:Uint8Array};
export type ArchiveReply={kind:'docx';requested:{fonts:string[];checked:boolean}}
  |{kind:'skill';files:Record<string,Uint8Array>}|{error:string};

// Untrusted archives have a short-lived worker and a fixed concurrency limit.
// Release the worker even on malformed input, timeouts or a failed transfer.
let active=0;
export async function readArchiveTask(query:ArchiveTask){
  if(active>=4)throw Object.assign(Error('文件解析繁忙，请稍后重试'),{statusCode:503});
  const reader=createServiceReader<ArchiveTask,ArchiveReply>('archive-read-worker',192);
  active++;
  try {return await reader.run(query.kind,query);}
  finally {try {await reader.stop();} finally {active--;}}
}
