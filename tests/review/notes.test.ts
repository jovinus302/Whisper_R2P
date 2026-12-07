import { describe, expect, it } from 'vitest';
import {
  REVIEW_BLOCK,
  parseInsightEntries,
  parsePreReviewNote,
  parseSignalNote,
  removeBlock,
  renderInsightBlockContent,
  renderOutcomeBlockContent,
  renderPreReviewNote,
  renderSignalNote,
  setOutcomeBlock,
  updateSignalNoteText,
  upsertGeneratedNote,
  type InsightEntry,
  type PreReviewData,
} from '../../src/review';
import { findBlocks, parseFrontmatter } from '../../src/vault';
import { signal, signalNote } from './helpers';

const PATH = 'R2P/Intelligence/Review Signals/2026-11-30 1400 알파 리뷰 (리뷰 신호).md';

describe('signal note', () => {
  it('round-trips every field (render -> parse)', () => {
    const d = signalNote({
      signals: [
        signal(),
        signal({ id: 'rs-abc-2', speaker: null, role: 'unknown', kind: 'praise', scope: 'specific', quote: null, timestamp: null, verified: false }),
        signal({ id: 'rs-abc-3', speaker: '화자3', statement: '따옴표 "와" <!-- r2p:end review-signals --> 가 들어간 문장', quote: '확인 못 한 인용', verified: false, timestamp: null }),
      ],
    });
    const text = renderSignalNote(d);
    const p = parseSignalNote(PATH, text)!;
    expect(p.warnings).toEqual([]);
    expect(p.meeting).toBe(d.meeting);
    expect(p.project).toBe('알파');
    expect(p.date).toBe('2026-11-30');
    expect(p.title).toBe('알파 리뷰');
    expect(p.criteria).toEqual(d.criteria);
    expect(p.signals).toEqual(d.signals);
    expect(p.name).toBe('2026-11-30 1400 알파 리뷰 (리뷰 신호)');
    // a payload that looks like a marker cannot end the block early
    expect(findBlocks(text).map((b) => b.name)).toEqual([REVIEW_BLOCK.signals]);
    expect(text).toContain('[[박리뷰 (리뷰어)|박리뷰]] (리뷰어)');
    expect(text).toContain('[[리뷰 평가 기준#성공 지표|성공 지표]]');
    expect(text).toContain('원문에서 확인하지 못한 인용');
    expect(parseFrontmatter(text).data['signals']).toBe(3);
    expect(parseFrontmatter(text).data['general']).toBe(2);
  });

  it('an Unsorted meeting keeps the plain project name', () => {
    const p = parseSignalNote(PATH, renderSignalNote(signalNote({ project: 'Unsorted' })))!;
    expect(p.project).toBe('Unsorted');
  });

  it('update keeps text outside the block and changes only managed parts', () => {
    const text = renderSignalNote(signalNote()) + '\n## 내 메모\n직접 적은 내용\n';
    const next = updateSignalNoteText(text, signalNote({ project: '베타', signals: [signal({ statement: '바뀐 문장' })] }));
    expect(next).toContain('## 내 메모\n직접 적은 내용\n');
    const p = parseSignalNote(PATH, next)!;
    expect(p.project).toBe('베타');
    expect(p.signals.map((s) => s.statement)).toEqual(['바뀐 문장']);
  });

  it('is not parsed from other notes; broken entries become warnings', () => {
    expect(parseSignalNote(PATH, '---\ntype: meeting\n---\n# x\n')).toBeNull();
    const text = renderSignalNote(signalNote()).replace('<!-- r2p:entry {"id":"rs-abc-1"', '<!-- r2p:entry {"id":"rs-abc-1","statement":null');
    const p = parseSignalNote(PATH, text)!;
    expect(p.signals.length).toBe(1); // the later key wins in JSON: statement still present
    const broken = renderSignalNote(signalNote()).replace(/"statement":"[^"]*",/, '');
    expect(parseSignalNote(PATH, broken)!.signals).toEqual([]);
    expect(parseSignalNote(PATH, broken)!.warnings.length).toBe(1);
  });
});

