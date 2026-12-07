import { describe, expect, it } from 'vitest';
import { ensureProjectNote, applyContextUpdate } from '../../src/context';
import { createPreReview, loadRadar, previewReviewBackfill, runReviewBackfill, setMyProjects } from '../../src/app/review';
import { notesConfig } from '../../src/app/deps';
import { runMeetingPipeline } from '../../src/context/pipeline';
import { intelligencePaths, signalNotePath } from '../../src/vault';
import {
  assemblePreReviewInput,
  fitPreReviewInput,
  makePreReview,
  parsePreReviewNote,
  renderPreReviewUser,
} from '../../src/review';
import { undoRecorded } from '../../src/app/undo';
import { FakeVault } from '../vault/fakeVault';
import { makeMeta, makeSelected } from '../llm/fixtures';
import { makeDeps } from '../app/helpers';
import { extraction, reviewCfg, reviewTranscript, routeLlm, signal, userText, ROOT, NOW } from './helpers';
import type { CriterionStat, SignalRef } from '../../src/review';

const P = intelligencePaths(ROOT);

const preReviewJson = {
  overview: '지표가 약하다',
  assessments: [
    { criterion: '성공 지표', rating: 'weak', reason: '정의 없음' },
    { criterion: '지어낸 기준', rating: 'strong', reason: '' },
  ],
  risks: [{ text: '지표 부재', criterion: '성공 지표' }],
  expected_questions: [{ question: '성공 지표는 무엇인가요?', criterion: '성공 지표', why: '알파 리뷰' }],
  preparation: ['지표 초안'],
};

async function vaultWithSignals() {
  const vault = new FakeVault();
  const cfg = reviewCfg([]);
  const r = routeLlm({ signals: () => extraction() });
  await runMeetingPipeline({ vault, llm: r.llm, config: cfg, now: () => NOW }, { meta: makeMeta({ project: '알파' }), transcript: reviewTranscript() });
  await ensureProjectNote(vault, ROOT, '베타', NOW);
  await applyContextUpdate(
    vault,
    cfg,
    {
      project: '베타',
      source: { kind: 'meeting', meetingNote: '2026-11-20 1000 베타 킥오프', meetingDate: '2026-11-20' },
      date: '2026-11-20',
      newState: '베타는 출시 기준을 정하는 중',
      addDecisions: [{ text: '베타는 1월 출시', analysisId: null }],
      addActions: [],
      resolveActions: [],
      updateActions: [],
      linkMeeting: null,
    },
    NOW,
  );
  return { vault, cfg };
}

