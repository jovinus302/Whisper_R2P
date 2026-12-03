import { describe, expect, it } from 'vitest';
import { cleanMeetingTitle, MAX_TITLE_CHARS } from '../../src/llm/meetingTitle';

describe('cleanMeetingTitle', () => {
  it('keeps ordinary words that start with a time unit', () => {
    expect(cleanMeetingTitle('3시간 워크숍')).toBe('3시간 워크숍');
    expect(cleanMeetingTitle('2시안 검토')).toBe('2시안 검토');
    expect(cleanMeetingTitle('10시즌 기획')).toBe('10시즌 기획');
    expect(cleanMeetingTitle('오후 2시 30분 예산 검토')).toBe('예산 검토');
  });

  it('strips quotes, brackets and a title label', () => {
    expect(cleanMeetingTitle('"결제 모듈 장애 회고"')).toBe('결제 모듈 장애 회고');
    expect(cleanMeetingTitle('「예산 검토」')).toBe('예산 검토');
    expect(cleanMeetingTitle('[프로젝트 알파 킥오프]')).toBe('프로젝트 알파 킥오프');
    expect(cleanMeetingTitle('제목: 출시 일정 점검')).toBe('출시 일정 점검');
    expect(cleanMeetingTitle('Title: "Launch plan"')).toBe('Launch plan');
  });

  it('removes dates, times and weekdays', () => {
    expect(cleanMeetingTitle('2026-12-03 예산 검토')).toBe('예산 검토');
    expect(cleanMeetingTitle('12월 3일 예산 검토')).toBe('예산 검토');
    expect(cleanMeetingTitle('오후 2시 예산 검토')).toBe('예산 검토');
    expect(cleanMeetingTitle('예산 검토 14:00')).toBe('예산 검토');
    expect(cleanMeetingTitle('예산 검토 (수요일)')).toBe('예산 검토');
  });

  it('replaces file-system and wikilink hostile characters', () => {
    expect(cleanMeetingTitle('A/B 테스트: 결과 #1 [초안] | 검토')).toBe('A B 테스트 결과 1 초안 검토');
  });

  it('cuts to 30 code points, at a space when one is close', () => {
    const long = '가'.repeat(45);
    expect(Array.from(cleanMeetingTitle(long) as string)).toHaveLength(MAX_TITLE_CHARS);
    const spaced = `${'가'.repeat(24)} ${'나'.repeat(20)}`;
    expect(cleanMeetingTitle(spaced)).toBe('가'.repeat(24));
  });

  it('returns null for generic, empty, too short and non-string values', () => {
    for (const bad of ['회의', ' 미팅 ', '"회의록"', '', '123', '가', 5, null, undefined, {}]) {
      expect(cleanMeetingTitle(bad)).toBeNull();
    }
  });

  it('keeps a normal title', () => {
    expect(cleanMeetingTitle('3분기 예산 검토')).toBe('3분기 예산 검토');
  });
});
