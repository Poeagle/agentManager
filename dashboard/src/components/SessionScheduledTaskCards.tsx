import { CalendarClock } from 'lucide-react';
import type { ScheduledTask } from '../lib/api';
import { formatScheduledDate, scheduleDescription } from '../lib/scheduled-tasks';
import { ConversationDialogCard } from './ConversationDialogCard';
import { ConversationMarkdown } from './ConversationMarkdown';

export function SessionScheduledTaskCards({ tasks, onNavigate }: { tasks: ScheduledTask[]; onNavigate: () => void }) {
  return <section aria-label="当前会话的定时计划" className="session-chat-schedule-cards">
    {tasks.map(task => {
      const status = task.stop_reason ? '已停止' : task.enabled
        ? task.daily_paused_until && Date.parse(task.daily_paused_until) > Date.now() ? '今日暂停' : '已启用'
        : '已暂停';
      return <ConversationDialogCard
        key={task.id}
        title={`定时计划 · ${task.name}`}
        summary={<>
          <CalendarClock size={14} aria-hidden="true" />
          <span className="shrink-0">定时计划</span>
          <strong title={task.name}>{task.name}</strong>
          <span className="shrink-0">{status}</span>
        </>}
      >
        <dl className="mb-4 flex flex-wrap gap-x-6 gap-y-2 text-sm">
          <div><dt className="text-xs text-[var(--text-secondary)]">执行计划</dt><dd>{scheduleDescription(task)}</dd></div>
          <div><dt className="text-xs text-[var(--text-secondary)]">时区</dt><dd>{task.timezone}</dd></div>
          <div><dt className="text-xs text-[var(--text-secondary)]">状态</dt><dd>{status}</dd></div>
          <div><dt className="text-xs text-[var(--text-secondary)]">下次执行</dt><dd>{formatScheduledDate(task.next_run_at, task.timezone)}</dd></div>
          <div><dt className="text-xs text-[var(--text-secondary)]">上次执行</dt>
            <dd>{task.last_run_at ? formatScheduledDate(task.last_run_at, task.timezone) : '尚未执行'}</dd></div>
        </dl>
        {(task.stop_reason || task.waiting_reason || task.last_error) &&
          <p className="mb-3 text-sm text-[var(--text-secondary)]">{task.stop_reason || task.waiting_reason || task.last_error}</p>}
        <div className="border-t border-[var(--border)] pt-3">
          <h3 className="mb-2 text-sm font-medium">提示词</h3>
          <ConversationMarkdown content={task.prompt} messageId={`scheduled-plan:${task.id}`}
            projectId={task.project_id} onNavigate={onNavigate} />
        </div>
      </ConversationDialogCard>;
    })}
  </section>;
}
