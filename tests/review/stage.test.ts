import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { makeMeta } from '../llm/fixtures';
import { runMeetingPipeline, type NotesDeps } from '../../src/context/pipeline';
import { ensureProjectNote } from '../../src/context/projectStore';
import {
  LlmCallError,
  insightNotePath,
  intelligencePaths,
  readMeetingDoc,
  reviewerNotePath,
  signalNotePath,
  type NotesConfig,
} from '../../src/vault';
import {
  listPreReviews,
  parseInsightEntries,
  parseSignalNote,
  pickPreReviewFor,
  preReviewPredates,
  normalizeStamp,
  readSignalNote,
  renderPreReviewNote,
  runReviewStage,
  signalId,
} from '../../src/review';
import {
  NOW,
  ROOT,
  emptyExtraction,
  extraction,
  idsIn,
  insightsJson,
  reviewCfg,
  reviewTranscript,
  routeLlm,
  userText,
  type RouteBehavior,
} from './helpers';

const MEETING = '2026-11-30 1400 주간회의';
const MEETING_PATH = `${ROOT}/Meetings/2026/11/${MEETING}.md`;
const SIGNALS = signalNotePath(ROOT, MEETING);
const P = intelligencePaths(ROOT);

function deps(vault: FakeVault, llm: NotesDeps['llm'], config: NotesConfig): NotesDeps {
  return { vault, llm, config, now: () => NOW };
}

async function run(vault: FakeVault, b: RouteBehavior, config: NotesConfig, over: { project?: string; reprocessPath?: string; force?: boolean } = {}) {
  const r = routeLlm(b);
  const res = await runMeetingPipeline(deps(vault, r.llm, config), {
    meta: makeMeta({ project: over.project ?? '알파' }),
    transcript: reviewTranscript(),
    reprocessPath: over.reprocessPath ?? null,
    force: over.force,
  });
  return { res, names: r.names(), calls: r.calls };
}

/** Echoes every listed general signal id back as one insight. */
const echoInsights: RouteBehavior['insights'] = (req) => {
  const ids = idsIn(userText(req).split('<other_review_signals')[1] ?? '');
  return insightsJson({ insights: [{ ...(insightsJson().insights as Record<string, unknown>[])[0], signal_ids: ids }] });
};

