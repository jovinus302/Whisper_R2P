import { describe, expect, it } from 'vitest';
import { deleteMeeting } from '../../src/app/deleteMeeting';
import { moveMeetingToProject } from '../../src/app/assignProject';
import { assignSpeakers } from '../../src/app/speakers';
import { notesConfig } from '../../src/app/deps';
import { runMeetingPipeline } from '../../src/context/pipeline';
import { ensureProjectNote } from '../../src/context/projectStore';
import { insightNotePath, intelligencePaths, reviewerNotePath, signalNotePath } from '../../src/vault';
import { parseInsightEntries, parseSignalNote, rebuildAggregates, readSignalNote, renderPreReviewNote, listPreReviews } from '../../src/review';
import { FakeVault } from '../vault/fakeVault';
import { makeMeta } from '../llm/fixtures';
import { makeDeps } from '../app/helpers';
import { extraction, idsIn, insightsJson, reviewTranscript, routeLlm, userText, type RouteBehavior } from './helpers';

const ROOT = 'R2P';
const MEETING = '2026-11-30 1400 주간회의';
const MEETING_PATH = `${ROOT}/Meetings/2026/11/${MEETING}.md`;
const SIGNALS = signalNotePath(ROOT, MEETING);
const P = intelligencePaths(ROOT);

const echoInsights: RouteBehavior['insights'] = (req) => {
  const ids = idsIn(userText(req).split('<other_review_signals')[1] ?? '');
  return insightsJson({ insights: [{ ...(insightsJson().insights as Record<string, unknown>[])[0], signal_ids: ids }] });
};

/** A processed 알파 meeting with signals, a radar entry for 베타 and a compared pre-review of 알파. */
async function seed(myProjects = ['베타']) {
  const vault = new FakeVault();
  const r = routeLlm({
    signals: () => extraction(),
    insights: echoInsights,
    outcome: (req) => ({ matched: [{ expected_id: 'q1', signal_ids: [idsIn(userText(req))[0]], note: '' }], summary: '' }),
  });
  const { deps } = makeDeps(r.llm, { rootFolder: ROOT, autoCreateProject: false, reviewIntel: { enabled: true, myProjects } }, vault);
  await ensureProjectNote(vault, ROOT, '베타', deps.now());
  await ensureProjectNote(vault, ROOT, '감마', deps.now());
  vault.files.set(
    `${P.preReviewsDir}/알파 2026-11-29 사전 리뷰.md`,
    renderPreReviewNote(
      { project: '알파', created: '2026-11-29T10:00:00', model: 'm', overview: '', assessments: [], risks: [], questions: [{ id: 'q1', question: '지표는?', criterion: null, why: '' }], preparation: [] },
      '2026-11-29',
    ),
  );
  await runMeetingPipeline(
    { vault, llm: r.llm, config: notesConfig(deps.settings), now: deps.now },
    { meta: makeMeta({ project: '알파' }), transcript: reviewTranscript() },
  );
  expect(vault.files.has(SIGNALS)).toBe(true);
  expect(parseInsightEntries(vault.get(insightNotePath(ROOT, '베타'))).length).toBe(1);
  expect((await listPreReviews(vault, ROOT))[0].outcome?.meeting).toBe(MEETING);
  return { vault, deps };
}

describe('review notes follow the meeting lifecycle', () => {
  it('delete: signal note trashed, radar entry and pre-review comparison removed, aggregates rebuilt', async () => {
    const { vault, deps } = await seed();
    const r = await deleteMeeting(deps, MEETING_PATH);
    expect(r.trashed).toContain(SIGNALS);
    expect(r.trashed[r.trashed.length - 1]).toBe(SIGNALS);
    expect(vault.files.has(SIGNALS)).toBe(false);
    expect(parseInsightEntries(vault.get(insightNotePath(ROOT, '베타')))).toEqual([]);
    expect((await listPreReviews(vault, ROOT))[0].outcome).toBeNull();
    expect(vault.get(P.criteria)).toContain('아직 쌓인 평가 기준이 없습니다.');
    expect(vault.get(reviewerNotePath(ROOT, '박리뷰'))).toContain('지금은 이 리뷰어의 리뷰 신호가 없습니다');
    expect(r.written).toEqual(expect.arrayContaining([insightNotePath(ROOT, '베타'), P.criteria]));
  });

  it('move into my own project: the signal note follows and that radar drops the meeting', async () => {
    const { vault, deps } = await seed();
    const r = await moveMeetingToProject(deps, MEETING_PATH, '베타');
    expect(r.project).toBe('베타');
    expect(parseSignalNote(SIGNALS, vault.get(SIGNALS))!.project).toBe('베타');
    expect(parseInsightEntries(vault.get(insightNotePath(ROOT, '베타')))).toEqual([]);
    expect(r.written).toEqual(expect.arrayContaining([SIGNALS, insightNotePath(ROOT, '베타')]));
  });

  it('move to another project that is not mine: the radar entry stays', async () => {
    const { vault, deps } = await seed();
    await moveMeetingToProject(deps, MEETING_PATH, '감마');
    expect(parseSignalNote(SIGNALS, vault.get(SIGNALS))!.project).toBe('감마');
    expect(parseInsightEntries(vault.get(insightNotePath(ROOT, '베타'))).length).toBe(1);
  });

  it('naming a generic speaker renames it in the signals; the reviewer note appears on the rebuild', async () => {
    const { vault, deps } = await seed();
    expect(vault.files.has(reviewerNotePath(ROOT, '최리뷰'))).toBe(false);
    const r = await assignSpeakers(deps, MEETING_PATH, { 화자3: '최리뷰' });
    const note = (await readSignalNote(vault, ROOT, MEETING))!;
    expect(note.signals.map((s) => s.speaker)).toContain('최리뷰');
    expect(note.signals.map((s) => s.speaker)).not.toContain('화자3');
    expect(vault.get(reviewerNotePath(ROOT, '최리뷰'))).toContain('[[리뷰 평가 기준#데이터 품질|데이터 품질]] 1회');
    expect(r.written).toEqual(expect.arrayContaining([SIGNALS, reviewerNotePath(ROOT, '최리뷰')]));
  });

  it('a meeting deleted outside the plugin no longer counts on the next rebuild', async () => {
    const { vault, deps } = await seed();
    vault.files.delete(MEETING_PATH);
    await rebuildAggregates(vault, ROOT, deps.now());
    expect(vault.get(P.criteria)).toContain('아직 쌓인 평가 기준이 없습니다.');
  });
});
