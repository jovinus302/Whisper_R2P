import { describe, expect, it } from 'vitest';
import { dateFromFileName, startTimeFromFile } from '../../src/ui/logic/recordingMeta';

const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime();

describe('dateFromFileName', () => {
  it('reads common patterns (local time)', () => {
    expect(dateFromFileName('20251130_143005.m4a')?.getTime()).toBe(at(2025, 11, 30, 14, 30));
    expect(dateFromFileName('2025-11-30 14.30.05 회의.m4a')?.getTime()).toBe(at(2025, 11, 30, 14, 30));
    expect(dateFromFileName('녹음 2025_11_30_14_30.m4a')?.getTime()).toBe(at(2025, 11, 30, 14, 30));
  });
  it('rejects invalid or absent dates', () => {
    expect(dateFromFileName('20251330_143005.m4a')).toBeNull();
    expect(dateFromFileName('20250231_1430.m4a')).toBeNull();
    expect(dateFromFileName('회의.m4a')).toBeNull();
  });
});

describe('startTimeFromFile', () => {
  it('a file name date wins', () => {
    expect(startTimeFromFile('20251130_0900.m4a', at(2025, 12, 1, 0, 0), 600).getTime()).toBe(at(2025, 11, 30, 9, 0));
  });
  it('lastModified is the END of the recording: subtract the duration, rounded to the minute', () => {
    expect(startTimeFromFile('녹음.m4a', at(2025, 11, 30, 15, 0), 3600).getTime()).toBe(at(2025, 11, 30, 14, 0));
    expect(startTimeFromFile('녹음.m4a', at(2025, 11, 30, 15, 0) + 20_000, 3600 + 10).getTime()).toBe(at(2025, 11, 30, 14, 0));
  });
  it('without a duration uses lastModified', () => {
    expect(startTimeFromFile('녹음.m4a', at(2025, 11, 30, 15, 0), null).getTime()).toBe(at(2025, 11, 30, 15, 0));
  });
});
