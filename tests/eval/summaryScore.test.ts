import { describe, expect, it } from 'vitest';
import {
  JUDGE_SCHEMA,
  aggregateRuns,
  buildJudgeUser,
  parseJudgeJson,
  reconcileJudge,
  sameTerm,
  termKey,
  runMetrics,
  scoreSummaryDeterministic,
  spelledNumbers,
  stat,
  summaryTexts,
  unsupportedDates,
  unsupportedNumbers,
  unsupportedTerms,
  type ScoreSource,
} from '../../src/eval/summaryScore';
import { makeSummary } from '../vault/fixtures';
import { newAction } from '../../src/vault';

const SRC: ScoreSource = {
  transcript:
    '[00:01] 화자1: 이번 주 금요일까지 견적서를 보내겠습니다. 비용은 300만원 정도예요.\n' +
    '[00:20] 화자2: 세 명이 참여하고 Alpha 서비스는 12월 5일에 열립니다. 몰라 프로젝트도 있어요.',
  glossary: ['Gamma API: 외부 연동'],
  attendees: ['홍길동'],
  meetingDate: '2026-11-30',
};

describe('unsupportedDates', () => {
  it('accepts expressions spoken in the transcript and flags unspoken ones', () => {
    expect(unsupportedDates('이번 주 금요일까지 발송', SRC)).toEqual([]);
    expect(unsupportedDates('12월 5일에 개최', SRC)).toEqual([]);
    expect(unsupportedDates('다음 달 말에 마감', SRC)).toContain('다음 달');
    expect(unsupportedDates('3월 9일까지 완료', SRC)).toEqual(['3월 9일']);
  });

  it('checks ISO dates against explicit dates, weekdays and the meeting date', () => {
    expect(unsupportedDates('2026-12-05', SRC)).toEqual([]); // spoken as 12월 5일
    expect(unsupportedDates('2026-12-04', SRC)).toEqual([]); // a Friday within two weeks, 금요일 is spoken
    expect(unsupportedDates('2026-11-30', SRC)).toEqual([]); // meeting date
    expect(unsupportedDates('2026-12-09', SRC)).toEqual(['2026-12-09']); // a Wednesday, never mentioned
    expect(unsupportedDates('2027-03-09', SRC)).toEqual(['2027-03-09']);
  });

  it('accepts a day spelled out in words in the transcript', () => {
    const src = { ...SRC, transcript: '회의는 십오일에 합니다' };
    expect(unsupportedDates('15일에 회의', src)).toEqual([]);
    expect(unsupportedDates('16일에 회의', src)).toEqual(['16일']);
    expect(unsupportedDates('7일에 회의', { ...SRC, transcript: '7, 8 중에 하죠' })).toEqual([]);
  });

  it('does not treat durations as dates', () => {
    expect(unsupportedDates('3일간 진행', SRC)).toEqual([]);
  });
});

describe('unsupportedNumbers', () => {
  it('accepts digits and spelled-out numbers from the source', () => {
    expect(unsupportedNumbers('비용 300만원', SRC)).toEqual([]);
    expect(unsupportedNumbers('3명 참여', SRC)).toEqual([]);
  });

  it('flags numbers that appear nowhere and ignores timestamps and speaker labels', () => {
    expect(unsupportedNumbers('예산 450만원, 화자2, 12:30', SRC)).toEqual(['450']);
    expect(unsupportedNumbers('7개 항목', SRC)).toEqual(['7']);
  });

  it('parses spelled numbers', () => {
    const n = spelledNumbers('세 명, 스무 개, 이십오 건, 백이십 명, 한 번');
    for (const v of [3, 20, 25, 120, 1]) expect(n.has(v)).toBe(true);
  });
});

describe('unsupportedTerms', () => {
  it('flags Latin terms absent from transcript, glossary and attendees', () => {
    expect(unsupportedTerms('Alpha 서비스와 Gamma API', SRC)).toEqual([]);
    expect(unsupportedTerms('Alphas, gamma-api 연동', SRC)).toEqual([]);
    expect(unsupportedTerms('Delta 모듈 도입', SRC)).toEqual(['Delta']);
  });

  it('ignores single letters', () => {
    expect(unsupportedTerms('A 안', SRC)).toEqual([]);
  });
});

describe('scoreSummaryDeterministic', () => {
  it('counts unsupported items, flag markers, inferred owners and corrections', () => {
    const s = makeSummary({
      summary: ['Delta 도입을 논의했다. 서비스(표기 불확실)는 12월 5일 개최.'],
      decisions: [],
      topics: [],
      openQuestions: [],
      corrections: [{ heard: 'a', corrected: 'b', basis: 'c' }],
      actionItems: [
        newAction({ task: '견적서 발송', owner: '홍길동', due: '2026-12-04' }),
        newAction({ task: '확인', owner: '박없음', ownerInferred: true, due: '2026-12-31' }),
      ],
    });
    const d = scoreSummaryDeterministic(s, SRC);
    expect(d.counts.term).toBe(1);
    expect(d.counts.owner).toBe(1);
    expect(d.counts.date).toBe(1);
    expect(d.counts.total).toBe(3);
    expect(d.flagMarkers).toBe(1);
    expect(d.inferredOwners).toBe(1);
    expect(d.corrections).toBe(1);
  });

  it('collects every summary text field with labels', () => {
    const labels = summaryTexts(makeSummary()).map((t) => t.label);
    expect(labels).toContain('summary#1');
    expect(labels).toContain('topic#1.point#1');
    expect(labels).toContain('action#2');
  });
});

