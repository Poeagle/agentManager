import {parentPort} from 'node:worker_threads';
import type {ArchiveTask,ArchiveReply} from './archive-reader.js';
import {requestedDocumentFonts} from './document-fonts.js';
import {expandSkillFiles} from './skill-package.js';

parentPort!.once('message',({id,query}:{id:number;query:ArchiveTask})=>{
  try {
    const result:ArchiveReply=query.kind==='docx'
      ?{kind:'docx',requested:requestedDocumentFonts(Buffer.from(query.content.buffer,query.content.byteOffset,query.content.length),'docx')}
      :{kind:'skill',files:expandSkillFiles(query.content)};
    const buffers=result.kind==='skill'?Object.values(result.files).map(file=>file.buffer as ArrayBuffer):[];
    parentPort!.postMessage({id,result},[...new Set(buffers)]);
  } catch(error) {
    const message=error instanceof Error && (error.message.startsWith('Skill ')||error.message==='A skill file is too large')?error.message:'Skill archive is invalid';
    parentPort!.postMessage({id,result:{error:message}});
  }
});
