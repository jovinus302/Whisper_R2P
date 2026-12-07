import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { makeMeta } from '../llm/fixtures';
import { makeDeps } from '../app/helpers';
import { runMeetingPipeline, type NotesDeps } from '../../src/context/pipeline';
import { ensureProjectNote } from '../../src/context/projectStore';
import { moveMeetingToProject } from '../../src/app/assignProject';
import { deleteMeeting } from '../../src/app/deleteMeeting';
import { notesConfig } from '../../src/app/deps';
import { loadRadar, migrateMyProjects, runReviewBackfill, previewReviewBackfill } from '../../src/app/review';
import { AI_GUIDE_MD_V1, findBlocks, insightNotePath, intelligencePaths, reviewerNotePath, signalNotePath, type NotesConfig } from '../../src/vault';
import {
  aggregateCriteria,
  listPreReviews,
  parsePreReviewNote,
  readMyProjects,
  renderCriteriaBlockContent,
  renderOutcomeBlockContent,
  renderPreReviewNote,
  runReviewStage,
  serialReviewOp,
  writeMyProjects,
  type PreReviewData,
} from '../../src/review';
import { NOW, ROOT, emptyExtraction, extraction, idsIn, insightsJson, rawSignal, reviewCfg, reviewTranscript, routeLlm, signalNote, userText, type RouteBehavior } from './helpers';

const P = intelligencePaths(ROOT);
const MEETING = '2026-11-30 1400 주간회의';
const MEETING_PATH = `${ROOT}/Meetings/2026/11/${MEETING}.md`;
const intel = (v: FakeVault) => [...v.files.keys()].filter((k) => k.includes('/Intelligence/'));

const echoInsights: RouteBehavior['insights'] = (req) => {
  const ids = idsIn(userText(req).split('<other_review_signals')[1] ?? '');
  return insightsJson({ insights: [{ ...(insightsJson().insights as Record<string, unknown>[])[0], signal_ids: ids }] });
};

function deps(vault: FakeVault, b: RouteBehavior, config: NotesConfig, now = NOW): { d: NotesDeps; names: () => string[] } {
  const r = routeLlm(b);
  return { d: { vault, llm: r.llm, config, now: () => now }, names: r.names };
}

async function processMeeting(vault: FakeVault, b: RouteBehavior, config: NotesConfig, meta: Parameters<typeof makeMeta>[0] = {}, now = NOW) {
  const { d, names } = deps(vault, b, config, now);
  const res = await runMeetingPipeline(d, { meta: makeMeta({ project: '알파', ...meta }), transcript: reviewTranscript() });
  return { res, names: names() };
}

const preData = (project: string, created: string): PreReviewData => ({
  project,
  created,
  model: 'adv',
  overview: '',
  assessments: [],
  risks: [{ id: 'r1', text: '데이터 검증 부족', criterion: null }],
  questions: [{ id: 'q1', question: '성공 지표는?', criterion: null, why: '' }],
  preparation: [],
});

const outcomeBehavior: RouteBehavior['outcome'] = (req) => ({ matched: [{ expected_id: 'q1', signal_ids: [idsIn(userText(req))[0]], note: '' }], summary: '' });

/** Breaks the managed block of a note: the end marker is gone. */
const breakBlock = (text: string, block: string): string => text.replace(`<!-- r2p:end ${block} -->`, '');

