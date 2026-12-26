import {MetadataTime} from '../src/components/ConversationCacheDrop';
import {ConversationRetryStatus} from '../src/components/ConversationRetryStatus';
import {SessionTabBadges} from '../src/lib/session-activity';
import {act,render,screen,cleanup} from '@testing-library/react';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {memo} from 'react';
import {calibrateBrowserClock,resetBrowserClock,estimatedServerNow,formatDisplayTimestamp,browserTimestamp,useDisplayClock,browserTimeZone} from '../src/lib/display-clock';
afterEach(()=>{cleanup();resetBrowserClock();vi.restoreAllMocks();});
describe('browser display clock',()=>{
  it('aligns native events to a browser that is 90 seconds behind and preserves historical differences',()=>{
    const now=Date.now();calibrateBrowserClock(now+90000,now,0);
    expect(browserTimestamp(now+90000)).toBe(now);expect(browserTimestamp(now+30000)).toBe(now-60000);
    expect(estimatedServerNow()).toBeGreaterThanOrEqual(now+90000);
    expect(formatDisplayTimestamp('invalid')).toBe('时间未知');
    const expected=new Intl.DateTimeFormat('sv-SE',{timeZone:browserTimeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(now);
    expect(formatDisplayTimestamp(now+90000)).toBe(expected);
  });
  it('updates already mounted memoized displays when a low latency sample arrives',()=>{
    const value=Date.parse('2026-11-03T07:01:45Z'),Clock=memo(function Clock(){useDisplayClock();return <time data-testid="clock">{formatDisplayTimestamp(value)}</time>;});
    render(<Clock/>);const before=screen.getByTestId('clock').textContent;
    act(()=>calibrateBrowserClock(value+90000,value,0));expect(screen.getByTestId('clock').textContent).not.toBe(before);
    const time=screen.getByTestId('clock').textContent;act(()=>calibrateBrowserClock(value+999999,value,500));expect(screen.getByTestId('clock').textContent).toBe(time);
  });
  it('accounts for return latency and rejects invalid or very slow samples',()=>{
    calibrateBrowserClock(100000,99000,200);expect(browserTimestamp(100100)).toBe(99000);
    calibrateBrowserClock(NaN,100000,0);calibrateBrowserClock(100000,100000,11000);expect(browserTimestamp(100100)).toBe(99000);
  });
});

it.each([-112000,90000])('recalibrates mounted progress, usage and cache timestamps with offset %i',skew=>{
  const at='2026-12-26T00:00:05.000Z',time=Date.parse(at);
  const {container}=render(<><MetadataTime at={at}/><MetadataTime at="invalid"/></>);
  act(()=>calibrateBrowserClock(time,time+skew,0));
  expect(container.querySelector('time')).toHaveTextContent(formatDisplayTimestamp(at));
  expect(container.querySelector('time')).toHaveAttribute('datetime',at);
  expect(screen.getByText('时间未知')).toBeVisible();
});
it('uses server time for activity ages and retry countdowns',()=>{
  const now=Date.now(),server=now+120000;
  calibrateBrowserClock(server,now,0);
  const {container}=render(<><SessionTabBadges activityAt={server-90000}/>
    <ConversationRetryStatus retry={{session_id:'task',native_id:'test',root_turn_id:'one',failed_turn_ids:[],attempt:0,
      max_attempts:3,status:'waiting',next_retry_at:new Date(server+15000).toISOString()}}>{status=>status.title}</ConversationRetryStatus></>);
  expect.soft(container).toHaveTextContent('1分');
  expect(container).toHaveTextContent('15 秒后自动重试');
});

it('treats UTC database records and zoned events as the same instant without changing the day twice',()=>{
  const iso='2026-12-26T00:00:15Z';
  calibrateBrowserClock(112000,0,0);
  expect(browserTimestamp('2026-12-26 00:00:15')).toBe(Date.parse(iso)-112000);
  expect(formatDisplayTimestamp('2026-12-26 00:00:15')).toBe(formatDisplayTimestamp('2026-12-26T08:00:15+08:00'));
});

it('keeps a whole second stable when the server reading is inside the browser request window',()=>{
  const at=Date.parse('2026-11-20T09:00:07.000Z');
  const before=formatDisplayTimestamp(at);
  calibrateBrowserClock(at,at+3,12);
  expect(formatDisplayTimestamp(at)).toBe(before);
});
