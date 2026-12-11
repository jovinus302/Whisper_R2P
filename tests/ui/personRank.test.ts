import { describe, expect, it } from 'vitest';
import { PERSON_RANK, flattenRanked, menuGroups, newSpeakerLabel, personUsage, rankPeople, usageFromRows, type RankMeeting } from '../../src/ui/logic/personRank';
import { buildMeetingRow } from '../../src/ui/logic/meetingRows';

const NOW = new Date(2026, 11, 10, 12, 0, 0);
const m = (path: string, date: string, project: string | null, people: string[]): RankMeeting => ({ path, date, project, people });

describe('personUsage', () => {
  it('counts a meeting once per person, recent ones double, same project double again', () => {
    const u = personUsage(
      [
        m('a', '2026-12-01', '알파', ['김하늘', '이바다', '김하늘']), // recent (x2) + same project (x2) = 4
        m('b', '2026-01-01', '베타', ['이바다']), // old, other project = 1
        m('c', '2026-11-20', null, ['김하늘']), // recent = 2
      ],
      { now: NOW, project: '알파' },
    );
    expect(u.get('김하늘')?.score).toBe(4 + 2);
    expect(u.get('이바다')?.score).toBe(4 + 1);
  });

  it('skips the current meeting, unnamed labels and blank names; ignores the project when Unsorted', () => {
    const u = personUsage([m('cur', '2026-12-01', '알파', ['김하늘']), m('x', '2026-01-01', 'Unsorted', ['화자 1', ' ', '이준'])], {
      now: NOW,
      project: 'Unsorted',
      excludePath: 'cur',
    });
    expect([...u.keys()]).toEqual(['이준']);
    expect(u.get('이준')?.score).toBe(1);
  });

  it('uses the constants (recent window edge)', () => {
    const edge = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - PERSON_RANK.recentDays);
    const iso = `${edge.getFullYear()}-${String(edge.getMonth() + 1).padStart(2, '0')}-${String(edge.getDate()).padStart(2, '0')}`;
    const u = personUsage([m('a', iso, null, ['가']), m('b', '2000-01-01', null, ['나'])], { now: NOW, project: null });
    expect(u.get('가')?.score).toBe(PERSON_RANK.recentFactor);
    expect(u.get('나')?.score).toBe(1);
  });
});

describe('rankPeople', () => {
  const usage = personUsage(
    [
      m('1', '2026-12-05', '알파', ['다은', '라온']),
      m('2', '2026-12-04', '알파', ['다은']),
      m('3', '2025-01-01', '베타', ['마루', '바다']),
      m('4', '2025-01-02', '베타', ['마루', '바다']),
    ],
    { now: NOW, project: '알파' },
  );

  it('in-meeting first (by score), then frequent by score, then the rest alphabetical', () => {
    const r = rankPeople({ inMeeting: ['사랑', '라온', '다은'], people: ['가나', '마루', '바다', '다은', '라온', '아침'], usage });
    expect(r.inMeeting).toEqual(['다은', '라온', '사랑']);
    // 마루 = 바다 = 2 (old meetings, no boost): tie -> alphabetical
    expect(r.frequent).toEqual(['마루', '바다']);
    expect(r.rest).toEqual(['가나', '아침']);
    expect(flattenRanked(r)).toEqual(['다은', '라온', '사랑', '마루', '바다', '가나', '아침']);
  });

  it('recency and project boost lift a person above a more frequent one', () => {
    const u = personUsage(
      [m('1', '2000-01-01', null, ['옛날']), m('2', '2000-01-02', null, ['옛날']), m('3', '2000-01-03', null, ['옛날']), m('4', '2026-12-09', '알파', ['최근'])],
      { now: NOW, project: '알파' },
    );
    expect(rankPeople({ inMeeting: [], people: ['옛날', '최근'], usage: u }).frequent).toEqual(['최근', '옛날']);
  });

  it('keeps the given order for equal scores in the meeting; drops labels and excluded; people without a note still count', () => {
    const r = rankPeople({ inMeeting: ['화자 2', '하나', '두리'], people: [], usage, exclude: ['다은'] });
    expect(r.inMeeting).toEqual(['하나', '두리']);
    expect(r.frequent).toEqual(['라온', '마루', '바다']);
    expect(r.rest).toEqual([]);
  });

  it('dedupes case-insensitively', () => {
    const r = rankPeople({ inMeeting: ['Alice'], people: ['alice', 'Bob', 'bob'], usage: new Map() });
    expect(flattenRanked(r)).toEqual(['Alice', 'Bob']);
  });

  it('is not affected by a filter: the full list stays complete', () => {
    const r = rankPeople({ inMeeting: ['사랑'], people: ['가나', '마루'], usage });
    const all = flattenRanked(r);
    expect(all.filter((n) => n.includes('마'))).toEqual(['마루']);
    expect(all).toHaveLength(new Set(all).size);
    expect(all).toEqual(expect.arrayContaining(['사랑', '가나', '마루', '다은', '라온', '바다']));
  });
});

describe('menuGroups', () => {
  const r = { inMeeting: ['가', '나'], frequent: ['다', '라'], rest: ['마'] };
  it('sections in order, capped in total, empty sections dropped', () => {
    expect(menuGroups(r, { max: 10 })).toEqual([
      { title: '이 회의', names: ['가', '나'] },
      { title: '자주', names: ['다', '라'] },
      { title: '전체', names: ['마'] },
    ]);
    expect(menuGroups(r, { max: 3 })).toEqual([
      { title: '이 회의', names: ['가', '나'] },
      { title: '자주', names: ['다'] },
    ]);
    expect(menuGroups({ inMeeting: [], frequent: [], rest: ['마'] }, { max: 5 })).toEqual([{ title: '전체', names: ['마'] }]);
  });
  it('puts the given names first in the first section without duplicates', () => {
    expect(menuGroups(r, { first: ['화자 2', '나'], max: 10 })[0].names).toEqual(['화자 2', '나', '가']);
  });
});

describe('newSpeakerLabel', () => {
  it('continues the numbering and the spelling of the existing labels', () => {
    expect(newSpeakerLabel(['화자 1', '김하늘', '화자 2'])).toBe('화자 3');
    expect(newSpeakerLabel(['화자1', '화자4'])).toBe('화자5');
    expect(newSpeakerLabel(['김하늘'])).toBe('화자 1');
  });
});

describe('usageFromRows', () => {
  it('does not count the attendees of a meeting whose attendee list is a guess', () => {
    const mk = (name: string, over: Record<string, unknown>) => {
      const r = buildMeetingRow({ path: `R/M/${name}.md`, basename: name, mtime: 1 }, { type: 'meeting', date: '2026-12-01', ...over }, 'R/M');
      if (!r) throw new Error('row expected');
      return r;
    };
    const rows = [
      mk('2026-12-01 a', { attendees: ['[[참석자A]]'], attendees_inferred: true }),
      mk('2026-12-01 b', { attendees: ['[[참석자B]]'] }),
    ];
    const u = usageFromRows(rows, { now: NOW, project: null, excludePath: 'x' });
    expect([...u.values()].map((v) => v.name)).toEqual(['참석자B']);
  });
});