describe('hand-broken Intelligence notes never stop the review stage', () => {
  async function seeded() {
    const vault = new FakeVault();
    const cfg = reviewCfg(['베타']);
    await ensureProjectNote(vault, ROOT, '베타', NOW);
    await processMeeting(vault, { signals: () => extraction(), insights: echoInsights }, cfg, { startTime: '10:00', fingerprint: 'a' });
    return { vault, cfg, first: '2026-11-30 1000 주간회의' };
  }

  it('broken criteria and reviewer notes (derived) are regenerated; the old text goes to the trash', async () => {
    const { vault, cfg } = await seeded();
    vault.files.set(P.criteria, breakBlock(vault.get(P.criteria), 'review-criteria') + '\n내 메모\n');
    const reviewer = reviewerNotePath(ROOT, '박리뷰');
    vault.files.set(reviewer, breakBlock(vault.get(reviewer), 'reviewer-profile'));
    const { res, names } = await processMeeting(vault, { signals: () => extraction(), insights: echoInsights }, cfg);
    expect(names).toContain('review_signals');
    expect(res.warnings.join('\n')).toContain('관리 블록이 깨진 노트를 새로 만들었습니다 (이전 내용은 휴지통)');
    expect(vault.trashed).toEqual(expect.arrayContaining([P.criteria, reviewer]));
    expect(() => findBlocks(vault.get(P.criteria))).not.toThrow();
    expect(vault.get(P.criteria)).toContain('### 성공 지표');
    expect(() => findBlocks(vault.get(reviewer))).not.toThrow();
    expect(vault.files.has(signalNotePath(ROOT, MEETING))).toBe(true);
  });

  it('without a trash the broken derived note is overwritten, with a warning', async () => {
    const { vault, cfg } = await seeded();
    (vault as unknown as { trash?: unknown }).trash = undefined;
    vault.files.set(P.criteria, breakBlock(vault.get(P.criteria), 'review-criteria'));
    const { res } = await processMeeting(vault, { signals: () => extraction() }, cfg);
    expect(res.warnings.join('\n')).toContain('(이전 내용은 덮어씀)');
    expect(() => findBlocks(vault.get(P.criteria))).not.toThrow();
  });

  it('a broken radar note (not rebuildable) is skipped with a warning and left byte-identical; the rest still runs', async () => {
    const { vault, cfg } = await seeded();
    const radar = insightNotePath(ROOT, '베타');
    const broken = breakBlock(vault.get(radar), 'review-insights');
    vault.files.set(radar, broken);
    const { res, names } = await processMeeting(vault, { signals: () => extraction(), insights: echoInsights }, cfg);
    expect(names).toEqual(['meeting_summary', 'context_update', 'review_signals', 'review_insights']);
    expect(vault.get(radar)).toBe(broken);
    expect(res.warnings.join('\n')).toContain('리뷰 레이더 노트의 관리 블록이 깨져 건드리지 않았습니다');
    expect(vault.files.has(signalNotePath(ROOT, MEETING))).toBe(true);
    // the radar screen shows an error row instead of failing
    const { deps: app } = makeDeps(routeLlm().llm, { rootFolder: ROOT, reviewIntel: { enabled: true, myProjects: ['베타'] } }, vault);
    const model = await loadRadar(app);
    expect(model.myProjects[0].error).not.toBeNull();
    expect(model.myProjects[0].entries).toEqual([]);
    expect(model.signalNotes).toBe(2);
    // deleting a meeting still works (its radar entry cannot be removed from the broken note: warning)
    const del = await deleteMeeting(app, MEETING_PATH);
    expect(del.warnings.join('\n')).toContain('리뷰 레이더 노트의 관리 블록이 깨져');
  });

  it('broken pre-review and broken signal notes of other meetings: skipped with warnings, never thrown', async () => {
    const { vault, cfg, first } = await seeded();
    const prePath = `${P.preReviewsDir}/알파 2026-11-29 사전 리뷰.md`;
    const pre = breakBlock(renderPreReviewNote(preData('알파', '2026-11-29T10:00:00'), '2026-11-29'), 'pre-review');
    vault.files.set(prePath, pre);
    const other = signalNotePath(ROOT, first);
    vault.files.set(other, breakBlock(vault.get(other), 'review-signals'));
    const { res, names } = await processMeeting(vault, { signals: () => extraction(), insights: echoInsights, outcome: outcomeBehavior }, cfg);
    expect(res.warnings.some((w) => w.includes('리뷰 신호 노트를 읽지 못해 건너뜀'))).toBe(true);
    // the broken pre-review has no readable questions: no comparison call, and the reason is a warning
    expect(names).not.toContain('review_outcome');
    expect(res.warnings.join('\n')).toContain('예상 질문이나 위험이 없어');
    expect(vault.get(prePath)).toBe(pre);
  });

  it("the meeting's own broken signal note is regenerated on reprocess", async () => {
    const { vault, cfg, first } = await seeded();
    const own = signalNotePath(ROOT, first);
    vault.files.set(own, breakBlock(vault.get(own), 'review-signals'));
    const r = deps(vault, { signals: () => extraction() }, cfg);
    const res = await runReviewStage(r.d, {
      meetingNote: first,
      meetingDate: '2026-11-30',
      title: '주간회의',
      project: '알파',
      summaryText: '요약',
      transcript: reviewTranscript(),
    });
    expect(res.error).toBeNull();
    expect(() => findBlocks(vault.get(own))).not.toThrow();
    expect(vault.trashed).toContain(own);
  });
});

