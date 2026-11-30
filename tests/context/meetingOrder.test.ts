import { describe, expect, it } from 'vitest';
import { isLaterMeeting, latestMeetingName, meetingStamp } from '../../src/context/meetingOrder';

describe('meetingStamp', () => {
  it('reads date and HHmm from the note name, tolerating a wikilink', () => {
    expect(meetingStamp('2026-11-30 1400 주간회의')).toEqual({ date: '2026-11-30', time: '1400' });
    expect(meetingStamp('[[2026-11-30 1400 주간회의]]')).toEqual({ date: '2026-11-30', time: '1400' });
    expect(meetingStamp('2026-11-30 주간회의')).toEqual({ date: '2026-11-30', time: null });
    expect(meetingStamp('2026-11-30')).toEqual({ date: '2026-11-30', time: null });
    expect(meetingStamp('주간회의')).toBeNull();
    expect(meetingStamp(null)).toBeNull();
  });
});

describe('isLaterMeeting', () => {
  it('orders by date first', () => {
    expect(isLaterMeeting('2026-12-01 0900 a', '2026-11-30 1800 b')).toBe(true);
    expect(isLaterMeeting('2026-11-30 1800 b', '2026-12-01 0900 a')).toBe(false);
  });
  it('orders same-day meetings by HHmm', () => {
    expect(isLaterMeeting('2026-11-30 1600 a', '2026-11-30 1400 b')).toBe(true);
    expect(isLaterMeeting('2026-11-30 0900 a', '2026-11-30 1400 b')).toBe(false);
  });
  it('is not later than itself or an identical start', () => {
    expect(isLaterMeeting('2026-11-30 1400 a', '2026-11-30 1400 a')).toBe(false);
    expect(isLaterMeeting('2026-11-30 1400 a', '2026-11-30 1400 b')).toBe(false);
  });
  it('falls back to the date when a name has no time part', () => {
    expect(isLaterMeeting('2026-11-30 후속', '2026-11-30 1400 b')).toBe(false);
    expect(isLaterMeeting('2026-11-30 1600 a', '2026-11-30 회의')).toBe(false);
    expect(isLaterMeeting('2026-12-01 후속', '2026-11-30 1400 b')).toBe(true);
    expect(isLaterMeeting('2026-11-29 후속', '2026-11-30 1400 b')).toBe(false);
  });
  it('is false for unparseable names', () => {
    expect(isLaterMeeting('이름', '2026-11-30 1400 b')).toBe(false);
    expect(isLaterMeeting('2026-11-30 1400 b', null)).toBe(false);
  });
});

describe('latestMeetingName', () => {
  it('picks the latest by date and time and skips unparseable entries', () => {
    expect(latestMeetingName(['2026-11-30 1400 a', null, '2026-11-30 1600 b', '메모', '2026-11-29 2000 c'])).toBe('2026-11-30 1600 b');
    expect(latestMeetingName([null, '메모'])).toBeNull();
    expect(latestMeetingName([])).toBeNull();
  });
});
