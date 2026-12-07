import { describe, expect, it } from 'vitest';
import {
  LIMITS,
  resolveCriterion,
  signalId,
  validateExtraction,
  validateInsights,
  validateOutcome,
  validatePreReview,
  type ExtractJson,
} from '../../src/review';
import { extraction, rawSignal, reviewTranscript } from './helpers';

const MEETING = '2026-11-30 1400 알파 리뷰';
const ctx = (over: Partial<Parameters<typeof validateExtraction>[1]> = {}) => ({
  meetingNote: MEETING,
  transcript: reviewTranscript(),
  summaryText: '## 요약\n- 알파 데모와 지표 논의',
  knownCriteria: [{ name: '데이터 품질', definition: '기존 정의' }],
  ...over,
});

describe('validateExtraction', () => {
  it('keeps valid signals with stable ids, roles from the speaker list and verified quotes with the utterance time', () => {
    const v = validateExtraction(extraction() as unknown as ExtractJson, ctx());
    expect(v.signals.map((s) => s.id)).toEqual([signalId(MEETING, 1), signalId(MEETING, 2), signalId(MEETING, 3)]);
    const [a, b, c] = v.signals;
    expect(a).toMatchObject({ speaker: '박리뷰', role: 'reviewer', kind: 'concern', scope: 'general', verified: true, timestamp: 70 });
    expect(b).toMatchObject({ speaker: '화자3', role: 'reviewer', criterion: '데이터 품질', verified: true, timestamp: 130 });
    expect(c).toMatchObject({ quote: null, verified: false, timestamp: null, scope: 'specific' });
    // known criterion keeps its definition; new ones take the model's
    expect(v.criteria).toEqual([
      { name: '성공 지표', definition: '성공을 판단할 지표가 정의되어 있는가' },
      { name: '데이터 품질', definition: '기존 정의' },
      { name: '데모 구성', definition: '데모가 핵심을 보여 주는가' },
    ]);
    expect(v.warnings).toEqual([]);
  });

  it('drops invalid kinds/scopes/empty statements/criteria and duplicates; unknown speakers become null', () => {
    const j = extraction({
      signals: [
        rawSignal({ kind: 'rant' }),
        rawSignal({ scope: 'everywhere' }),
        rawSignal({ statement: '   ' }),
        rawSignal({ criterion: '[[#]]' }),
        rawSignal(),
        rawSignal({ statement: '성공 지표가 정의되지 않았다.' }),
        rawSignal({ speaker: '없는사람', statement: '다른 지적' }),
      ],
    }) as unknown as ExtractJson;
    const v = validateExtraction(j, ctx());
    expect(v.signals.map((s) => s.statement)).toEqual(['성공 지표가 정의되지 않았다', '다른 지적']);
    expect(v.signals[1]).toMatchObject({ speaker: null, role: 'unknown' });
    expect(v.warnings.join('\n')).toContain('형식이 맞지 않는 리뷰 신호 4개');
    expect(v.warnings.join('\n')).toContain('화자를 비워 두었습니다');
  });

  it('marks quotes found nowhere as unverified (kept, no timestamp); summary quotes count as verified', () => {
    const j = extraction({
      signals: [
        rawSignal({ quote: '전혀 하지 않은 말입니다', timestamp: '00:05:00' }),
        rawSignal({ statement: '요약에서 온 인용', quote: '알파 데모와 지표 논의', timestamp: '00:00:10' }),
        rawSignal({ statement: '말도 안 되는 시간', quote: '알파 데모와 지표 논의', timestamp: '09:00:00' }),
      ],
    }) as unknown as ExtractJson;
    const v = validateExtraction(j, ctx());
    expect(v.signals[0]).toMatchObject({ verified: false, timestamp: null, quote: '전혀 하지 않은 말입니다' });
    expect(v.signals[1]).toMatchObject({ verified: true, timestamp: 10 });
    expect(v.signals[2]).toMatchObject({ verified: true, timestamp: null });
    expect(v.warnings.join('\n')).toContain("인용 1개는 전사·요약에서 찾지 못해");
  });

  it('maps near-duplicate criterion names onto the known one and caps lengths and counts', () => {
    expect(resolveCriterion('데이터  품질!', [{ name: '데이터 품질', definition: '' }]).name).toBe('데이터 품질');
    expect(resolveCriterion('데이터품질 검증', [{ name: '데이터 품질 검증 여부', definition: '' }]).name).toBe('데이터 품질 검증 여부');
    expect(resolveCriterion('전혀 다른 기준', [{ name: '데이터 품질', definition: '' }]).known).toBeNull();
    const many = Array.from({ length: LIMITS.signals + 5 }, (_, i) => rawSignal({ statement: `지적 ${i} ${'가'.repeat(400)}` }));
    const v = validateExtraction(extraction({ signals: many }) as unknown as ExtractJson, ctx());
    expect(v.signals.length).toBe(LIMITS.signals);
    expect(v.signals[0].statement.length).toBeLessThanOrEqual(LIMITS.statement);
    expect(v.warnings.join('\n')).toContain(`처음 ${LIMITS.signals}개만`);
  });

  it('without a transcript or without speaker labels no signal gets a speaker (the model would guess role words)', () => {
    const v = validateExtraction(extraction() as unknown as ExtractJson, ctx({ transcript: null }));
    expect(v.signals[0]).toMatchObject({ speaker: null, role: 'unknown' });
    expect(v.signals[0].verified).toBe(false); // the quote is not in the summary
    const t = reviewTranscript();
    const undiarized = { ...t, utterances: t.utterances.map((u) => ({ ...u, speaker: null })) };
    const guessed = extraction({
      speakers: [{ label: '리뷰어', role: 'reviewer' }, { label: '(화자 미상)', role: 'reviewer' }],
      signals: [rawSignal({ speaker: '리뷰어' }), rawSignal({ speaker: '(화자 미상)', statement: '다른 지적', quote: null }), rawSignal({ speaker: '팀장', statement: '세 번째', quote: null })],
    });
    const u = validateExtraction(guessed as unknown as ExtractJson, ctx({ transcript: undiarized }));
    expect(u.signals.map((s) => [s.speaker, s.role])).toEqual([
      [null, 'unknown'],
      [null, 'unknown'],
      [null, 'unknown'],
    ]);
    expect(u.signals[0].verified).toBe(true); // the quote itself is still checked against the text
  });

  it('a transcript whose only label is a placeholder counts as undiarized', () => {
    const t = reviewTranscript();
    const placeholder = { ...t, utterances: t.utterances.map((u) => ({ ...u, speaker: '(화자 미상)' })) };
    const v = validateExtraction(extraction({ speakers: [{ label: '(화자 미상)', role: 'reviewer' }], signals: [rawSignal({ speaker: '(화자 미상)' })] }) as unknown as ExtractJson, ctx({ transcript: placeholder }));
    expect(v.signals[0].speaker).toBeNull();
  });
});