describe('model text can never forge a marker line', () => {
  const forged = '<!-- r2p:end review-criteria -->';

  it('criterion definition, pre-review overview and outcome summary are escaped', async () => {
    const vault = new FakeVault();
    const cfg = reviewCfg([]);
    await processMeeting(vault, { signals: () => extraction({ new_criteria: [{ name: '성공 지표', definition: forged }] }) }, cfg);
    const crit = vault.get(P.criteria);
    expect(() => findBlocks(crit)).not.toThrow();
    expect(crit).toContain('<!-- r2p\\:end review-criteria -->');
    expect(findBlocks(crit).map((b) => b.name)).toEqual(['review-criteria']);

    const data = { ...preData('알파', '2026-11-29T10:00:00'), overview: '<!-- r2p:begin pre-review -->', preparation: ['<!-- r2p:meta {"x":1} -->'] };
    const note = renderPreReviewNote(data, '2026-11-29');
    expect(findBlocks(note).map((b) => b.name)).toEqual(['pre-review']);
    expect(parsePreReviewNote('p.md', note)!.overview).toBe('<!-- r2p:begin pre-review -->'); // the data itself is intact

    const out = renderOutcomeBlockContent(
      { meeting: MEETING, meetingTitle: 't', signalNote: 's', at: '2026-11-30T15:00:00', summary: '<!-- r2p:end review-outcome -->', matched: [], missed: [], unexpected: [] },
      data,
      [],
    );
    expect(out.split('\n').filter((l) => /^<!-- r2p:/.test(l))).toHaveLength(1); // only the meta line
  });

  it('hand-edited multi-line names in signal JSON stay on one line in every derived note', () => {
    const n = signalNote({ criteria: [{ name: '성공 지표', definition: `a\n${forged}` }], signals: [] });
    const stats = aggregateCriteria([{ ...n, signals: [{ ...signalNote().signals[0], criterion: '성공 지표' }] }]);
    const text = `<!-- r2p:begin review-criteria -->\n${renderCriteriaBlockContent(stats)}\n<!-- r2p:end review-criteria -->`;
    expect(findBlocks(text)).toHaveLength(1);
  });
});

describe('undiarized transcripts', () => {
  it('role words the model gives as speakers never become a reviewer note', async () => {
    const vault = new FakeVault();
    const t = reviewTranscript();
    const undiarized = { ...t, utterances: t.utterances.map((u) => ({ ...u, speaker: null })) };
    const { d } = deps(
      vault,
      {
        signals: () =>
          extraction({
            speakers: [{ label: '리뷰어', role: 'reviewer' }, { label: '팀장', role: 'reviewer' }],
            signals: [rawSignal({ speaker: '리뷰어' }), rawSignal({ speaker: '팀장', statement: '데이터가 부족하다', criterion: '데이터 품질', quote: null })],
          }),
      },
      reviewCfg([]),
    );
    for (const [i, fp] of [['10:00', 'a'], ['16:00', 'b']]) {
      await runMeetingPipeline(d, { meta: makeMeta({ project: '알파', startTime: i, fingerprint: fp }), transcript: undiarized });
    }
    expect([...vault.files.keys()].filter((k) => k.startsWith(P.reviewersDir))).toEqual([]);
    expect(vault.get(P.criteria)).toContain('### 성공 지표');
    expect(vault.get(P.criteria)).not.toContain('(리뷰어)');
  });
});