describe('pre-review', () => {
  it('assembles project context, decisions, criteria and signals (all of its own project, general ones of others)', async () => {
    const { vault, cfg } = await vaultWithSignals();
    const deps = { vault, llm: routeLlm().llm, config: cfg, now: () => NOW };
    const beta = await assemblePreReviewInput(deps, '베타');
    expect(beta.input.context.state).toBe('베타는 출시 기준을 정하는 중');
    expect(beta.input.decisions.map((d) => d.text)).toEqual(['베타는 1월 출시']);
    expect(beta.input.criteria.map((c) => c.name)).toEqual(['데모 구성', '데이터 품질', '성공 지표']); // ties: name order
    expect(beta.input.signals.map((s) => s.signal.scope)).toEqual(['general', 'general']);
    const alpha = await assemblePreReviewInput(deps, '알파');
    expect(alpha.input.signals.length).toBe(3);
    await expect(assemblePreReviewInput(deps, '없는프로젝트')).rejects.toThrow('노트를 찾지 못했습니다');
  });

  it('writes a validated note with the model output; a second one the same day gets a suffix', async () => {
    const { vault, cfg } = await vaultWithSignals();
    const r = routeLlm({ preReview: () => preReviewJson });
    const deps = { vault, llm: r.llm, config: cfg, now: () => NOW };
    const a = await makePreReview(deps, '베타');
    expect(r.calls[0].model).toBe(cfg.models.advise);
    expect(a.path).toBe(`${P.preReviewsDir}/베타 2026-11-30 사전 리뷰.md`);
    const p = parsePreReviewNote(a.path, vault.get(a.path))!;
    expect(p.assessments).toEqual([{ criterion: '성공 지표', rating: 'weak', reason: '정의 없음' }]);
    expect(p.questions[0]).toMatchObject({ id: 'q1', criterion: '성공 지표' });
    expect(a.warnings.join('\n')).toContain('목록에 없는 기준');
    const u = userText(r.calls[0]);
    expect(u).toContain('<project name="베타">');
    expect(u).toContain('- 성공 지표 (신호 1개, 회의 1개): 성공을 판단할 지표가 정의되어 있는가');
    expect(u).toContain('베타는 1월 출시');
    const b = await makePreReview(deps, '베타');
    expect(b.path).toBe(`${P.preReviewsDir}/베타 2026-11-30 사전 리뷰 (2).md`);
  });

  it('model failure throws (on-demand action) and writes nothing', async () => {
    const { vault, cfg } = await vaultWithSignals();
    const r = routeLlm({ preReview: () => new Error('down') });
    await expect(makePreReview({ vault, llm: r.llm, config: cfg, now: () => NOW }, '베타')).rejects.toThrow('down');
    expect([...vault.files.keys()].some((k) => k.startsWith(P.preReviewsDir))).toBe(false);
  });
});

describe('fitPreReviewInput', () => {
  const crit = (i: number): CriterionStat => ({
    key: `k${i}`,
    name: `기준 ${i}`,
    definition: '정의 '.repeat(20),
    signals: 40 - i,
    meetings: ['m'],
    reviewers: [],
    unnamedReviewerSignals: 0,
    projects: ['알파'],
    refs: [],
    lastDate: '2026-11-30',
  });
  const ref = (i: number): SignalRef => ({
    note: 'n',
    meeting: `2026-11-${String(30 - (i % 28)).padStart(2, '0')} 1000 회의`,
    title: '회의',
    project: '알파',
    date: '2026-11-30',
    signal: signal({ id: `rs-x-${i}`, statement: `신호 ${i} ${'내용 '.repeat(30)}` }),
  });
  const big = {
    project: '베타',
    context: makeSelected({ project: '베타', state: '상태 '.repeat(500), recentMeetings: [{ name: '2026-11-20 1000 회의', date: '2026-11-20', text: '요약 '.repeat(800) }] }),
    decisions: Array.from({ length: 30 }, (_, i) => ({ date: '2026-11-01', text: `결정 ${i}`, sourceNote: 'x', analysisId: null })),
    criteria: Array.from({ length: 40 }, (_, i) => crit(i)),
    signals: Array.from({ length: 60 }, (_, i) => ref(i)),
  };

  it('leaves a small input alone', () => {
    const small = { ...big, context: makeSelected({ project: '베타' }), decisions: [], criteria: [crit(1)], signals: [ref(1)] };
    const r = fitPreReviewInput(small, 40000);
    expect(r.trimmed).toEqual([]);
    expect(r.input).toEqual(small);
  });

  it('trims oldest signals first, then decisions, criteria and the context, and fits the budget', () => {
    const full = renderPreReviewUser(big).length;
    for (const budget of [12000, 6000, 3000]) {
      const r = fitPreReviewInput(big, budget);
      expect(full).toBeGreaterThan(budget);
      expect(renderPreReviewUser(r.input).length).toBeLessThanOrEqual(budget);
      expect(r.trimmed.length).toBeGreaterThan(0);
      // newest kept first
      if (r.input.signals.length > 0) expect(r.input.signals[0]).toBe(big.signals[0]);
    }
    const mid = fitPreReviewInput(big, 12000);
    expect(mid.trimmed[0]).toMatch(/^예산 초과로 오래된 리뷰 신호 \d+개 제외$/);
    expect(mid.input.criteria[0]).toBe(big.criteria[0]);
  });
});