describe('validateInsights', () => {
  const ids = new Set(['rs-a-1', 'rs-a-2']);
  const ins = (over: Record<string, unknown>) => ({
    importance: 'high',
    title: '제목',
    signal_ids: ['rs-a-1'],
    other_review: 'o',
    why_applies: 'w',
    recommended_response: 'r',
    ...over,
  });

  it('keeps insights grounded in known signal ids; an empty list is valid and drops the questions', () => {
    const v = validateInsights(
      {
        insights: [ins({}), ins({ signal_ids: ['rs-zzz-9'] }), ins({ importance: 'urgent' }), ins({ signal_ids: ['rs-a-2', 'rs-a-2', 'nope'] })],
        expected_questions: ['질문?', '질문?', ''],
      },
      ids,
    );
    expect(v.insights.map((i) => i.signalIds)).toEqual([['rs-a-1'], ['rs-a-2']]);
    expect(v.questions).toEqual(['질문?']);
    expect(v.warnings).toEqual(['근거 신호가 없거나 형식이 맞지 않는 적용 제안 2개를 버렸습니다']);
    const empty = validateInsights({ insights: [], expected_questions: ['남은 질문'] }, ids);
    expect(empty).toEqual({ insights: [], questions: [], warnings: [] });
  });
});

describe('validateOutcome', () => {
  it('computes missed and unexpected in code; unknown ids are dropped', () => {
    const v = validateOutcome(
      {
        matched: [
          { expected_id: 'q1', signal_ids: ['rs-a-1', 'ghost'], note: '나옴' },
          { expected_id: 'q9', signal_ids: ['rs-a-2'], note: '' },
          { expected_id: 'q1', signal_ids: ['rs-a-2'], note: '중복' },
        ],
        summary: '요약',
      },
      ['q1', 'q2', 'r1'],
      ['rs-a-1', 'rs-a-2'],
    );
    expect(v.matched).toEqual([{ expectedId: 'q1', signalIds: ['rs-a-1'], note: '나옴' }]);
    expect(v.missed).toEqual(['q2', 'r1']);
    expect(v.unexpected).toEqual(['rs-a-2']);
    expect(v.warnings.length).toBe(1);
  });
});

describe('validatePreReview', () => {
  it('keeps only listed criteria, numbers risks and questions, dedupes', () => {
    const v = validatePreReview(
      {
        overview: '개요',
        assessments: [
          { criterion: '성공 지표', rating: 'weak', reason: '없음' },
          { criterion: '지어낸 기준', rating: 'strong', reason: '' },
          { criterion: '성공지표', rating: 'strong', reason: '중복' },
          { criterion: '데이터 품질', rating: 'excellent', reason: '' },
        ],
        risks: [
          { text: '지표 부재', criterion: '성공 지표' },
          { text: '지표 부재', criterion: null },
          { text: '일정', criterion: '없는 기준' },
        ],
        expected_questions: [{ question: '지표는?', criterion: null, why: '' }],
        preparation: ['초안', '초안'],
      },
      [
        { name: '성공 지표', definition: '' },
        { name: '데이터 품질', definition: '' },
      ],
    );
    expect(v.assessments).toEqual([{ criterion: '성공 지표', rating: 'weak', reason: '없음' }]);
    expect(v.risks).toEqual([
      { id: 'r1', text: '지표 부재', criterion: '성공 지표' },
      { id: 'r2', text: '일정', criterion: null },
    ]);
    expect(v.questions).toEqual([{ id: 'q1', question: '지표는?', criterion: null, why: '' }]);
    expect(v.preparation).toEqual(['초안']);
    expect(v.warnings.length).toBe(1);
  });
});
