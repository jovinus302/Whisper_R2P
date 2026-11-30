import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { FakeLlm, jsonResult } from '../llm/fakeLlm';
import { makeMeta, makeTranscript, rawSummaryJson } from '../llm/fixtures';
import type { ContextUpdate } from '../../src/vault';
import { processMeeting, type NotesDeps } from '../../src/context/pipeline';
import { applyContextUpdate, readProjectContext } from '../../src/context/projectStore';
import { CFG, NOW, ROOT, action } from './helpers';

const MEETING = `${ROOT}/Meetings/2026/11/2026-11-30 1400 주간회의.md`;
const NAME = '2026-11-30 1400 주간회의';
const LATER = '2026-12-02 1600 후속회의';
const LATER_ID = 'a-20261202-1600-1';
const EARLIER = '2026-11-28 0900 이전회의';
const EARLIER_ID = 'a-20261128-0900-1';

const summaryResp = (over: Record<string, unknown> = {}) => jsonResult(rawSummaryJson(over));
const ctxResp = (over: Record<string, unknown> = {}) =>
  jsonResult({ resolved: [], updated: [], new_state: '새 상태', ...over });
const deps = (vault: FakeVault, llm: FakeLlm): NotesDeps => ({ vault, llm, config: CFG, now: () => NOW });
const taskItem = (task: string) => ({ task, owner: '화자1', owner_inferred: true, due: '2026-12-04', timestamps: ['00:03:20'] });
const openActions = (c: { messages: unknown }): string => {
  const text = JSON.stringify(c.messages);
  const a = text.indexOf('<open_actions>');
  const b = text.indexOf('</open_actions>');
  return a < 0 || b < 0 ? '' : text.slice(a, b);
};
const proposalCall = (llm: FakeLlm) => llm.calls.find((c) => c.jsonSchema?.name === 'context_update')!;

function update(note: string, date: string, over: Partial<ContextUpdate> = {}): ContextUpdate {
  return {
    project: '알파',
    source: { kind: 'meeting', meetingNote: note, meetingDate: date },
    date,
    newState: null,
    addDecisions: [],
    addActions: [],
    resolveActions: [],
    updateActions: [],
    linkMeeting: { date, name: note },
    ...over,
  };
}

async function seeded(): Promise<FakeVault> {
  const v = new FakeVault();
  await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
    meta: makeMeta({ project: '알파' }),
    transcript: makeTranscript(),
  });
  return v;
}

const addMeeting = (v: FakeVault, note: string, date: string, id: string, task: string) =>
  applyContextUpdate(v, CFG, update(note, date, { addActions: [action(id, task, { sourceNote: note })] }), NOW);

const reprocess = (v: FakeVault, llm: FakeLlm) =>
  processMeeting(deps(v, llm), { meta: makeMeta(), transcript: makeTranscript(), reprocessPath: MEETING });

const byId = async (v: FakeVault, id: string) => (await readProjectContext(v, ROOT, '알파'))!.actions.find((a) => a.id === id);

describe("reprocessing an older meeting does not touch later meetings' actions", () => {
  it('hides later actions from the model; a targeted update/resolve changes nothing', async () => {
    const v = await seeded();
    await addMeeting(v, LATER, '2026-12-02', LATER_ID, '후속 업무 원문');
    const llm = new FakeLlm([
      summaryResp(),
      ctxResp({
        updated: [{ id: LATER_ID, task: '멋대로 바꾼 업무', owner: null, due: null, evidence: '근거' }],
        resolved: [{ id: LATER_ID, evidence: '끝났다고 함' }],
      }),
    ]);
    await reprocess(v, llm);
    expect(openActions(proposalCall(llm))).not.toContain(LATER_ID);
    const later = await byId(v, LATER_ID);
    expect(later?.task).toBe('후속 업무 원문');
    expect(later?.done).toBe(false);
    expect(later?.history).toEqual([]);
  });

  it("still lets an earlier meeting's action be resolved", async () => {
    const v = await seeded();
    await addMeeting(v, EARLIER, '2026-11-28', EARLIER_ID, '이전 업무');
    const llm = new FakeLlm([summaryResp(), ctxResp({ resolved: [{ id: EARLIER_ID, evidence: '완료 보고' }] })]);
    await reprocess(v, llm);
    expect(openActions(proposalCall(llm))).toContain(EARLIER_ID);
    expect((await byId(v, EARLIER_ID))?.done).toBe(true);
  });

  it('keeps an action without a source note visible to the model', async () => {
    const v = await seeded();
    await applyContextUpdate(v, CFG, update(EARLIER, '2026-11-28', { addActions: [action('x-hand-1', '손으로 쓴 업무')] }), NOW);
    const llm = new FakeLlm([summaryResp(), ctxResp({ resolved: [{ id: 'x-hand-1', evidence: '완료' }] })]);
    await reprocess(v, llm);
    expect(openActions(proposalCall(llm))).toContain('x-hand-1');
  });
});

