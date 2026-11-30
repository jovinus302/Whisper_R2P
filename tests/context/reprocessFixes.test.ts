import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { FakeLlm, jsonResult } from '../llm/fakeLlm';
import { makeMeta, makeTranscript, rawSummaryJson } from '../llm/fixtures';
import { LlmCallError, readMeetingDoc, setMeetingProject } from '../../src/vault';
import type { ContextUpdate } from '../../src/vault';
import { assignMeetingProject } from '../../src/context/assign';
import { listUnsortedMeetings } from '../../src/context/indexNote';
import { processMeeting, runMeetingPipeline, type NotesDeps } from '../../src/context/pipeline';
import { applyContextUpdate, readProjectContext } from '../../src/context/projectStore';
import { CFG, NOW, ROOT, action, summaryOf } from './helpers';

const PROJECT = `${ROOT}/Projects/알파/알파.md`;
const MEETING = `${ROOT}/Meetings/2026/11/2026-11-30 1400 주간회의.md`;
const NAME = '2026-11-30 1400 주간회의';
const DERIVED_ID = 'a-20261130-1400-1';

const summaryResp = (over: Record<string, unknown> = {}) => jsonResult(rawSummaryJson(over));
const ctxResp = (over: Record<string, unknown> = {}) =>
  jsonResult({ resolved: [], updated: [], new_state: '알파는 베타 출시를 1월로 준비 중', ...over });
const openActions = (c: { messages: unknown }): string => {
  const text = JSON.stringify(c.messages);
  const a = text.indexOf('<open_actions>');
  const b = text.indexOf('</open_actions>');
  return a < 0 || b < 0 ? '' : text.slice(a, b);
};
const names = (llm: FakeLlm): string[] => llm.calls.map((c) => c.jsonSchema?.name ?? '?');
const deps = (vault: FakeVault, llm: FakeLlm): NotesDeps => ({ vault, llm, config: CFG, now: () => NOW });
const taskItem = (task: string) => ({ task, owner: '화자1', owner_inferred: true, due: '2026-12-04', timestamps: ['00:03:20'] });

async function seeded(): Promise<FakeVault> {
  const v = new FakeVault();
  await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
    meta: makeMeta({ project: '알파' }),
    transcript: makeTranscript(),
  });
  return v;
}

const reprocess = (v: FakeVault, llm: FakeLlm, over: Record<string, unknown> = {}) =>
  processMeeting(deps(v, llm), { meta: makeMeta(), transcript: makeTranscript(), reprocessPath: MEETING, ...over });

function update(over: Partial<ContextUpdate>): ContextUpdate {
  return {
    project: '알파',
    source: { kind: 'meeting', meetingNote: NAME, meetingDate: '2026-11-30' },
    date: '2026-11-30',
    newState: null,
    addDecisions: [],
    addActions: [],
    resolveActions: [],
    updateActions: [],
    linkMeeting: null,
    ...over,
  };
}

const actionIds = async (v: FakeVault) => (await readProjectContext(v, ROOT, '알파'))!.actions.map((a) => a.id);

