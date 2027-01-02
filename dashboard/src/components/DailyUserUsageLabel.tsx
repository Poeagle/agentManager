import { AnalysisButton } from './RequestInsights';
import { useDailyUserUsage } from '../lib/use-daily-user-usage';
import { UsageStatisticsLabel } from './ConversationStatisticsLabel';

export function DailyUserUsageLabel({ userId }: { userId: string }) {
  const { data, isError, day, timezone } = useDailyUserUsage(userId);
  return (
    <div className="conversation-daily-usage" role="group" aria-label="当前用户今日用量">
      <AnalysisButton
        key={day}
        scope="mine"
        className="conversation-daily-usage-trigger"
        label="查看今日 Token 用量"
      >
        {data?.usage.requests === 0 ? (
          <span>今日 0 tokens · 0 rounds | 0 calls</span>
        ) : data ? (
          <UsageStatisticsLabel
            value={data.usage}
            description={`Usage recorded today for your platform account (${timezone}).`}
          />
        ) : (
          <span title={isError ? '今日用量读取失败' : '正在读取今日用量'}>—</span>
        )}
      </AnalysisButton>
    </div>
  );
}
