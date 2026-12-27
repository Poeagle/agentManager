import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import type {Page} from '@playwright/test';

const Database=createRequire(import.meta.url)('../server/node_modules/better-sqlite3');

// Tests that supply their own native transcript need only a pre-existing
// agent record. Exercise creation separately with an isolated engine.
export async function seedConversation(page:Page, projectId:string) {
  const id=randomUUID();
  const db=new Database(join(process.cwd(),'.test-data','e2e','agentmanager.db'),{fileMustExist:true});
  try {
    const created=db.prepare(`INSERT INTO sessions(id,project_id,created_by_user_id,task,status,mode,cli_type,agent_session_host)
      SELECT ?,id,owner_id,'Fixture','running','session','codex','managed' FROM projects WHERE id=?`).run(id,projectId);
    if(created.changes!==1)throw Error('Missing isolated project fixture');
  } finally { db.close(); }
  return page.request.get('/api/sessions/'+id);
}