describe('same-day ordering uses the HHmm part of the note name', () => {
  it('a same-day LATER meeting drops the proposed state and holds back new action ids', async () => {
    const v = await seeded();
    await applyContextUpdate(v, CFG, update('2026-11-30 1600 오후회의', '2026-11-30', { newState: '오후 회의 이후 상태' }), NOW);
    const r = await reprocess(
      v,
      new FakeLlm([summaryResp({ action_items: [taskItem('새 업무 하나')] }), ctxResp({ new_state: '오전 회의가 덮어쓴 상태' })]),
    );
    expect((await readProjectContext(v, ROOT, '알파'))!.state).toBe('오후 회의 이후 상태');
    expect(r.warnings.join('\n')).toContain('프로젝트 상태 변경은 적용하지 않았습니다');
    expect(r.context?.report.actionsHeldBack).toHaveLength(1);
    expect(r.context?.report.actionsAdded).toEqual([]);
  });

  it('a same-day EARLIER meeting does not count as later', async () => {
    const v = await seeded();
    await applyContextUpdate(v, CFG, update('2026-11-30 0900 오전회의', '2026-11-30'), NOW);
    const r = await reprocess(
      v,
      new FakeLlm([summaryResp({ action_items: [taskItem('새 업무 하나')] }), ctxResp({ new_state: '재처리된 상태' })]),
    );
    expect((await readProjectContext(v, ROOT, '알파'))!.state).toBe('재처리된 상태');
    expect(r.context?.report.actionsHeldBack).toEqual([]);
  });

  it('a same-day meeting named without a time falls back to the date and is not later', async () => {
    const v = await seeded();
    await applyContextUpdate(v, CFG, update('2026-11-30 별도회의', '2026-11-30'), NOW);
    const r = await reprocess(v, new FakeLlm([summaryResp(), ctxResp({ new_state: '재처리된 상태' })]));
    expect((await readProjectContext(v, ROOT, '알파'))!.state).toBe('재처리된 상태');
    expect(r.warnings.join('\n')).not.toContain('프로젝트 상태 변경은 적용하지 않았습니다');
  });

  it('a later-dated meeting named without a time is still later', async () => {
    const v = await seeded();
    await applyContextUpdate(v, CFG, update('2026-12-01 후속', '2026-12-01', { newState: '후속 상태' }), NOW);
    const r = await reprocess(v, new FakeLlm([summaryResp(), ctxResp({ new_state: '덮어쓴 상태' })]));
    expect((await readProjectContext(v, ROOT, '알파'))!.state).toBe('후속 상태');
    expect(r.warnings.join('\n')).toContain('프로젝트 상태 변경은 적용하지 않았습니다');
  });
});

describe('unchanged behaviour when this meeting is the latest', () => {
  it('applies the proposed state', async () => {
    const v = await seeded();
    await reprocess(v, new FakeLlm([summaryResp(), ctxResp({ new_state: '재처리된 상태' })]));
    const ctx = (await readProjectContext(v, ROOT, '알파'))!;
    expect(ctx.state).toBe('재처리된 상태');
    expect(ctx.lastMeeting).toBe(NAME);
  });
});