describe('judge helpers', () => {
  const good = {
    silent_corrections: [{ summary_term: 'x', transcript_term: 'y', status: 'silent' }],
    invented: [
      { kind: 'date', text: 'd', reason: 'r' },
      { kind: 'fact', text: 'f', reason: 'r' },
    ],
    flagged_uncertainties: [{ term: 't', where: 'w' }],
    licensed_normalizations: [],
    mishearing_outcomes: [{ transcript_term: 'a', reference_term: 'b', outcome: 'flagged' }],
  };

  it('parses a valid reply and rejects a malformed one', () => {
    const j = parseJudgeJson(good);
    expect(j.silentCorrections[0]).toEqual({ summaryTerm: 'x', transcriptTerm: 'y', status: 'silent' });
    expect(j.mishearings[0].outcome).toBe('flagged');
    expect(() => parseJudgeJson({ ...good, invented: [{ kind: 'bogus', text: '', reason: '' }] })).toThrow(/schema/);
    expect(() => parseJudgeJson({})).toThrow();
  });

  it('builds a judge prompt with every input block', () => {
    const p = buildJudgeUser({ transcript: 'T', summaryText: 'S', glossary: ['g1'], attendees: [], meetingDate: '2026-11-30' });
    expect(p).toContain('<glossary>g1</glossary>');
    expect(p).toContain('<attendees>(none)</attendees>');
    expect(p).toContain('<reference_transcript>\n(none)\n</reference_transcript>');
    expect(p).toContain('<summary>\nS\n</summary>');
  });

  it('judge schema is strict-compatible', () => {
    expect(JUDGE_SCHEMA.additionalProperties).toBe(false);
  });
});

describe('aggregation', () => {
  it('computes mean/min/max and per-run metrics', () => {
    expect(stat([1, 2, 6])).toEqual({ mean: 3, min: 1, max: 6 });
    expect(stat([])).toEqual({ mean: 0, min: 0, max: 0 });
    const s = makeSummary();
    const d = scoreSummaryDeterministic(s, SRC);
    const j = parseJudgeJson({
      silent_corrections: [
        { summary_term: 'x', transcript_term: 'y', status: 'silent' },
        { summary_term: 'p', transcript_term: 'q', status: 'disclosed_only' },
      ],
      invented: [{ kind: 'owner', text: 'o', reason: 'r' }],
      flagged_uncertainties: [],
      licensed_normalizations: [],
      mishearing_outcomes: [{ transcript_term: 'a', reference_term: 'b', outcome: 'rewritten_other' }],
    });
    const m1 = runMetrics(d, j, s);
    const m2 = runMetrics(d, null, s);
    expect(m1.silentCorrections).toBe(1);
    expect(m1.disclosedOnly).toBe(1);
    expect(m1.inventedOwners).toBe(1);
    expect(m1.mishearingsRewrittenOther).toBe(1);
    expect(m2.silentCorrections).toBe(0);
    const agg = aggregateRuns([m1, m2]);
    expect(agg.silentCorrections).toEqual({ mean: 0.5, min: 0, max: 1 });
    expect(aggregateRuns([])).toEqual({});
  });
});

describe('reconcileJudge', () => {
  const judge = parseJudgeJson({
    silent_corrections: [
      { summary_term: '오렌지서버', transcript_term: '오렌지서버는', status: 'silent' },
      { summary_term: 'PoC', transcript_term: 'proof of concept', status: 'silent' },
    ],
    invented: [],
    flagged_uncertainties: [],
    licensed_normalizations: [],
    mishearing_outcomes: [
      { transcript_term: '피어디비', reference_term: 'PearDB', outcome: 'rewritten_other' },
      { transcript_term: '귤팀', reference_term: '감팀', outcome: 'kept_unflagged' },
      { transcript_term: '사과모듈', reference_term: '배모듈', outcome: 'kept_unflagged' },
      { transcript_term: '포도서비스/포도 서비스', reference_term: '포도', outcome: 'rewritten_other' },
      { transcript_term: '수박앱', reference_term: '참외앱', outcome: 'rewritten_other' },
      { transcript_term: '딸기', reference_term: '산딸기', outcome: 'absent' },
    ],
  });
  const body = '오렌지서버가 PoC 단계다. 피어디비를 쓴다. 귤팀(표기 불확실)이 맡는다. 사과모듈은 별도다. 참외앱을 만든다.';

  it('drops particle-only differences from silent corrections but keeps real rewrites', () => {
    const r = reconcileJudge(judge, body);
    expect(r.silentCorrections.map((c) => c.summaryTerm)).toEqual(['PoC']);
  });

  it('re-derives mishearing outcomes from the summary text', () => {
    const o = Object.fromEntries(reconcileJudge(judge, body).mishearings.map((m) => [m.transcriptTerm, m.outcome]));
    expect(o['피어디비']).toBe('kept_unflagged');
    expect(o['귤팀']).toBe('flagged');
    expect(o['사과모듈']).toBe('kept_unflagged');
    expect(o['수박앱']).toBe('rewritten_to_reference');
    expect(o['딸기']).toBe('absent');
    expect(o['포도서비스/포도 서비스']).toBe('rewritten_other');
  });

  it('sameTerm ignores spacing, case, punctuation and one trailing particle only', () => {
    expect(sameTerm('Alpha DB를', 'alphadb')).toBe(true);
    expect(sameTerm('"오렌지 서버"', '오렌지서버')).toBe(true);
    expect(sameTerm('젠유이는', '젠유이')).toBe(true);
    expect(sameTerm('젠유이', '젠유니')).toBe(false);
    expect(sameTerm('PoC', 'proof of concept')).toBe(false);
    expect(termKey('A b-C')).toBe('abc');
  });
});
