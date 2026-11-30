import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { FakeLlm, jsonResult } from '../llm/fakeLlm';
import { makeMeta, makeTranscript, rawSummaryJson } from '../llm/fixtures';
import { InvalidInputError, appendAnalysis, promoteAnalysisToCanonical, readMeetingDoc } from '../../src/vault';
import { assignMeetingProject } from '../../src/context/assign';
import { listUnsortedMeetings } from '../../src/context/indexNote';
import { processMeeting, type NotesDeps } from '../../src/context/pipeline';
import { readProjectContext } from '../../src/context/projectStore';
import { CFG, NOW, ROOT } from './helpers';

const summaryResp = () => jsonResult(rawSummaryJson());
const ctxResp = () => jsonResult({ resolved: [], updated: [], new_state: '알파는 베타 출시를 1월로 준비 중' });
const deps = (vault: FakeVault, llm: FakeLlm): NotesDeps => ({ vault, llm, config: CFG, now: () => NOW });

const MEETING = `${ROOT}/Meetings/2026/11/2026-11-30 1400 주간회의.md`;
const NAME = '2026-11-30 1400 주간회의';

/** An Unsorted meeting (vault has no projects, automatic choice). */
async function inboxMeeting(v = new FakeVault()): Promise<FakeVault> {
  await processMeeting(deps(v, new FakeLlm([summaryResp()])), { meta: makeMeta(), transcript: makeTranscript() });
  return v;
}

function outsideFrontmatter(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n/, '');
}

describe('assignMeetingProject', () => {
  it('Unsorted -> new project: patches the meeting, creates and fills the project note', async () => {
    const v = await inboxMeeting();
    const before = v.get(MEETING);
    const r = await assignMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    expect(r.created).toBe(true);
    expect(r.project).toBe('알파');
    expect(r.written).toContain(MEETING);
    expect(r.written).toContain(`${ROOT}/Projects/알파/알파.md`);
    expect(r.written).toContain(`${ROOT}/Projects/알파/알파 - context pack.md`);

    const after = v.get(MEETING);
    expect(after).toContain('project: "[[알파]]"');
    expect(outsideFrontmatter(after)).toBe(outsideFrontmatter(before));

    const ctx = (await readProjectContext(v, ROOT, '알파'))!;
    expect(ctx.decisions.map((d) => d.text)).toEqual(['베타 출시는 1월로 한다']);
    expect(ctx.actions.map((a) => [a.id, a.sourceNote])).toEqual([['a-20261130-1400-1', NAME]]);
    expect(ctx.meetings).toEqual([{ date: '2026-11-30', name: NAME }]);
    expect(v.get(`${ROOT}/00 Context/Index.md`)).toContain(`- [[${NAME}]] · 알파`);
  });

  it('files into an existing project (normalised match) and is idempotent when run again', async () => {
    const v = await inboxMeeting();
    await assignMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    const snapshot = new Map(v.files);
    const r = await assignMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, ' 알 파 ');
    expect(r.created).toBe(false);
    expect(r.context?.report).toMatchObject({ decisionsAdded: 0, actionsAdded: [], actionsWithdrawn: [] });
    for (const [k, val] of snapshot) expect(v.get(k)).toBe(val);
  });

  it('a promoted canonical only links the meeting', async () => {
    const v = await inboxMeeting();
    const an = await appendAnalysis(v, MEETING, {
      date: '2026-11-30T17:00:00',
      question: null,
      text: '직접 쓴 요약',
      origin: { kind: 'pasted', source: 'other', label: null },
      model: null,
    });
    await promoteAnalysisToCanonical(v, MEETING, an.entry.id, NOW);
    const llm = new FakeLlm([]);
    const r = await assignMeetingProject(deps(v, llm), MEETING, '알파');
    expect(llm.calls).toHaveLength(0);
    const ctx = (await readProjectContext(v, ROOT, '알파'))!;
    expect(ctx.decisions).toEqual([]);
    expect(ctx.actions).toEqual([]);
    expect(ctx.meetings).toHaveLength(1);
    expect(r.created).toBe(true);
  });

  it('refuses to move a meeting between two real projects and writes nothing', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '베타' }),
      transcript: makeTranscript(),
    });
    const n = v.writes.length;
    await expect(assignMeetingProject(deps(v, new FakeLlm([])), MEETING, '알파')).rejects.toBeInstanceOf(InvalidInputError);
    expect(v.writes.length).toBe(n);
    expect((await readMeetingDoc(v, MEETING)).frontmatter.project).toBe('베타');
  });

  it('rejects an empty or Unsorted target', async () => {
    const v = await inboxMeeting();
    const n = v.writes.length;
    for (const bad of ['', '   ', 'Unsorted', '///']) {
      await expect(assignMeetingProject(deps(v, new FakeLlm([])), MEETING, bad)).rejects.toBeInstanceOf(InvalidInputError);
    }
    expect(v.writes.length).toBe(n);
  });
});

describe('listUnsortedMeetings', () => {
  it('returns only unsorted meetings, newest first', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파', startTime: '09:00', fingerprint: 'a' }),
      transcript: makeTranscript(),
    });
    await processMeeting(deps(v, new FakeLlm([summaryResp()])), {
      meta: makeMeta({ project: 'Unsorted', startTime: '10:00', fingerprint: 'b', title: '잡담' }),
      transcript: makeTranscript(),
    });
    await processMeeting(deps(v, new FakeLlm([summaryResp()])), {
      meta: makeMeta({ project: 'Unsorted', startTime: '15:00', fingerprint: 'c', title: '점검', date: '2026-11-29' }),
      transcript: makeTranscript(),
    });
    const list = await listUnsortedMeetings(v, CFG, NOW);
    expect(list.map((m) => m.name)).toEqual(['2026-11-30 1000 잡담', '2026-11-29 1500 점검']);
  });
});