describe('F1: reprocess and re-assign only withdraw what the earlier run derived and nobody touched', () => {
  it('an advice action (x- id) and a hand-edited derived action survive a reprocess; an untouched stale one is withdrawn', async () => {
    const v = await seeded();
    await applyContextUpdate(v, CFG, update({ addActions: [action('x-20261130-1', '조언으로 승인된 액션')] }), NOW);
    const r = await reprocess(v, new FakeLlm([summaryResp({ action_items: [taskItem('완전히 다른 새 업무')] }), ctxResp()]));
    expect(r.context?.report.actionsWithdrawn).toEqual([DERIVED_ID]);
    const ids = await actionIds(v);
    expect(ids).toContain('x-20261130-1');
    expect(ids).not.toContain(DERIVED_ID);

    // a derived action edited in the project note is kept when it is no longer derived
    const w = await seeded();
    await w.write(PROJECT, w.get(PROJECT).replace('초안 정리', '초안 정리 후 공유'));
    const r2 = await reprocess(w, new FakeLlm([summaryResp({ action_items: [taskItem('완전히 다른 새 업무')] }), ctxResp()]));
    expect(r2.context?.report.actionsWithdrawn).toEqual([]);
    expect(await actionIds(w)).toContain(DERIVED_ID);
  });

  it('an advice action survives a second assign', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp()])), { meta: makeMeta(), transcript: makeTranscript() });
    await assignMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    await applyContextUpdate(v, CFG, update({ addActions: [action('x-20261130-1', '조언으로 승인된 액션')] }), NOW);
    await assignMeetingProject(deps(v, new FakeLlm([])), MEETING, '알파');
    expect(await actionIds(v)).toEqual(expect.arrayContaining([DERIVED_ID, 'x-20261130-1']));
  });
});

describe('F2 / F9: reprocess does not resurrect or reopen project actions', () => {
  it('an action removed from the project note by hand is not appended again', async () => {
    const v = await seeded();
    const text = v.get(PROJECT);
    await v.write(PROJECT, text.replace(/^- \[ \] 초안 정리.*\n/m, ''));
    expect(await actionIds(v)).toEqual([]);
    const r = await reprocess(v, new FakeLlm([summaryResp(), ctxResp()]));
    expect(r.context?.report.actionsSkippedExisting).toEqual([DERIVED_ID]);
    expect(await actionIds(v)).toEqual([]);
  });

  it('after a later meeting reached the project, brand-new ids stay out of the project note and are reported', async () => {
    const v = await seeded();
    await applyContextUpdate(
      v,
      CFG,
      update({
        source: { kind: 'meeting', meetingNote: '2026-12-05 1000 후속회의', meetingDate: '2026-12-05' },
        date: '2026-12-05',
        linkMeeting: { date: '2026-12-05', name: '2026-12-05 1000 후속회의' },
      }),
      NOW,
    );
    const r = await reprocess(
      v,
      new FakeLlm([summaryResp({ action_items: [taskItem('쪼개진 새 업무 하나'), taskItem('쪼개진 새 업무 둘')] }), ctxResp()]),
    );
    expect(r.context?.report.actionsHeldBack).toHaveLength(2);
    expect(r.context?.report.actionsAdded).toEqual([]);
    expect(r.warnings.join('\n')).toContain('새로 도출된 액션 2건은 프로젝트에 추가하지 않았습니다');
    const doc = await readMeetingDoc(v, MEETING);
    expect(doc.canonical?.summary?.actionItems.map((a) => a.task)).toEqual(['쪼개진 새 업무 하나', '쪼개진 새 업무 둘']);
    expect(await actionIds(v)).not.toEqual(expect.arrayContaining(r.context!.report.actionsHeldBack));
  });
});

describe('F3: the context proposal of a re-run', () => {
  it("does not see the meeting's own actions", async () => {
    const v = await seeded();
    const llm = new FakeLlm([summaryResp(), ctxResp()]);
    await reprocess(v, llm);
    const proposalCall = llm.calls[names(llm).indexOf('context_update')];
    expect(openActions(proposalCall)).not.toContain(DERIVED_ID);
    // a first run of another meeting still sees open actions
    const llm2 = new FakeLlm([summaryResp(), ctxResp()]);
    await processMeeting(deps(v, llm2), { meta: makeMeta({ project: '알파', startTime: '16:00', fingerprint: 'fp-2' }), transcript: makeTranscript() });
    expect(openActions(llm2.calls[1])).toContain(DERIVED_ID);
  });

  it('drops a proposed state when a later meeting already updated the project', async () => {
    const v = await seeded();
    await applyContextUpdate(
      v,
      CFG,
      update({
        source: { kind: 'meeting', meetingNote: '2026-12-05 1000 후속회의', meetingDate: '2026-12-05' },
        date: '2026-12-05',
        newState: '후속회의 이후의 최신 상태',
        linkMeeting: { date: '2026-12-05', name: '2026-12-05 1000 후속회의' },
      }),
      NOW,
    );
    const r = await reprocess(v, new FakeLlm([summaryResp(), ctxResp({ new_state: '오래된 회의가 덮어쓴 상태' })]));
    expect((await readProjectContext(v, ROOT, '알파'))!.state).toBe('후속회의 이후의 최신 상태');
    expect(r.warnings.join('\n')).toContain('프로젝트 상태 변경은 적용하지 않았습니다');
  });
});

