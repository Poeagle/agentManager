import {supersededAnswerId,type ConversationMessage} from './conversation-reader.js';
import {finishNotices} from './scheduled-notices.js';
import {isConversationInput} from './conversation-input-links.js';
import {getDb} from '../db/index.js';
import type {AgentMessage} from './agents/types.js';
import {broadcastEphemeral} from './event-store.js';

type Link = {run: string; client: string; input: string};

// One instance per native stream. Never match by prompt text, task name or timestamp.
export class ScheduledOutcomes {
  private turns = new Map<string, Link>();
  observe(session: string, native: string, messages: AgentMessage[], durable: boolean) {
    let adjacent: Link | undefined;
    for (const message of messages) {
      const turn = message.turn_id;
      if (message.role === 'user') {
        if (!isConversationInput(message) || message.streaming) continue;
        adjacent = undefined;
        if (message.input_source?.kind === 'scheduled') {
          const link = getDb().prepare("SELECT schedule_run_id AS run, client_id AS client FROM conversation_input_sources WHERE session_id=? AND (client_id=? OR message_id=?) AND schedule_run_id IS NOT NULL LIMIT 1")
            .get(session,message.client_id || '',message.id) as Omit<Link,'input'> | undefined;
          if (link) adjacent = {...link,input:message.id};
        }
        if (turn && (durable || message.client_id || adjacent)) {
          if (adjacent) this.turns.set(turn,adjacent);
          else this.turns.delete(turn);
          while (this.turns.size > 64) this.turns.delete(this.turns.keys().next().value!);
        }
        if (adjacent) this.record(adjacent,native,turn,'running');
        continue;
      }
      const link = turn ? this.turns.get(turn) : durable ? adjacent : undefined;
      if (message.role !== 'assistant' || !link || message.streaming || message.presentation === 'compaction_summary' || message.async_questions?.length) continue;
      if (message.phase === 'final' && message.text.trim()) this.record(link,native,turn,'completed',message.id,session,message.text,durable ? (message as ConversationMessage)[supersededAnswerId] : undefined);
      if (message.phase === 'error') this.record(link,native,turn,message.error?.will_retry ? 'retrying' : 'failed',message.id,session,message.text,durable ? (message as ConversationMessage)[supersededAnswerId] : undefined);
    }
  }

  private record(link: Link,native: string,turn: string|undefined,state: string,message?: string,session?:string,text?:string,replaces?:string) {
    const db = getDb();
    const row = db.prepare('SELECT r.execution,t.user_id FROM scheduled_task_runs r JOIN scheduled_tasks t ON r.task_id=t.id WHERE r.id=?')
      .get(link.run) as {execution:string|null;user_id:string}|undefined;
    if (!row?.execution) return;
    const prior = JSON.parse(row.execution);
    if (prior.client_id !== link.client || (prior.state === 'completed' && !(state==='completed' && replaces && prior.message_id===replaces)) ||
        (state === 'running' && ['failed','retrying'].includes(prior.state))) return;
    // The run FK moves to the historical session and is cleared on archive.
    // Preserve the original retry key even if the task is later retargeted.
    const execution = JSON.stringify({state,client_id:link.client,native_id:native,turn_id:turn,input_id:link.input,message_id:message,
      ...(state==='failed' && {failure_session_id:session}),
    });
    if (execution === row.execution) return;
    db.transaction(()=>{
      db.prepare('UPDATE scheduled_task_runs SET execution=? WHERE id=?').run(execution,link.run);
      if(session&&(state==='completed'||state==='failed'))finishNotices(link.run,session,text||'执行失败',state==='failed',state==='failed');
    })();
    broadcastEphemeral({type:'scheduled-task.changed',data:{user_id:row.user_id}});
  }
}
