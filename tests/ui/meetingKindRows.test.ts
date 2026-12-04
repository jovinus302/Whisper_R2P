import { describe, expect, it } from 'vitest';
import { DEFAULT_KINDS } from '../../src/kinds/model';
import { KIND_FILTER_UNSET, buildMeetingRow, filterRows, kindFacets, type MeetingRow } from '../../src/ui/logic/meetingRows';
import { kindOutcomeText } from '../../src/ui/logic/runView';

const DIR = 'R2P/Meetings';
const row = (name: string, over: Record<string, unknown> = {}): MeetingRow => {
  const r = buildMeetingRow({ path: `${DIR}/2026/11/${name}.md`, basename: name, mtime: 1 }, { type: 'meeting', ...over }, DIR);
  if (!r) throw new Error('row expected');
  return r;
};

const F = (f: { kind?: string | null; project?: string | null }) => ({ query: '', project: null, ...f });
const rows = [
  row('2026-11-30 1400 가', { meeting_kind: '팀장 리뷰', meeting_kind_auto: true, project: '알파' }),
  row('2026-11-29 1400 나', { meeting_kind: '내부회의', project: '베타' }),
  row('2026-11-28 1400 다', { project: '알파' }),
  row('2026-11-27 1400 라', { meeting_kind: '옛 유형' }),
  row('2026-11-26 1400 마', { meeting_kind: '미지정' }),
];

describe('meeting row kind', () => {
  it('reads the kind, the auto flag, and treats 미지정 as none', () => {
    expect(rows[0]).toMatchObject({ kind: '팀장 리뷰', kindAuto: true });
    expect(rows[1]).toMatchObject({ kind: '내부회의', kindAuto: false });
    expect(rows[2].kind).toBeNull();
    expect(rows[4].kind).toBeNull();
  });

  it('filters by kind, by 미지정 and combined with the project', () => {
    expect(filterRows(rows, F({ kind: '팀장 리뷰' })).map((r) => r.title)).toEqual(['2026-11-30 1400 가']);
    expect(filterRows(rows, F({ kind: KIND_FILTER_UNSET }))).toHaveLength(2);
    expect(filterRows(rows, F({ kind: '내부회의', project: '알파' }))).toHaveLength(0);
    expect(filterRows(rows, F({ kind: null }))).toHaveLength(5);
  });
});

describe('kindFacets', () => {
  it('lists 전체, the list in order with zero counts, orphans, and 미지정 when present', () => {
    const f = kindFacets(rows, DEFAULT_KINDS);
    expect(f.map((x) => x.label)).toEqual(['전체', '팀장 리뷰', '그룹장 리뷰', '파트장 리뷰', '내부회의', '옛 유형 (목록에 없음)', '미지정']);
    expect(f.map((x) => x.count)).toEqual([5, 1, 0, 0, 1, 1, 2]);
  });

  it('omits 미지정 when every meeting has a kind', () => {
    const f = kindFacets([rows[0]], DEFAULT_KINDS);
    expect(f.some((x) => x.label === '미지정')).toBe(false);
  });
});

describe('kindOutcomeText', () => {
  const d = (over: Record<string, unknown>) => ({ kind: '팀장 리뷰', method: 'rule', confidence: 'high', reason: '화자 ‘김가람 팀장’', matchedBy: null, ...over }) as never;
  it('describes each method', () => {
    expect(kindOutcomeText(null)).toBeNull();
    expect(kindOutcomeText(d({}))).toBe('유형: 팀장 리뷰 (자동 · 화자 ‘김가람 팀장’)');
    expect(kindOutcomeText(d({ method: 'llm' }))).toBe('유형: 팀장 리뷰 (자동 · AI 판단)');
    expect(kindOutcomeText(d({ method: 'manual' }))).toBe('유형: 팀장 리뷰 (직접 지정)');
    expect(kindOutcomeText(d({ method: 'kept' }))).toBe('유형: 팀장 리뷰 (직접 지정한 값 유지)');
    expect(kindOutcomeText(d({ method: 'none', kind: null }))).toBe('유형: 미지정 (판단 보류)');
  });
});