describe('app: radar, my projects, backfill', () => {
  it('setMyProjects trims, dedupes, drops Unsorted and saves into the shared vault note; loadRadar shows the radar of each', async () => {
    const { vault } = await vaultWithSignals();
    const { deps, persisted } = makeDeps(routeLlm().llm, { rootFolder: ROOT, reviewIntel: { enabled: true, myProjects: ['감마'] } }, vault);
    expect(await setMyProjects(deps, [' 베타 ', '베타', 'Unsorted', ''])).toEqual(['베타']);
    expect(vault.get(P.myProjects)).toContain('projects: [베타]');
    expect(deps.settings.reviewIntel.myProjects).toEqual([]); // the device-local legacy copy is dropped
    expect(persisted.n).toBe(1);
    const radar = await loadRadar(deps);
    expect(radar.myProjects.map((p) => [p.project, p.exists, p.entries.length, p.error])).toEqual([['베타', true, 0, null]]);
    expect(radar.projects).toEqual(['베타', '알파']);
    expect(radar.criteria.map((c) => c.name)).toEqual(['데모 구성', '데이터 품질', '성공 지표']); // ties: name order
    expect(radar.criteriaExists).toBe(true);
    expect(radar.signalNotes).toBe(1);
  });

  it('backfill: lists meetings, runs oldest first even when the automatic stage is off, and is undoable', async () => {
    const vault = new FakeVault();
    const plain = routeLlm();
    const cfg = { ...reviewCfg([]), reviewIntel: { enabled: false, myProjects: [] } };
    for (const [t, fp] of [['10:00', 'a'], ['16:00', 'b']]) {
      await runMeetingPipeline({ vault, llm: plain.llm, config: cfg, now: () => NOW }, { meta: makeMeta({ project: '알파', startTime: t, fingerprint: fp }), transcript: reviewTranscript() });
    }
    const r = routeLlm({ signals: () => extraction() });
    const { deps } = makeDeps(r.llm, { rootFolder: ROOT, reviewIntel: { enabled: false, myProjects: [] } }, vault);
    const items = await previewReviewBackfill(deps);
    expect(items.map((i) => [i.name, i.hasSignals, i.skip])).toEqual([
      ['2026-11-30 1600 주간회의', false, null],
      ['2026-11-30 1000 주간회의', false, null],
    ]);
    const res = await runReviewBackfill(deps, items.map((i) => i.path));
    expect(res.failed).toEqual([]);
    expect(res.done).toEqual([items[1].path, items[0].path]);
    expect(res.calls).toBe(2);
    expect(res.signals).toBe(6);
    expect(vault.files.has(signalNotePath(ROOT, '2026-11-30 1000 주간회의'))).toBe(true);
    // the second meeting saw the criteria of the first
    expect(userText(r.calls[1])).toContain('- 성공 지표: 성공을 판단할 지표가 정의되어 있는가');
    expect(res.undo?.files.map((f) => f.path)).toEqual(expect.arrayContaining([P.criteria]));
    const restored = await undoRecorded(vault, res.undo!);
    expect(restored.restored.length).toBeGreaterThan(0);
    expect(vault.files.has(signalNotePath(ROOT, '2026-11-30 1000 주간회의'))).toBe(false);
  });

  it('createPreReview uses the app settings', async () => {
    const { vault } = await vaultWithSignals();
    const r = routeLlm({ preReview: () => preReviewJson });
    const { deps } = makeDeps(r.llm, { rootFolder: ROOT }, vault);
    const res = await createPreReview(deps, '베타');
    expect(vault.files.has(res.path)).toBe(true);
    expect(notesConfig(deps.settings).reviewIntel?.enabled).toBe(false);
  });
});