describe('F3b: re-assign is idempotent without a model call', () => {
  it('a second assign makes no LLM call and leaves every file byte-identical', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp()])), { meta: makeMeta(), transcript: makeTranscript() });
    await assignMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    const snapshot = new Map(v.files);
    const llm = new FakeLlm([]);
    await assignMeetingProject(deps(v, llm), MEETING, '알파');
    expect(llm.calls).toHaveLength(0);
    expect(v.files.size).toBe(snapshot.size);
    for (const [k, val] of snapshot) expect(v.get(k)).toBe(val);
  });

  it('keeps an action pruned by hand out of a re-sync', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp()])), { meta: makeMeta(), transcript: makeTranscript() });
    await assignMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    await v.write(PROJECT, v.get(PROJECT).replace(/^- \[ \] 초안 정리.*\n/m, ''));
    await assignMeetingProject(deps(v, new FakeLlm([])), MEETING, '알파');
    expect(await actionIds(v)).toEqual([]);
  });
});

describe('F4: a stored choice never overrides the existing note\'s project', () => {
  it('reuse with a stored Unsorted choice keeps project A and still updates its context', async () => {
    const v = await seeded();
    const llm = new FakeLlm([ctxResp()]);
    const r = await runMeetingPipeline(deps(v, llm), {
      meta: makeMeta(),
      transcript: makeTranscript(),
      reprocessPath: MEETING,
      reuse: {
        choice: { project: 'Unsorted', isNew: false, method: 'fallback', confidence: null, reason: '이전 판단' },
        summary: summaryOf(),
        model: 'sum-model',
        warnings: [],
      },
    });
    expect(r.project.project).toBe('알파');
    expect((await readMeetingDoc(v, MEETING)).frontmatter.project).toBe('알파');
    expect(names(llm)).toEqual(['context_update']);
    expect(r.context).not.toBeNull();
  });
});

describe('F5: a failed summary on reprocess leaves the note untouched', () => {
  it('throws the summary error before any write', async () => {
    const v = await seeded();
    const files = new Map(v.files);
    const writes = v.writes.length;
    await expect(reprocess(v, new FakeLlm([new Error('gateway 500')]))).rejects.toBeInstanceOf(LlmCallError);
    expect(v.writes.length).toBe(writes);
    expect(v.get(MEETING)).toBe(files.get(MEETING));
    for (const [k, val] of files) expect(v.get(k)).toBe(val);
  });
});

describe('glossary wiring', () => {
  it('reaches the summarize call', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([summaryResp()]);
    await processMeeting(deps(v, llm), { meta: makeMeta({ project: 'Unsorted' }), transcript: makeTranscript(), glossary: ['알파봇', '베타링크'] });
    const prompt = JSON.stringify(llm.calls[0].messages);
    expect(prompt).toContain('알파봇');
    expect(prompt).toContain('베타링크');
  });
});

describe('listUnsortedMeetings', () => {
  it('compares the project name normalised', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp()])), { meta: makeMeta({ project: 'Unsorted' }), transcript: makeTranscript() });
    await setMeetingProject(v, MEETING, 'unsorted');
    expect((await listUnsortedMeetings(v, CFG, NOW)).map((m) => m.name)).toEqual([NAME]);
  });
});
