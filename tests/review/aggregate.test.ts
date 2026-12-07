import { describe, expect, it } from 'vitest';
import {
  aggregateCriteria,
  aggregateReviewers,
  renderCriteriaBlockContent,
  renderReviewerBlockContent,
} from '../../src/review';
import { signal, signalNote } from './helpers';

const m1 = signalNote({
  meeting: '2026-11-01 1000 알파 리뷰',
  criteria: [
    { name: '성공 지표', definition: '첫 정의' },
    { name: '데이터 품질', definition: '데이터가 검증되었는가' },
  ],
  signals: [
    signal({ id: 'rs-a-1' }),
    signal({ id: 'rs-a-2', speaker: '화자3', criterion: '데이터 품질', kind: 'question' }),
    signal({ id: 'rs-a-3', speaker: '김하늘', role: 'presenter', criterion: '데이터 품질' }),
  ],
});
const m2 = signalNote({
  meeting: '2026-11-20 1000 감마 리뷰',
  project: 'Unsorted',
  title: '감마 리뷰',
  criteria: [{ name: '성공지표', definition: '나중 정의' }],
  signals: [
    signal({ id: 'rs-b-1', criterion: '성공지표', kind: 'direction' }),
    signal({ id: 'rs-b-2', speaker: '화자3', criterion: '성공 지표' }),
    signal({ id: 'rs-b-3', speaker: '이리뷰', criterion: '성공 지표' }),
  ],
});

describe('aggregateCriteria', () => {
  it('merges by normalised name; the oldest note decides spelling and definition', () => {
    const stats = aggregateCriteria([m2, m1]);
    expect(stats.map((c) => [c.name, c.signals])).toEqual([
      ['성공 지표', 4],
      ['데이터 품질', 2],
    ]);
    const s = stats[0];
    expect(s.definition).toBe('첫 정의');
    expect(s.meetings).toEqual([m2.meeting, m1.meeting]);
    expect(s.reviewers).toEqual(['박리뷰', '이리뷰']);
    expect(s.unnamedReviewerSignals).toBe(1);
    expect(s.projects).toEqual(['알파', 'Unsorted']);
    expect(s.refs[0].meeting).toBe(m2.meeting);
    expect(s.lastDate).toBe('2026-11-20');
    // the presenter's point counts as a signal but not as a reviewer
    expect(stats[1].reviewers).toEqual([]);
    expect(stats[1].unnamedReviewerSignals).toBe(1);
  });

  it('is deterministic (input order does not matter) and empty for no notes', () => {
    expect(aggregateCriteria([m1, m2])).toEqual(aggregateCriteria([m2, m1]));
    expect(aggregateCriteria([])).toEqual([]);
    expect(renderCriteriaBlockContent([])).toBe('아직 쌓인 평가 기준이 없습니다.');
  });

  it('renders headings, counts, reviewer links and recent signal links', () => {
    const text = renderCriteriaBlockContent(aggregateCriteria([m1, m2]));
    expect(text).toContain('### 성공 지표\n첫 정의\n- 신호 4개 · 회의 2개 · 리뷰어: [[박리뷰 (리뷰어)|박리뷰]], [[이리뷰 (리뷰어)|이리뷰]], 이름 미지정 1건');
    expect(text).toContain('- 프로젝트: 알파, 미분류');
    expect(text).toContain('[[2026-11-20 1000 감마 리뷰 (리뷰 신호)|2026-11-20 감마 리뷰]]');
  });
});

describe('aggregateReviewers', () => {
  it('only named reviewers; generic labels of different meetings are never merged', () => {
    const r = aggregateReviewers([m1, m2]);
    expect(r.map((x) => [x.name, x.signals])).toEqual([
      ['박리뷰', 2],
      ['이리뷰', 1],
    ]);
    expect(r.some((x) => x.name === '화자3')).toBe(false);
    const park = r[0];
    expect(park.criteria).toEqual([{ name: '성공 지표', count: 2 }]);
    expect(park.kinds.concern).toBe(1);
    expect(park.kinds.direction).toBe(1);
    expect(park.meetings).toEqual([m2.meeting, m1.meeting]);
    const text = renderReviewerBlockContent(park);
    expect(text).toContain('- 신호 2개 · 회의 2개 · 최근 2026-11-20');
    expect(text).toContain('[[리뷰 평가 기준#성공 지표|성공 지표]] 2회');
    expect(renderReviewerBlockContent(null)).toContain('지금은 이 리뷰어의 리뷰 신호가 없습니다');
  });

  it('a renamed speaker shows up under the new name', () => {
    const renamed = { ...m1, signals: m1.signals.map((s) => (s.speaker === '화자3' ? { ...s, speaker: '최리뷰' } : s)) };
    expect(aggregateReviewers([renamed]).map((x) => x.name)).toEqual(['박리뷰', '최리뷰']);
  });
});
