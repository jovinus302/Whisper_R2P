import { describe, expect, it } from 'vitest';
import { addDays, compactDate, compactDateTime, daysBetween, formatHms, isIsoDate, localDate, localDateTime, parseHms, weekdayKo } from '../../src/vault/time';

describe('formatHms / parseHms', () => {
  it('formats edge cases', () => {
    expect(formatHms(0)).toBe('00:00:00');
    expect(formatHms(3599)).toBe('00:59:59');
    expect(formatHms(3725.9)).toBe('01:02:05');
    expect(formatHms(100 * 3600)).toBe('100:00:00');
    expect(formatHms(-5)).toBe('00:00:00');
    expect(formatHms(Number.NaN)).toBe('00:00:00');
  });
  it('parses three-part and two-part forms', () => {
    expect(parseHms('01:02:05')).toBe(3725);
    expect(parseHms('1:02:05')).toBe(3725);
    expect(parseHms('75:10')).toBe(75 * 60 + 10);
    expect(parseHms('100:00:00')).toBe(360000);
    expect(parseHms('00:60:00')).toBeNull();
    expect(parseHms('abc')).toBeNull();
  });
  it('round-trips', () => {
    for (const s of [0, 59, 60, 3599, 3600, 4452, 360000]) expect(parseHms(formatHms(s))).toBe(s);
  });
});

describe('dates', () => {
  it('validates ISO dates', () => {
    expect(isIsoDate('2026-11-30')).toBe(true);
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026-2-3')).toBe(false);
  });
  it('adds days across month and year ends', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
  it('computes daysBetween', () => {
    expect(daysBetween('2026-11-30', '2026-12-05')).toBe(5);
    expect(daysBetween('2026-12-05', '2026-11-30')).toBe(-5);
    expect(daysBetween('2026-03-01', '2026-03-31')).toBe(30);
  });
  it('formats local date/time', () => {
    const d = new Date(2026, 10, 30, 14, 5, 9);
    expect(localDate(d)).toBe('2026-11-30');
    expect(localDateTime(d)).toBe('2026-11-30T14:05:09');
    expect(compactDateTime(d)).toBe('20261130140509');
    expect(compactDate('2026-11-30')).toBe('20261130');
    expect(weekdayKo('2026-11-30')).toBe('월');
  });
});
