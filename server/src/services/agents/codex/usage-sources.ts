import {getDb} from '../../../db/index.js';
import {tokenColumns} from '../../../db/statistics-storage.js';
import {inputEvidence} from '../../input-evidence.js';
import {usageRequestKey} from './usage-storage.js';

const registered=new WeakSet<ReturnType<typeof getDb>>();

// Count the intersection once. The session receipt is evidence for the
// ledger entry, never a second contribution to the account total.
export function accountSources(account:string,total:number){
  const db=getDb();
  if(!registered.has(db)){
    db.function('ledger_request_key',{deterministic:true},usageRequestKey);
    registered.add(db);
  }
  const platform=db.prepare(`WITH today AS MATERIALIZED (
      SELECT s.source,s.native_id FROM session_statistics_sources s
      WHERE s.agent='codex' AND s.environment=@account
        AND EXISTS(SELECT 1 FROM statistics_input_attempts a WHERE a.source=s.source)
    ), ${inputEvidence}, matched AS (
      SELECT l.event_id,min(l.total_tokens) tokens
      FROM proven p JOIN today s USING(source)
      JOIN statistics_receipts r ON r.source=p.source AND r.input_id=p.message AND r.inherited IS NOT 1
      JOIN codex_usage_records l ON l.account=@account AND l.event_id=unhex(ledger_request_key(r.request_id))
        AND l.day IS NOT NULL AND julianday(l.at)=julianday(r.at)
        AND l.metadata->>'$._session'=s.native_id
        AND (l.metadata->>'$._turn' IS NULL OR l.metadata->>'$._turn'=p.turn)
        AND ${tokenColumns.map(k=>'l.'+k+' IS r.'+k).join(' AND ')}
      WHERE NOT EXISTS(SELECT 1 FROM codex_usage_conflicts c WHERE c.account=l.account AND c.event_id=l.event_id)
      GROUP BY l.event_id HAVING COUNT(*)=1
    ) SELECT coalesce(sum(tokens),0) FROM matched`).pluck().get({account}) as number;
  // Unmatched receipts may be delayed. No reliable per-turn negative
  // evidence is available from the local CLI.
  if(!Number.isSafeInteger(total)||platform>total)return null;
  return {platform,pending:total-platform,external:null};
}
