import { describe, expect, it } from 'vitest';
import {
  buildMeetingRow,
  dayParts,
  filterRows,
  formatAttendees,
  formatMeetingDate,
  groupByMonth,
  projectFacets,
  rowMetaLine,
  sortRows,
  type MeetingRow,
} from '../../src/ui/logic/meetingRows';
import { UNSORTED_PROJECT } from '../../src/vault';

const DIR = 'R2P/Meetings';
const file = (name: string, folder = `${DIR}/2026/11`) => ({ path: `${folder}/${name}.md`, basename: name, mtime: 1 });
const fm = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ type: 'meeting', ...over });
const row = (name: string, over: Record<string, unknown> = {}): MeetingRow => {
  const r = buildMeetingRow(file(name), fm(over), DIR);
  if (!r) throw new Error('row expected');
  return r;
};

describe('buildMeetingRow', () => {
  it('reads wikilinked project and attendees', () => {
    const r = row('2026-11-30 1400 주간회의', {
      title: ' 주간회의 ',
      project: '[[알파]]',
      attendees: ['[[참석자A]]', '참석자B', ''],
      date: '2026-11-30',
      start: '14:00',
      duration_min: 74,
      transcript: '[[2026-11-30 1400 주간회의 (transcript)]]',
      status: 'reviewed',
    });
    expect(r).toMatchObject({
      title: '주간회의',
      project: '알파',
      attendees: ['참석자A', '참석자B'],
      date: '2026-11-30',
      start: '14:00',
      durationMin: 74,
      hasTranscript: true,
      reviewed: true,
    });
    expect(r.sortKey).toBe('2026-11-30 14:00 2026-11-30 1400 주간회의');
  });

  it('keeps Unsorted, accepts a single-string attendee, tolerates missing fields', () => {
    const r = row('2026-11-29 0900 메모', { project: 'Unsorted', attendees: '[[참석자A]]', duration_min: 0 });
    expect(r.project).toBe(UNSORTED_PROJECT);
    expect(r.attendees).toEqual(['참석자A']);
    expect(r.durationMin).toBeNull();
    expect(r.title).toBe('2026-11-29 0900 메모');
    expect(r.hasTranscript).toBe(false);
    expect(r.reviewed).toBe(false);
  });

  it('takes the date from the basename and pads the start time', () => {
    const r = row('2026-10-05 0905 기획', { start: '9:05' });
    expect(r.date).toBe('2026-10-05');
    expect(r.start).toBe('09:05');
    expect(row('no date here').date).toBe('');
  });

  it('rejects non-meeting notes and paths outside the meetings dir', () => {
    expect(buildMeetingRow(file('a'), fm({ type: 'transcript' }), DIR)).toBeNull();
    expect(buildMeetingRow(file('a'), null, DIR)).toBeNull();
    expect(buildMeetingRow(file('a', 'Other/2026'), fm(), DIR)).toBeNull();
    expect(buildMeetingRow({ path: `${DIR}/a.txt`, basename: 'a', mtime: 1 }, fm(), DIR)).toBeNull();
  });
});

describe('sort, filter, facets, groups', () => {
  const rows = [
    row('2026-11-30 1400 알파 주간회의', { project: '[[알파]]', attendees: ['참석자A'], date: '2026-11-30', start: '14:00' }),
    row('2026-11-30 0900 베타 킥오프', { project: '[[베타]]', date: '2026-11-30', start: '09:00' }),
    row('2026-10-02 1000 메모', { date: '2026-10-02', start: '10:00' }),
    row('2026-09-01 1000 감마 점검', { project: 'Unsorted', date: '2026-09-01' }),
    row('날짜없음 회의', { project: '[[알파]]' }),
  ];

  it('sorts newest first', () => {
    const names = sortRows([rows[3], rows[1], rows[0], rows[2]]).map((r) => r.name);
    expect(names).toEqual([rows[0].name, rows[1].name, rows[2].name, rows[3].name]);
  });

  it('requires every query token, optionally against the summary line', () => {
    expect(filterRows(rows, { query: '알파 주간', project: null }).map((r) => r.name)).toEqual([rows[0].name]);
    expect(filterRows(rows, { query: '참석자a', project: null })).toHaveLength(1);
    expect(filterRows(rows, { query: '예산 승인', project: null })).toHaveLength(0);
    const summaryOf = (p: string) => (p === rows[1].path ? '예산 승인 완료' : null);
    expect(filterRows(rows, { query: '예산 승인', project: null }, summaryOf).map((r) => r.name)).toEqual([rows[1].name]);
  });

  it('filters by project: name, UNSORTED (also null) and all', () => {
    expect(filterRows(rows, { query: '', project: '알파' })).toHaveLength(2);
    expect(filterRows(rows, { query: '', project: UNSORTED_PROJECT }).map((r) => r.name)).toEqual([rows[2].name, rows[3].name]);
    expect(filterRows(rows, { query: '', project: null })).toHaveLength(5);
  });

  it('builds facets: all, projects by newest meeting, 미분류 last only when present', () => {
    expect(projectFacets(rows)).toEqual([
      { key: null, label: '전체', count: 5 },
      { key: '알파', label: '알파', count: 2 },
      { key: '베타', label: '베타', count: 1 },
      { key: UNSORTED_PROJECT, label: '미분류', count: 2 },
    ]);
    expect(projectFacets([rows[0]]).map((f) => f.label)).toEqual(['전체', '알파']);
  });

  it('groups by month with a 날짜 없음 group last', () => {
    const g = groupByMonth(sortRows(rows));
    expect(g.map((x) => x.label)).toEqual(['2026년 11월', '2026년 10월', '2026년 9월', '날짜 없음']);
    expect(g[0].rows).toHaveLength(2);
  });
});

describe('formatting', () => {
  it('formats attendees', () => {
    expect(formatAttendees([])).toBe('');
    expect(formatAttendees(['참석자A'])).toBe('참석자A');
    expect(formatAttendees(['참석자A', '참석자B'])).toBe('참석자A, 참석자B');
    expect(formatAttendees(['참석자A', '참석자B', '참석자C', '참석자D'])).toBe('참석자A, 참석자B 외 2명');
  });

  it('builds the meta line', () => {
    expect(rowMetaLine(row('x', { start: '14:00', duration_min: 65, attendees: ['참석자A', '참석자B', '참석자C'] }))).toBe(
      '14:00 · 1시간 5분 · 참석자A, 참석자B 외 1명',
    );
    expect(rowMetaLine(row('x', { duration_min: 60 }))).toBe('1시간');
    expect(rowMetaLine(row('x'))).toBe('');
  });

  it('formats dates', () => {
    expect(formatMeetingDate('2026-11-30', '14:00')).toBe('2026년 11월 30일 (월) 14:00');
    expect(formatMeetingDate('2026-11-30', null)).toBe('2026년 11월 30일 (월)');
    expect(formatMeetingDate('garbage', '14:00')).toBe('garbage');
    expect(dayParts('2026-11-30')).toEqual({ day: '30', weekday: '월' });
    expect(dayParts('x')).toEqual({ day: '?', weekday: '' });
  });
});
