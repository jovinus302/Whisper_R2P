import { describe, expect, it } from 'vitest';
import { detectMinutesDate, detectMinutesTitle, minutesFallbackTitle, parseRoleMap, redoLabel } from '../../src/ui/logic/minutesForm';
import { MINUTES_FIXTURE } from '../llm/fixtures';

const NOW = new Date(2026, 5, 1);

describe('detectMinutesTitle / date', () => {
  it('reads title and date of the fixture (greeting skipped, 회의록 removed)', () => {
    expect(detectMinutesTitle(MINUTES_FIXTURE)).toBe('도서관 좌석 예약 앱 과제 PM·CTO 리뷰');
    expect(detectMinutesDate(MINUTES_FIXTURE, NOW)).toEqual({ date: '2026-03-05', time: null });
  });
  it('title from a 제목 line; fallback title', () => {
    expect(detectMinutesTitle('제목: 주간 점검 회의록\n내용')).toBe('주간 점검');
    expect(detectMinutesTitle('그냥 글')).toBeNull();
    expect(minutesFallbackTitle('')).toBe('가져온 회의록');
  });
  it('date forms', () => {
    expect(detectMinutesDate('일시: 2026-03-05', NOW)).toEqual({ date: '2026-03-05', time: null });
    expect(detectMinutesDate('일시: 2026.3.5.', NOW)?.date).toBe('2026-03-05');
    expect(detectMinutesDate('일시: 2026년 3월 5일 14:30', NOW)).toEqual({ date: '2026-03-05', time: '14:30' });
    expect(detectMinutesDate('일시: 3월 5일 오후 2시 30분', NOW)).toEqual({ date: '2026-03-05', time: '14:30' });
    expect(detectMinutesDate('내용만 있음', NOW)).toBeNull();
    expect(detectMinutesDate('일시: 2026.02.31', NOW)).toBeNull();
  });
});

describe('parseRoleMap / redoLabel', () => {
  it('parses pairs split by commas or lines', () => {
    expect(parseRoleMap('PM=한새봄 파트장, CTO = 서지호 상무\nVP: 오하늘')).toEqual({ PM: '한새봄 파트장', CTO: '서지호 상무', VP: '오하늘' });
    expect(parseRoleMap('')).toEqual({});
    expect(parseRoleMap('깨진입력')).toEqual({});
  });
  it('labels', () => {
    const at = '2026-03-05T10:00:00';
    expect(redoLabel({ frontmatter: {}, canonical: null })).toBe('요약 다시 만들기');
    expect(redoLabel({ frontmatter: { sourceKind: 'minutes' }, canonical: { origin: { kind: 'pipeline', mode: 'verbatim' } } })).toBe('구조화하기');
    expect(redoLabel({ frontmatter: { sourceKind: 'minutes' }, canonical: { origin: { kind: 'pipeline' } } })).toBe('회의록 다시 정리');
    void at;
  });
});