describe('outcome comparison', () => {
  it('same day: a morning pre-review is compared with an afternoon review even when the recording started earlier', async () => {
    const vault = new FakeVault();
    const prePath = `${P.preReviewsDir}/알파 2026-11-30 사전 리뷰.md`;
    vault.files.set(prePath, renderPreReviewNote(preData('알파', '2026-11-30T10:00:00'), '2026-11-30'));
    // the recording's start time (09:00) is before the pre-review; it is processed at 15:00
    const { names, res } = await processMeeting(vault, { signals: () => extraction(), outcome: outcomeBehavior }, reviewCfg([]), { startTime: '09:00' });
    expect(names).toContain('review_outcome');
    expect(res.warnings).toEqual([]);
    expect((await listPreReviews(vault, ROOT))[0].outcome?.meeting).toBe('2026-11-30 0900 주간회의');
  });

  it('same day: a pre-review made after processing is not compared, and the reason is a warning', async () => {
    const vault = new FakeVault();
    const prePath = `${P.preReviewsDir}/알파 2026-11-30 사전 리뷰.md`;
    const pre = renderPreReviewNote(preData('알파', '2026-11-30T16:00:00'), '2026-11-30');
    vault.files.set(prePath, pre);
    const { names, res } = await processMeeting(vault, { signals: () => extraction(), outcome: outcomeBehavior }, reviewCfg([]));
    expect(names).not.toContain('review_outcome');
    expect(res.warnings.join('\n')).toContain('실제 리뷰와 비교하지 않았습니다');
    expect(vault.get(prePath)).toBe(pre);
  });

  it('the phrase in a fresh pre-review is only explanatory: "has outcome" is decided by the block', () => {
    const fresh = renderPreReviewNote(preData('알파', '2026-11-29T10:00:00'), '2026-11-29');
    expect(fresh).toContain('실제 리뷰와 비교');
    expect(parsePreReviewNote('p.md', fresh)!.outcome).toBeNull();
    const typed = fresh + '\n## 실제 리뷰와 비교\n<!-- r2p:meta {"meeting":"x"} -->\n';
    expect(parsePreReviewNote('p.md', typed)!.outcome).toBeNull();
  });

  async function compared() {
    const vault = new FakeVault();
    const prePath = `${P.preReviewsDir}/알파 2026-11-29 사전 리뷰.md`;
    vault.files.set(prePath, renderPreReviewNote(preData('알파', '2026-11-29T10:00:00'), '2026-11-29'));
    await processMeeting(vault, { signals: () => extraction(), outcome: outcomeBehavior }, reviewCfg([]));
    expect((await listPreReviews(vault, ROOT))[0].outcome?.meeting).toBe(MEETING);
    return { vault, prePath };
  }

  it('moving the meeting to another project removes its comparison from the old project’s pre-review', async () => {
    const { vault } = await compared();
    const { deps: app } = makeDeps(routeLlm().llm, { rootFolder: ROOT, autoCreateProject: false }, vault);
    await ensureProjectNote(vault, ROOT, '감마', NOW);
    const r = await moveMeetingToProject(app, MEETING_PATH, '감마');
    expect((await listPreReviews(vault, ROOT))[0].outcome).toBeNull();
    expect(r.written.some((w) => w.startsWith(P.preReviewsDir))).toBe(true);
  });

  it('a reprocess into another project removes it too; a reprocess in the same project keeps a comparison', async () => {
    const { vault } = await compared();
    const cfg = reviewCfg([]);
    const again = deps(vault, { signals: () => extraction(), outcome: outcomeBehavior }, cfg);
    await runMeetingPipeline(again.d, { meta: makeMeta({ project: '알파' }), transcript: reviewTranscript(), reprocessPath: MEETING_PATH, force: true });
    expect((await listPreReviews(vault, ROOT))[0].outcome?.meeting).toBe(MEETING);
    await ensureProjectNote(vault, ROOT, '감마', NOW);
    const moved = deps(vault, { signals: () => extraction() }, cfg);
    await runReviewStage(moved.d, { meetingNote: MEETING, meetingDate: '2026-11-30', title: '주간회의', project: '감마', summaryText: '요약', transcript: reviewTranscript() });
    expect((await listPreReviews(vault, ROOT))[0].outcome).toBeNull();
  });
});

