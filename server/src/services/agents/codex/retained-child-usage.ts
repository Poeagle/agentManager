import {receiptLookup} from './usage-partitions.js';
import {statisticsSchema} from '../../../db/statistics-database.js';
import { getDb } from '../../../db/index.js';
import { tokenColumns } from '../../../db/statistics-storage.js';
import { unboundNativeSource } from '../../native-usage.js';
import { factId, consistentUsage } from '../session-fact-values.js';
import type { NativeRequestFact } from '../session-facts.js';
import { usageRequestKey } from './usage-storage.js';

// Operator-only recovery for purged v7 rollouts. The caller must have verified
// thread_spawn in the original header and counted the child's own receipts.
// A retained create event alone cannot distinguish an ordinary fork.
interface VerifiedSpawn {
  environment:string; parent:string; child:string; owner:string; project:string;
  requests:number; totalTokens:number;
}

export function restoreVerifiedChildUsage(spawn: VerifiedSpawn, apply: boolean) {
  const db=getDb();
  const {environment,parent,child,owner,project,requests,totalTokens}=spawn;
  const root=factId('codex',environment,parent), source=factId('codex',environment,child);
  if (parent===child || !Number.isSafeInteger(requests) || requests<1 || requests>5000)
    throw Error('Invalid child usage scope');
  const restore=db.transaction(()=>{
    const binding=db.prepare(`SELECT owner_id,json_extract(fact,'$.platform_project_id') project
      FROM session_statistics_events WHERE source=? AND evidence='platform' AND owner_id IS NOT NULL
        AND json_extract(fact,'$.action') IN ('create','resume') AND json_extract(fact,'$.state')='accepted'
      ORDER BY occurred_at,id LIMIT 1`).get(root) as {owner_id:string;project:string}|undefined;
    if (binding?.owner_id!==owner || binding.project!==project) throw Error('Original binding mismatch');
    if (db.prepare('SELECT 1 FROM statistics_native_parents WHERE source=? AND parent_source=?').get(source,root)) return 0;
    const created=db.prepare(`SELECT e.occurred_at FROM session_statistics_sources s
      JOIN session_statistics_events e USING(source)
      WHERE s.source=? AND s.environment=? AND s.agent='codex' AND s.native_id=?
        AND s.codec_version=709 AND s.caught_up=1 AND json_extract(s.adapter_state,'$.inherited')=1
        AND e.id=? AND e.evidence='native' AND e.position=0 AND json_extract(e.fact,'$.action')='create'
        AND json_extract(e.fact,'$.related_native_id')=?`).pluck().get(source,environment,child,factId('create',child),parent);
    if (typeof created!=='string' || !Number.isFinite(Date.parse(created))) throw Error('Missing original spawn evidence');
    if (!db.prepare(`SELECT 1 FROM session_statistics_sources n WHERE n.source=? AND ${unboundNativeSource}`).get(source))
      throw Error('Child independently bound');
    const rows=db.prepare(`SELECT request_id,fact FROM session_statistics_requests WHERE source=? LIMIT ?`)
      .all(source,requests+1) as Array<{request_id:string;fact:string}>;
    if (rows.length!==requests) throw Error('Child request count mismatch');
    const match=db.prepare(`SELECT 1 FROM ${receiptLookup(db,'@environment','unhex(@key)','@at')} WHERE account=@environment
      AND event_id=unhex(@key) AND day IS NOT NULL AND json_extract(metadata,'$._session')=@parent
      AND julianday(at)=julianday(@at) AND ${tokenColumns.map(k=>k+' IS @'+k).join(' AND ')}
      AND NOT EXISTS (SELECT 1 FROM statistics_receipts WHERE source=@root AND request_id=@id)
      AND NOT EXISTS (SELECT 1 FROM statistics_native_parents p CROSS JOIN statistics_receipts r USING(source)
        WHERE p.parent_source=@root AND r.request_id=@id AND r.inherited IS NOT 1)`);
    let total=0;
    const updates=rows.map(row=>{
      const fact=JSON.parse(row.fact) as NativeRequestFact;
      const {at,tokens,id}=fact;
      if (!fact.inherited || fact.evidence!=='request' || id!==row.request_id ||
          !at || !(Date.parse(at)>Date.parse(created)) || !tokens || !consistentUsage(tokens) ||
          !match.get({...tokens,id,environment,key:usageRequestKey(id),parent,at,root}))
        throw Error('Unverified child receipt');
      total+=tokens.total_tokens!;
      delete fact.inherited;
      fact.dimensions.environment=environment;
      return JSON.stringify(fact);
    });
    if (total!==totalTokens) throw Error('Child token count mismatch');
    if (!apply) return requests;
    db.prepare(`INSERT INTO ${statisticsSchema(db,source)}.statistics_native_parents VALUES(?,?,?)`).run(source,root,parent);
    const save=db.prepare(`UPDATE ${statisticsSchema(db,source)}.session_statistics_requests SET fact=?
      WHERE source=? AND request_id=? AND fact=? RETURNING request_id`);
    rows.forEach((row,i)=>{
      if (!save.get(updates[i],source,row.request_id,row.fact)) throw Error('Child receipt changed');
    });
    return requests;
  });
  return apply ? restore.immediate() : restore.deferred();
}
