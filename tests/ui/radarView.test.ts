import { describe, expect, it } from 'vitest';
import type { ReviewBackfillItem } from '../../src/app/review';
import type { CriterionStat } from '../../src/review/aggregate';
import type { Insight, InsightEntry, ParsedPreReview } from '../../src/review/model';
import {
  backfillCostText,
  backfillDefaults,
  collectQuestions,
  criterionLine,
  groupInsights,
  insightCountText,
  preReviewLine,
} from '../../src/ui/logic/radarView';

const insight = (o: Partial<Insight>): Insight => ({
  importance: 'medium',
  title: '제목',
  signalIds: ['rs-a-1'],
  otherReview: '다른 리뷰의 지적',
  whyApplies: '적용 이유',
  response: '대응',
  ...o,
});

const entry = (source: string, insights: Insight[], questions: string[] = [], sourceProject = '알파'): InsightEntry => ({
  id: `ri-${source.length}`,
  source,
  sourceTitle: source.slice(16),
  sourceProject,
  date: source.slice(0, 10),
  signalNote: `${source} (리뷰 신호)`,
  insights,
  questions,
  model: 'm',
  at: '2026-11-30T10:00:00',
});

describe('radar view logic', () => {
  it('groups insights high -> low, newest source first, empty groups left out, Unsorted labelled', () => {
    const old = entry('2026-11-01 1000 옛 리뷰', [insight({ importance: 'high', title: 'old-high' })]);
    const recent = entry('2026-11-20 1000 새 리뷰', [insight({ importance: 'low', title: 'new-low' }), insight({ importance: 'high', title: 'new-high' })], [], 'Unsorted');
    const g = groupInsights([old, recent]);
    expect(g.map((x) => [x.importance, x.rows.map((r) => r.title)])).toEqual([
      ['high', ['new-high', 'old-high']],
      ['low', ['new-low']],
    ]);
    expect(g[0].label).toBe('높음');
    expect(g[0].rows[0].sourceProject).toBe('미분류');
    expect(g[0].rows[1].sourceProject).toBe('알파');
    expect(groupInsights([])).toEqual([]);
  });

  it('collects questions newest first, de-duplicated, capped', () => {
    const a = entry('2026-11-01 1000 a', [], ['지표는 무엇인가요?', '데모는?']);
    const b = entry('2026-11-20 1000 b', [], ['지표는 무엇인가요 ?', '일정은?']);
    expect(collectQuestions([a, b]).map((q) => q.text)).toEqual(['지표는 무엇인가요 ?', '일정은?', '데모는?']);
    expect(collectQuestions([a, b], 2).length).toBe(2);
    expect(collectQuestions([])).toEqual([]);
  });

  it('count text, pre-review line and criterion line', () => {
    expect(insightCountText([])).toContain('아직');
    expect(insightCountText([entry('2026-11-01 1000 a', [])])).toContain('아직');
    expect(insightCountText([entry('2026-11-01 1000 a', [insight({}), insight({})]), entry('2026-11-02 1000 b', [insight({})])])).toBe('다른 리뷰 2건에서 3개의 시사점');
    expect(preReviewLine(null)).toBeNull();
    const pre: ParsedPreReview = {
      path: 'p.md',
      name: 'p',
      project: '베타',
      created: '2026-12-01T09:00:00',
      model: 'm',
      overview: '',
      assessments: [],
      risks: [],
      questions: [],
      preparation: [],
      outcome: null,
    };
    expect(preReviewLine(pre)).toBe('최근 사전 리뷰 2026-12-01');
    const compared = { ...pre, outcome: { meeting: 'x', meetingTitle: 'x', signalNote: 'y', at: '2026-12-02T00:00:00', summary: '', matched: [{ expectedId: 'q1', signalIds: ['s'], note: '' }], missed: ['q2', 'r1'], unexpected: [] } };
    expect(preReviewLine(compared as ParsedPreReview)).toBe('최근 사전 리뷰 2026-12-01 · 실제 리뷰와 비교함 (맞힘 1, 놓침 2, 예상 밖 0)');
    const c = { signals: 5, meetings: ['a', 'b'], reviewers: ['가', '나', '다', '라'] } as unknown as CriterionStat;
    expect(criterionLine(c)).toBe('신호 5 · 회의 2 · 가, 나, 다 외');
    expect(criterionLine({ ...c, reviewers: [] })).toBe('신호 5 · 회의 2');
  });

  it('backfill: defaults to meetings with a summary and no signal note; cost text', () => {
    const item = (path: string, hasSignals: boolean, skip: string | null): ReviewBackfillItem => ({ path, name: path, title: path, date: '2026-11-01', project: '알파', hasSignals, skip });
    expect([...backfillDefaults([item('a', false, null), item('b', true, null), item('c', false, '정리본이 없는 회의입니다')])]).toEqual(['a']);
    expect(backfillCostText(0, 2)).toBe('고른 회의가 없습니다.');
    expect(backfillCostText(3, 0)).toBe('회의 3개 · 모델 호출 3회');
    expect(backfillCostText(3, 2)).toContain('최대 2회');
  });
});