describe('review stage in the meeting pipeline', () => {
  it('a meeting without review content costs exactly one extra call and writes no review note', async () => {
    const v = new FakeVault();
    const { res, names } = await run(v, {}, reviewCfg(['베타']));
    expect(names).toEqual(['meeting_summary', 'context_update', 'review_signals']);
    expect(res.warnings).toEqual([]);
    expect([...v.files.keys()].filter((k) => k.includes('/Intelligence/'))).toEqual([]);
    expect(res.written.some((w) => w.includes('/Intelligence/'))).toBe(false);
  });

  it('switched off: no review call at all', async () => {
    const v = new FakeVault();
    const { names } = await run(v, { signals: () => extraction() }, reviewCfg([], { reviewIntel: { enabled: false, myProjects: [] } }));
    expect(names).toEqual(['meeting_summary', 'context_update']);
  });

  it('extraction failure becomes a warning; the meeting and its project context are intact', async () => {
    const v = new FakeVault();
    const { res } = await run(v, { signals: () => new Error('boom') }, reviewCfg(['베타']));
    expect(res.warnings.some((w) => w.startsWith('리뷰 신호 추출 실패 (회의 노트는 저장됨)'))).toBe(true);
    expect(res.summaryError).toBeNull();
    expect((await readMeetingDoc(v, MEETING_PATH)).canonical?.origin.kind).toBe('pipeline');
    expect(v.files.has(SIGNALS)).toBe(false);
  });

  it('writes the signal note, rebuilds criteria and reviewer notes, and (my project = the meeting project) makes no insight call', async () => {
    const v = new FakeVault();
    const { res, names, calls } = await run(v, { signals: () => extraction() }, reviewCfg(['알파']));
    expect(names).toEqual(['meeting_summary', 'context_update', 'review_signals']);
    expect(calls[2].model).toBe(reviewCfg().models.summarize);
    expect(res.warnings).toEqual([]);
    const note = parseSignalNote(SIGNALS, v.get(SIGNALS))!;
    expect(note.meeting).toBe(MEETING);
    expect(note.project).toBe('알파');
    expect(note.signals.map((s) => s.id)).toEqual([1, 2, 3].map((n) => signalId(MEETING, n)));
    expect(v.get(P.criteria)).toContain('### 성공 지표');
    expect(v.get(P.criteria)).toContain('### 데이터 품질');
    expect(v.files.has(reviewerNotePath(ROOT, '박리뷰'))).toBe(true);
    expect(v.files.has(reviewerNotePath(ROOT, '화자3'))).toBe(false);
    expect(res.written).toEqual(expect.arrayContaining([SIGNALS, P.criteria, reviewerNotePath(ROOT, '박리뷰')]));
    // the extraction prompt carries summary, transcript and no known criteria yet
    const u = userText(calls[2]);
    expect(u).toContain('<summary>');
    expect(u).toContain('박리뷰: 성공 지표가 아직 정의되지 않은 것 같네요.');
    expect(u).toContain('<known_criteria>\n(없음)\n</known_criteria>');
  });

  it('another project: one insight call per my project, only general signals, entry in the radar note', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '베타', NOW);
    await ensureProjectNote(v, ROOT, '감마', NOW);
    const { res, names, calls } = await run(v, { signals: () => extraction(), insights: echoInsights }, reviewCfg(['베타', '감마', '없는프로젝트']));
    expect(names).toEqual(['meeting_summary', 'context_update', 'review_signals', 'review_insights', 'review_insights']);
    expect(calls[3].model).toBe(reviewCfg().models.advise);
    const sent = idsIn(userText(calls[3]).split('<other_review_signals')[1]);
    expect(sent).toEqual([signalId(MEETING, 1), signalId(MEETING, 2)]); // the 'specific' one is not sent
    expect(userText(calls[3])).toContain('<my_project name="베타">');
    expect(res.warnings).toEqual(['내 프로젝트 ‘없는프로젝트’의 노트가 없어 리뷰 적용 분석을 건너뛰었습니다.']);
    const entries = parseInsightEntries(v.get(insightNotePath(ROOT, '베타')));
    expect(entries.length).toBe(1);
    expect(entries[0]).toMatchObject({ source: MEETING, sourceProject: '알파', signalNote: `${MEETING} (리뷰 신호)`, questions: ['베타의 성공 지표는 무엇인가요?'] });
    expect(entries[0].insights[0].signalIds).toEqual(sent);
    expect(v.files.has(insightNotePath(ROOT, '감마'))).toBe(true);
  });

  it('nothing transfers: the model may return an empty list and nothing is recorded', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '베타', NOW);
    const { res, names } = await run(v, { signals: () => extraction() }, reviewCfg(['베타']));
    expect(names.filter((n) => n === 'review_insights').length).toBe(1);
    expect(res.warnings).toEqual([]);
    expect(v.files.has(insightNotePath(ROOT, '베타'))).toBe(false);
  });

  it('an insights failure is a warning; the signal note stays', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '베타', NOW);
    const { res } = await run(v, { signals: () => extraction(), insights: () => new LlmCallError('x', 'down') }, reviewCfg(['베타']));
    expect(res.warnings.some((w) => w.startsWith('‘베타’에 대한 리뷰 적용 분석 실패'))).toBe(true);
    expect(v.files.has(SIGNALS)).toBe(true);
  });

  it('Unsorted meetings are analysed too and count as another project', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '베타', NOW);
    const { names, res } = await run(v, { signals: () => extraction(), insights: echoInsights }, reviewCfg(['베타']), { project: 'Unsorted' });
    expect(names).toEqual(['meeting_summary', 'review_signals', 'review_insights']);
    expect(parseSignalNote(SIGNALS, v.get(SIGNALS))!.project).toBe('Unsorted');
    expect(parseInsightEntries(v.get(insightNotePath(ROOT, '베타')))[0].sourceProject).toBe('Unsorted');
    expect(res.warnings).toEqual([]);
  });

  it('only specific signals: no insight call', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '베타', NOW);
    const onlySpecific = () => {
      const e = extraction();
      return { ...e, signals: (e.signals as Record<string, unknown>[]).map((s) => ({ ...s, scope: 'specific' })) };
    };
    const { names } = await run(v, { signals: onlySpecific }, reviewCfg(['베타']));
    expect(names).toEqual(['meeting_summary', 'context_update', 'review_signals']);
  });

  it('reprocess replaces the signals and the radar entry; an empty reprocess removes both', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '베타', NOW);
    const cfg = reviewCfg(['베타']);
    await run(v, { signals: () => extraction(), insights: echoInsights }, cfg);
    const fewer = () => {
      const e = extraction();
      return { ...e, signals: (e.signals as unknown[]).slice(0, 1) };
    };
    await run(v, { signals: fewer, insights: echoInsights }, cfg, { reprocessPath: MEETING_PATH, force: true });
    expect(parseSignalNote(SIGNALS, v.get(SIGNALS))!.signals.length).toBe(1);
    const entries = parseInsightEntries(v.get(insightNotePath(ROOT, '베타')));
    expect(entries.length).toBe(1);
    expect(entries[0].insights[0].signalIds).toEqual([signalId(MEETING, 1)]);
    expect(v.get(P.criteria)).not.toContain('### 데이터 품질');

    const { names } = await run(v, { signals: () => emptyExtraction }, cfg, { reprocessPath: MEETING_PATH, force: true });
    expect(names.filter((n) => n.startsWith('review'))).toEqual(['review_signals']);
    expect(v.files.has(SIGNALS)).toBe(false);
    expect(v.trashed).toContain(SIGNALS);
    expect(parseInsightEntries(v.get(insightNotePath(ROOT, '베타')))).toEqual([]);
    expect(v.get(P.criteria)).toContain('아직 쌓인 평가 기준이 없습니다.');
    expect(v.get(reviewerNotePath(ROOT, '박리뷰'))).toContain('지금은 이 리뷰어의 리뷰 신호가 없습니다');
  });

  it('a later meeting gets the earlier criteria in its prompt', async () => {
    const v = new FakeVault();
    const cfg = reviewCfg([]);
    await run(v, { signals: () => extraction() }, cfg);
    const r = routeLlm({ signals: () => emptyExtraction });
    await runMeetingPipeline(deps(v, r.llm, cfg), { meta: makeMeta({ project: '알파', startTime: '16:00', fingerprint: 'fp-2' }), transcript: reviewTranscript() });
    const u = userText(r.calls.find((c) => c.jsonSchema?.name === 'review_signals')!);
    expect(u).toContain('- 성공 지표: 성공을 판단할 지표가 정의되어 있는가');
    expect(u).toContain('- 데이터 품질: 데이터가 검증되었는가');
  });

  it('cancel after the note was written skips the review stage', async () => {
    const v = new FakeVault();
    const r = routeLlm({ signals: () => extraction() });
    const signal = { aborted: false };
    const res = await runMeetingPipeline(deps(v, r.llm, reviewCfg([])), {
      meta: makeMeta({ project: '알파' }),
      transcript: reviewTranscript(),
      onStage: (s) => {
        if (s === 'context') signal.aborted = true;
      },
      signal,
    });
    expect(r.names()).toEqual(['meeting_summary', 'context_update']);
    expect(res.warnings).toContain('취소 요청으로 리뷰 신호 분석을 건너뛰었습니다 (회의 노트는 저장됨).');
  });
});

