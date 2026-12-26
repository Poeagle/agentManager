import {MetadataTime} from '../src/components/ConversationCacheDrop';
import {ConversationRetryStatus} from '../src/components/ConversationRetryStatus';
import {SessionTabBadges} from '../src/lib/session-activity';
import {act,render,screen,cleanup} from '@testing-library/react';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {beijingDateTimeInput,parseBeijingDateTime,bootstrapServerClock,calibrateServerClock,resetServerClock,estimatedServerNow,formatDisplayTimestamp,eventTimeMs} from '../src/lib/display-clock';
import {formatScheduledDate} from '../src/lib/scheduled-tasks';
import {nextScheduledAt} from '../../server/src/shared/schedule';
afterEach(()=>{cleanup();resetServerClock();vi.restoreAllMocks();});
describe('Beijing event timestamps and server elapsed time',()=>{
  it('uses the stored instant across midnight, UTC database records and explicit offsets',()=>{
    expect(formatDisplayTimestamp('2026-11-03T16:00:01Z')).toBe('2026-11-04 00:00:01');
    expect(formatDisplayTimestamp('2026-11-03T09:00:01-07:00')).toBe('2026-11-04 00:00:01');
    expect(formatDisplayTimestamp('2026-11-03 16:00:01')).toBe('2026-11-04 00:00:01');
    expect(formatDisplayTimestamp('invalid')).toBe('时间未知');
  });
  it('round trips expiry fields at Beijing midnight without a browser-local conversion',()=>{
    const instant=Date.parse('2026-11-03T16:00:00Z');
    expect(beijingDateTimeInput(instant)).toBe('2026-11-04T00:00');
    expect(parseBeijingDateTime('2026-11-04T00:00')).toBe(instant);
  });
  it('uses the server response date on public pages and prefers precise settings when available',()=>{
    vi.spyOn(performance,'now').mockReturnValue(10);
    const headers=new Headers({date:'Tue, 03 Nov 2026 16:00:00 GMT'});
    bootstrapServerClock(headers);
    expect(estimatedServerNow()).toBe(Date.parse('2026-11-03T16:00:00.500Z'));
    calibrateServerClock(100000,50);
    bootstrapServerClock(headers);
    expect(estimatedServerNow()).toBe(100025);
  });
  it('uses server time plus return latency and rejects delayed and invalid samples',()=>{
    vi.spyOn(performance,'now').mockReturnValue(1000);
    calibrateServerClock(100000,200);
    expect(estimatedServerNow()).toBe(100100);
    calibrateServerClock(999999,500);
    calibrateServerClock(NaN,0);
    calibrateServerClock(100000,11000);
    vi.mocked(performance.now).mockReturnValue(1500);
    expect(estimatedServerNow()).toBe(100600);
  });
  it('keeps a New York daily schedule across DST and renders both instants in Beijing',()=>{
    const zone='America/New_York';
    const first=nextScheduledAt('daily','09:00',zone,Date.parse('2026-03-07T13:00:00Z'));
    const second=nextScheduledAt('daily','09:00',zone,Date.parse(first));
    expect(Date.parse(second)-Date.parse(first)).toBe(23*3600000);
    expect(formatScheduledDate(first)).toBe('03/07 22:00');
    expect(formatScheduledDate(second)).toBe('03/08 21:00');
  });
});
it.each([-112000,90000])('preserves mounted progress, usage and cache timestamps with offset %i',skew=>{
  const at='2026-12-26T00:00:05.000Z',time=Date.parse(at);
  const {container}=render(<><MetadataTime at={at}/><MetadataTime at="invalid"/></>);
  vi.spyOn(Date,'now').mockReturnValue(time+skew);
  act(()=>calibrateServerClock(time,0));
  expect(container.querySelector('time')).toHaveTextContent('2026-12-26 08:00:05');
  expect(container.querySelector('time')).toHaveAttribute('datetime',at);
  expect(screen.getByText('时间未知')).toBeVisible();
});
it('uses server time for activity ages and retry countdowns',()=>{
  const now=Date.now(),server=now+120000;
  calibrateServerClock(server,0);
  const {container}=render(<><SessionTabBadges activityAt={server-90000}/>
    <ConversationRetryStatus retry={{session_id:'task',native_id:'test',root_turn_id:'one',failed_turn_ids:[],attempt:0,
      max_attempts:3,status:'waiting',next_retry_at:new Date(server+15000).toISOString()}}>{status=>status.title}</ConversationRetryStatus></>);
  expect.soft(container).toHaveTextContent('1分');
  expect(container).toHaveTextContent('15 秒后自动重试');
});

it('treats UTC database records and zoned events as the same instant without changing the day twice',()=>{
  const iso='2026-12-26T00:00:15Z';
  calibrateServerClock(112000,0);
  expect(eventTimeMs('2026-12-26 00:00:15')).toBe(Date.parse(iso));
  expect(formatDisplayTimestamp('2026-12-26 00:00:15')).toBe(formatDisplayTimestamp('2026-12-26T08:00:15+08:00'));
});

it('keeps a whole second stable regardless of round trip latency',()=>{
  const at=Date.parse('2026-11-20T09:00:07.000Z');
  const before=formatDisplayTimestamp(at);
  calibrateServerClock(at,12);
  expect(formatDisplayTimestamp(at)).toBe(before);
});