describe('insight entries', () => {
  const entry = (source: string, over: Partial<InsightEntry> = {}): InsightEntry => ({
    id: `ri-${source.length}`,
    source,
    sourceTitle: '알파 리뷰',
    sourceProject: '알파',
    date: source.slice(0, 10),
    signalNote: `${source} (리뷰 신호)`,
    insights: [{ importance: 'high', title: '지표', signalIds: ['rs-abc-1'], otherReview: 'a', whyApplies: 'b', response: 'c' }],
    questions: ['지표는?'],
    model: 'adv',
    at: '2026-11-30T15:00:00',
    ...over,
  });

  it('round-trips and is ordered newest source first', () => {
    const a = entry('2026-11-01 1000 알파 리뷰');
    const b = entry('2026-11-20 1000 감마 리뷰', { id: 'ri-b', sourceProject: 'Unsorted', questions: [] });
    const content = renderInsightBlockContent([a, b]);
    const note = `---\ntype: review-radar\n---\n# x\n\n<!-- r2p:begin review-insights -->\n${content}\n<!-- r2p:end review-insights -->\n`;
    const parsed = parseInsightEntries(note);
    expect(parsed.map((e) => e.source)).toEqual([b.source, a.source]);
    expect(parsed[1]).toEqual(a);
    expect(parsed[0]).toEqual(b);
    expect(content).toContain('미분류');
    expect(content).toContain('**높음 · 지표**');
  });
});

describe('pre-review note', () => {
  const data: PreReviewData = {
    project: '베타',
    created: '2026-12-01T09:00:00',
    model: 'adv',
    overview: '준비가 덜 됐다',
    assessments: [{ criterion: '성공 지표', rating: 'weak', reason: '지표가 없다' }],
    risks: [{ id: 'r1', text: '지표 부재', criterion: '성공 지표' }],
    questions: [{ id: 'q1', question: '성공 지표는?', criterion: null, why: '알파에서 나왔다' }],
    preparation: ['지표 초안'],
  };

  it('round-trips and gets a comparison block appended and replaced', () => {
    const path = 'R2P/Intelligence/Pre-Reviews/베타 2026-12-01 사전 리뷰.md';
    const text = renderPreReviewNote(data, '2026-12-01');
    const p = parsePreReviewNote(path, text)!;
    expect(p.project).toBe('베타');
    expect(p.created).toBe(data.created);
    expect(p.assessments).toEqual(data.assessments);
    expect(p.risks).toEqual(data.risks);
    expect(p.questions).toEqual(data.questions);
    expect(p.preparation).toEqual(data.preparation);
    expect(p.outcome).toBeNull();
    expect(text).toContain('- [ ] 지표 초안');

    const sig = signal({ id: 'rs-x-1' });
    const outcome = { meeting: '2026-12-02 1000 베타 리뷰', meetingTitle: '베타 리뷰', signalNote: 's', at: '2026-12-02T12:00:00', summary: '절반 맞음', matched: [{ expectedId: 'q1', signalIds: ['rs-x-1'], note: '그대로 나옴' }], missed: ['r1'], unexpected: [] };
    const withOutcome = setOutcomeBlock(text, renderOutcomeBlockContent(outcome, data, [sig]));
    const p2 = parsePreReviewNote(path, withOutcome)!;
    expect(p2.outcome).toEqual(outcome);
    expect(withOutcome).toContain('## 실제 리뷰와 비교');
    expect(withOutcome).toContain('(r1) 지표 부재');
    const again = setOutcomeBlock(withOutcome, renderOutcomeBlockContent({ ...outcome, summary: '다시' }, data, [sig]));
    expect(findBlocks(again).map((b) => b.name)).toEqual([REVIEW_BLOCK.preReview, REVIEW_BLOCK.outcome]);
    expect(parsePreReviewNote(path, again)!.outcome!.summary).toBe('다시');
    // removing the comparison restores the original text
    expect(removeBlock(withOutcome, REVIEW_BLOCK.outcome)).toBe(text);
  });
});

describe('upsertGeneratedNote', () => {
  const o = {
    block: 'review-criteria',
    content: '### 기준\n정의',
    frontmatter: [
      ['type', 'review-criteria'],
      ['criteria', 1],
      ['updated', '2026-11-30T15:00:00'],
    ] as Array<[string, string | number]>,
    volatileKeys: ['updated'],
    title: '리뷰 평가 기준',
    intro: '소개',
  };

  it('creates, then writes nothing when only volatile keys differ, then replaces only the block', () => {
    const created = upsertGeneratedNote(null, o)!;
    expect(created).toContain('# 리뷰 평가 기준\n\n소개\n\n<!-- r2p:begin review-criteria -->');
    const edited = created + '\n내가 적은 메모\n';
    expect(upsertGeneratedNote(edited, { ...o, frontmatter: [...o.frontmatter.slice(0, 2), ['updated', '2026-12-01T00:00:00']] })).toBeNull();
    const next = upsertGeneratedNote(edited, { ...o, content: '### 새 기준', frontmatter: [o.frontmatter[0], ['criteria', 2], o.frontmatter[2]] })!;
    expect(next).toContain('내가 적은 메모');
    expect(next).toContain('### 새 기준');
    expect(parseFrontmatter(next).data['criteria']).toBe(2);
  });
});
