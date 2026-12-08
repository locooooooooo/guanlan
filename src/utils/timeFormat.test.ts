import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatLocalClock, formatLocalDateTime, formatLocalStamp, localDay } from './timeFormat';

process.env.TZ = 'Asia/Shanghai';

const OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
};

function referenceParts(iso: string, timeZone?: string) {
  const bag: Record<string, string> = {};
  const formatter = new Intl.DateTimeFormat('en-GB', { ...OPTIONS, ...(timeZone ? { timeZone } : {}) });
  for (const part of formatter.formatToParts(new Date(iso))) {
    if (part.type !== 'literal') bag[part.type] = part.value;
  }
  return bag;
}

const SAMPLES = [
  ...Array.from({ length: 480 }, (_, i) => new Date(Date.UTC(2026, 0, 5, 14, 7) + i * 37 * 60000).toISOString()),
  '2026-03-08T23:30:00-05:00',
  '2026-03-08T23:30:00+05:30',
  '2026-01-01T00:00:00Z',
  '2026-12-31T23:59:59+08:00',
  '2026-06-15T08:05:00',
  '2026-06-15T08:05:00.123456Z',
  '0099-05-05T00:00:00Z',
  '0000-01-01T00:00:00Z',
  '-000001-01-01T00:00:00Z',
  '+010000-01-01T00:00:00Z',
];

describe('本地时刻格式化与 Intl 逐字一致', () => {
  it('测试进程确实运行在东八区，否则下面的跨日断言没有分辨力', () => {
    assert.equal(new Date('2026-01-01T00:00:00Z').getHours(), 8);
  });

  it('跨日的时刻落在本地日历日上，不是 UTC 日', () => {
    assert.equal(localDay('2026-01-01T00:30:00Z'), '2026-01-01');
    assert.equal(localDay('2026-01-01T20:30:00Z'), '2026-01-02');
    assert.equal(formatLocalStamp('2026-01-01T20:30:00Z'), '01-02 04:30');
    assert.equal(formatLocalClock('2026-01-01T20:30:00Z'), '04:30');
    assert.equal(formatLocalDateTime('2026-01-01T20:30:00Z'), '2026-01-02 04:30');
  });

  for (const timeZone of [undefined, 'America/New_York']) {
    it(`与 Intl 结果一致（timeZone=${timeZone ?? '本地'}）`, () => {
      for (const iso of SAMPLES) {
        const { year, month, day, hour, minute } = referenceParts(iso, timeZone);
        assert.equal(localDay(iso, timeZone), `${year}-${month}-${day}`, iso);
        assert.equal(formatLocalStamp(iso, timeZone), `${month}-${day} ${hour}:${minute}`, iso);
        assert.equal(formatLocalClock(iso, timeZone), `${hour}:${minute}`, iso);
        assert.equal(formatLocalDateTime(iso, timeZone), `${year}-${month}-${day} ${hour}:${minute}`, iso);
      }
    });
  }

  it('解析不了的字符串按原有口径回落', () => {
    assert.equal(localDay('not a timestamp'), 'not a time');
    assert.equal(formatLocalStamp('not a timestamp'), 'not a timestamp');
    assert.equal(formatLocalClock('not a timestamp'), '');
    assert.equal(formatLocalDateTime('not a timestamp'), 'not a timestamp');
    assert.equal(localDay(''), '');
    assert.equal(formatLocalStamp(''), '');
    assert.equal(formatLocalClock(''), '');
    assert.equal(formatLocalDateTime(''), '');
    assert.equal(localDay('2026-02-03'), '2026-02-03');
    assert.equal(formatLocalStamp('2026-02-03'), '02-03');
    assert.equal(formatLocalClock('2026-02-03'), '');
    assert.equal(formatLocalDateTime('2026-02-03'), '2026-02-03');
  });
});