describe('stage control flow', () => {
  it('a cancel that arrives while the op waits in the queue stops it before the extraction call', async () => {
    const vault = new FakeVault();
    const r = deps(vault, { signals: () => extraction() }, reviewCfg([]));
    const signal = { aborted: false };
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const blocker = serialReviewOp(() => gate);
    const pending = runReviewStage(r.d, { meetingNote: MEETING, meetingDate: '2026-11-30', title: 't', project: '알파', summaryText: 's', transcript: null, signal });
    signal.aborted = true;
    release();
    await blocker;
    const res = await pending;
    expect(r.names()).toEqual([]);
    expect(res.calls).toBe(0);
    expect(res.warnings.join('\n')).toContain('취소 요청으로 리뷰 신호 분석을 건너뛰었습니다');
  });

  it('a failure in a later step still reports the files already written', async () => {
    const vault = new FakeVault();
    await ensureProjectNote(vault, ROOT, '베타', NOW);
    await processMeeting(vault, {}, reviewCfg([])); // the meeting note exists
    vault.failOnWrite = (p) => p.includes('/Project Insights/');
    const r = deps(vault, { signals: () => extraction(), insights: echoInsights }, reviewCfg(['베타']));
    const res = await runReviewStage(r.d, { meetingNote: MEETING, meetingDate: '2026-11-30', title: '주간회의', project: '알파', summaryText: '요약', transcript: reviewTranscript() });
    expect(res.error).not.toBeNull();
    expect(res.written).toEqual(expect.arrayContaining([signalNotePath(ROOT, MEETING), P.criteria]));
  });

  it('signal notes are listed once per meeting (the rebuild reuses the first scan)', async () => {
    const vault = new FakeVault();
    await processMeeting(vault, { signals: () => extraction() }, reviewCfg([]), { startTime: '10:00', fingerprint: 'a' });
    let lists = 0;
    const list = vault.list.bind(vault);
    vault.list = async (f: string) => {
      if (f === P.signalsDir) lists++;
      return list(f);
    };
    await processMeeting(vault, { signals: () => extraction() }, reviewCfg([]));
    expect(lists).toBe(1);
  });

  it('serialReviewOp keeps going after a rejection', async () => {
    const order: string[] = [];
    const a = serialReviewOp(async () => {
      order.push('a');
      throw new Error('boom');
    });
    const b = serialReviewOp(async () => {
      order.push('b');
      return 2;
    });
    await expect(a).rejects.toThrow('boom');
    await expect(b).resolves.toBe(2);
    expect(order).toEqual(['a', 'b']);
  });
});