describe('pre-review comparison', () => {
  const pre = (created: string) =>
    renderPreReviewNote(
      {
        project: '알파',
        created,
        model: 'adv',
        overview: '',
        assessments: [],
        risks: [{ id: 'r1', text: '데이터 검증 부족', criterion: null }],
        questions: [{ id: 'q1', question: '성공 지표는?', criterion: null, why: '' }],
        preparation: [],
      },
      created.slice(0, 10),
    );

  it('predates: other days by date; the same day by start time, else by processing time and what the pre-review saw', () => {
    const at = (created: string, seen: string[] = []) => ({ created, seen });
    const processed = '2026-11-30T16:30:00';
    // other days
    expect(preReviewPredates(at('2026-11-29T23:00:00'), MEETING, processed)).toBe(true);
    expect(preReviewPredates(at('2026-12-01T09:00:00'), MEETING, processed)).toBe(false);
    expect(preReviewPredates(at('2026-11-29T09:00:00'), '2026-11-28 1000 옛 리뷰', processed)).toBe(false); // backfill of an older meeting
    // same day, the meeting (14:00) starts after the pre-review
    expect(preReviewPredates(at('2026-11-30T13:59:00'), MEETING, processed)).toBe(true);
    // same day, morning pre-review, the recording's start (09:00) is earlier but it is processed in the afternoon
    expect(preReviewPredates(at('2026-11-30T10:00:00'), '2026-11-30 0900 리뷰', processed)).toBe(true);
    // ... unless the pre-review was made after the meeting had already been processed (it saw its signals)
    expect(preReviewPredates(at('2026-11-30T10:00:00', ['2026-11-30 0900 리뷰']), '2026-11-30 0900 리뷰', processed)).toBe(false);
    // same day, the pre-review made after processing (processing time decides)
    expect(preReviewPredates(at('2026-11-30T17:00:00'), MEETING, processed)).toBe(false);
    // no start time in the name: processing time decides
    expect(preReviewPredates(at('2026-11-30T20:00:00'), '2026-11-30 회의', '2026-11-30T21:00:00')).toBe(true);
    expect(preReviewPredates(at('2026-11-30T20:00:00'), '2026-11-30 회의', '2026-11-30T19:00:00')).toBe(false);
    // creation time as Obsidian's property editor may rewrite it (no seconds / space)
    expect(preReviewPredates(at('2026-11-30 10:00'), '2026-11-30 0900 리뷰', processed)).toBe(true);
    expect(normalizeStamp('2026-11-30')).toBe('2026-11-30T00:00:00');
    expect(normalizeStamp('nonsense')).toBeNull();
  });

  it('appends the comparison to the latest earlier pre-review; matched/missed/unexpected are recorded', async () => {
    const v = new FakeVault();
    const prePath = `${P.preReviewsDir}/알파 2026-11-29 사전 리뷰.md`;
    v.files.set(prePath, pre('2026-11-29T10:00:00'));
    v.files.set(`${P.preReviewsDir}/알파 2026-12-01 사전 리뷰.md`, pre('2026-12-01T10:00:00')); // after the meeting
    const { names, res } = await run(
      v,
      {
        signals: () => extraction(),
        outcome: (req) => ({ matched: [{ expected_id: 'q1', signal_ids: [idsIn(userText(req))[0]], note: '첫 질문' }], summary: '하나 맞힘' }),
      },
      reviewCfg([]),
    );
    expect(names).toEqual(['meeting_summary', 'context_update', 'review_signals', 'review_outcome']);
    expect(res.warnings).toEqual([]);
    const p = (await listPreReviews(v, ROOT)).find((x) => x.path === prePath)!;
    expect(p.outcome).toMatchObject({
      meeting: MEETING,
      summary: '하나 맞힘',
      matched: [{ expectedId: 'q1', signalIds: [signalId(MEETING, 1)] }],
      missed: ['r1'],
      unexpected: [signalId(MEETING, 2), signalId(MEETING, 3)],
    });
    expect(v.get(prePath)).toContain('## 실제 리뷰와 비교');
    // a pre-review already compared with another meeting is not picked again
    const later = pickPreReviewFor(await listPreReviews(v, ROOT), '알파', '2026-12-05 1000 다음 리뷰', '2026-12-05T12:00:00');
    expect(later.pre?.path).not.toBe(prePath);
    const sameDay = pickPreReviewFor(await listPreReviews(v, ROOT), '알파', '2026-11-30 1600 같은 날', '2026-11-30T17:00:00');
    expect(sameDay.pre).toBeNull();
  });

  it('no pre-review, or one of another project: no comparison call', async () => {
    const v = new FakeVault();
    v.files.set(`${P.preReviewsDir}/베타.md`, pre('2026-11-29T10:00:00').replace('project: "[[알파]]"', 'project: "[[베타]]"'));
    const { names } = await run(v, { signals: () => extraction() }, reviewCfg([]));
    expect(names).not.toContain('review_outcome');
  });
});

describe('runReviewStage directly', () => {
  it('never throws: a vault write failure becomes the error and a warning', async () => {
    const v = new FakeVault();
    v.failOnWrite = (p) => p.includes('/Intelligence/');
    const r = routeLlm({ signals: () => extraction() });
    const res = await runReviewStage(deps(v, r.llm, reviewCfg([])), {
      meetingNote: MEETING,
      meetingDate: '2026-11-30',
      title: '주간회의',
      project: '알파',
      summaryText: '요약',
      transcript: reviewTranscript(),
    });
    expect(res.error).toContain('write failed');
    expect(res.warnings[0]).toMatch(/^리뷰 신호 분석 실패/);
    expect(await readSignalNote(v, ROOT, MEETING)).toBeNull();
  });
});