describe('concurrency and the backfill', () => {
  async function threeMeetings() {
    const vault = new FakeVault();
    const off = { ...reviewCfg([]), reviewIntel: { enabled: false, myProjects: [] } };
    for (const [t, fp] of [['09:00', 'a'], ['10:00', 'b'], ['11:00', 'c']]) await processMeeting(vault, {}, off, { startTime: t, fingerprint: fp });
    return vault;
  }

  it('a meeting processed while a backfill runs: both finish, every meeting ends up in the criteria', async () => {
    const vault = await threeMeetings();
    const back = routeLlm({ signals: () => extraction() });
    const { deps: app } = makeDeps(back.llm, { rootFolder: ROOT, autoCreateProject: false }, vault);
    const items = await previewReviewBackfill(app);
    const [bf, live] = await Promise.all([
      runReviewBackfill(app, items.map((i) => i.path)),
      processMeeting(vault, { signals: () => extraction() }, reviewCfg([]), { startTime: '14:00', fingerprint: 'd' }),
    ]);
    expect(bf.failed).toEqual([]);
    expect(bf.done).toHaveLength(3);
    expect(live.res.warnings).toEqual([]);
    expect(intel(vault).filter((k) => k.startsWith(P.signalsDir))).toHaveLength(4);
    expect(vault.get(P.criteria)).toContain('회의 4개');
  });

  it('cancel stops after the meeting in progress; a model failure fails that meeting only', async () => {
    const vault = await threeMeetings();
    let n = 0;
    const back = routeLlm({ signals: () => (++n === 2 ? new Error('down') : extraction()) });
    const { deps: app } = makeDeps(back.llm, { rootFolder: ROOT, autoCreateProject: false }, vault);
    const paths = (await previewReviewBackfill(app)).map((i) => i.path);
    const failed = await runReviewBackfill(app, paths);
    expect(failed.done).toHaveLength(2);
    expect(failed.failed).toHaveLength(1);
    expect(failed.failed[0].reason).toContain('down');

    const signal = { cancelled: false };
    const stopped = await runReviewBackfill(app, paths, (i) => {
      if (i === 1) signal.cancelled = true;
    }, signal);
    expect(stopped.done.length + stopped.failed.length).toBe(1);
  });
});

describe('"my projects" live in the vault', () => {
  it('the stage reads the vault note (not the device-local list)', async () => {
    const vault = new FakeVault();
    await ensureProjectNote(vault, ROOT, '베타', NOW);
    await writeMyProjects(vault, ROOT, ['베타'], NOW);
    const { names } = await processMeeting(vault, { signals: () => extraction(), insights: echoInsights }, reviewCfg([]));
    expect(names).toContain('review_insights');
    // an explicitly empty note wins over a stale device-local list
    await writeMyProjects(vault, ROOT, [], NOW);
    const again = await processMeeting(vault, { signals: () => extraction(), insights: echoInsights }, reviewCfg(['베타']), { fingerprint: 'x', startTime: '16:00' });
    expect(again.names).not.toContain('review_insights');
  });

  it('the device-local list is migrated once; a note written by another device wins', async () => {
    const vault = new FakeVault();
    const a = makeDeps(routeLlm().llm, { rootFolder: ROOT, reviewIntel: { enabled: true, myProjects: ['베타', ' 베타', 'Unsorted'] } }, vault);
    expect(await migrateMyProjects(a.deps)).toBe(true);
    expect((await readMyProjects(vault, ROOT)).projects).toEqual(['베타']);
    expect(a.deps.settings.reviewIntel.myProjects).toEqual([]);
    expect(await migrateMyProjects(a.deps)).toBe(false); // nothing left to migrate
    const b = makeDeps(routeLlm().llm, { rootFolder: ROOT, reviewIntel: { enabled: true, myProjects: ['감마'] } }, vault);
    expect(await migrateMyProjects(b.deps)).toBe(false);
    expect((await readMyProjects(vault, ROOT)).projects).toEqual(['베타']);
    expect(b.deps.settings.reviewIntel.myProjects).toEqual([]);
    expect(notesConfig(b.deps.settings).reviewIntel?.myProjects).toEqual([]);
  });
});

describe('AI guide upgrade', () => {
  it('AI_GUIDE_MD_V1 is exactly the guide shipped before Review Intelligence (0.2.8)', () => {
    expect(createHash('sha256').update(AI_GUIDE_MD_V1).digest('hex')).toBe('c1dbd990045ce3dac8997d929f6234f6f1032f902fd32b25a0c4d3a6ecdc59a2');
    expect(AI_GUIDE_MD_V1.length).toBe(800);
  });
});

void emptyExtraction;
