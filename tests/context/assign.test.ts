import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { FakeLlm, jsonResult } from '../llm/fakeLlm';
import { makeMeta, makeTranscript, rawSummaryJson } from '../llm/fixtures';
import { InvalidInputError, appendAnalysis, promoteAnalysisToCanonical, readMeetingDoc } from '../../src/vault';
import { assignMeetingProject, moveMeetingProject } from '../../src/context/assign';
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

  it('moves a meeting between two real projects', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '베타' }),
      transcript: makeTranscript(),
    });
    const r = await moveMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    expect(r.from).toBe('베타');
    expect(r.project).toBe('알파');
    expect(r.created).toBe(true);
    expect(r.unfiled).toBe(false);
    expect(r.removal.join('\n')).toContain('‘베타’');
    const doc = (await readMeetingDoc(v, MEETING)).frontmatter;
    expect(doc.project).toBe('알파');
    expect(doc.movingFrom).toBeNull();
    expect(v.get(MEETING)).not.toContain('moving_from');
    const a = (await readProjectContext(v, ROOT, '알파'))!;
    expect(a.meetings).toEqual([{ date: '2026-11-30', name: NAME }]);
    expect(a.actions.map((x) => x.id)).toEqual(['a-20261130-1400-1']);
    expect(a.decisions.map((d) => d.text)).toEqual(['베타 출시는 1월로 한다']);
    const b = (await readProjectContext(v, ROOT, '베타'))!;
    expect(b.meetings).toEqual([]);
    expect(b.actions).toEqual([]);
    expect(b.decisions).toEqual([]);
    expect(v.get(`${ROOT}/00 Context/Index.md`)).toContain(`- [[${NAME}]] · 알파`);
  });

  it('keeps done ticks and does not revive an action the user deleted in the old project', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '베타' }),
      transcript: makeTranscript(),
    });
    const betaPath = `${ROOT}/Projects/베타/베타.md`;
    const text = v.get(betaPath);
    // tick the action done in the old project
    v.files.set(betaPath, text.replace(/- \[ \] (.*\^a-20261130-1400-1)/, '- [x] $1'));
    expect(v.get(betaPath)).toMatch(/- \[x\] .*\^a-20261130-1400-1/);
    await moveMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    const a = (await readProjectContext(v, ROOT, '알파'))!;
    expect(a.actions.find((x) => x.id === 'a-20261130-1400-1')?.done).toBe(true);

    // a second meeting whose action the user removed from the old project does not come back
    const v2 = new FakeVault();
    await processMeeting(deps(v2, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '베타' }),
      transcript: makeTranscript(),
    });
    v2.files.set(betaPath, v2.get(betaPath).split('\n').filter((l) => !l.includes('^a-20261130-1400-1')).join('\n'));
    await moveMeetingProject(deps(v2, new FakeLlm([ctxResp()])), MEETING, '알파');
    expect((await readProjectContext(v2, ROOT, '알파'))!.actions).toEqual([]);
  });

  it('unfiles a meeting to Unsorted and a second call changes nothing', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '베타' }),
      transcript: makeTranscript(),
    });
    const r = await moveMeetingProject(deps(v, new FakeLlm([])), MEETING, 'Unsorted');
    expect(r.unfiled).toBe(true);
    expect(r.from).toBe('베타');
    expect((await readMeetingDoc(v, MEETING)).frontmatter.project).toBe('Unsorted');
    expect((await readProjectContext(v, ROOT, '베타'))!.meetings).toEqual([]);
    const n = v.writes.length;
    const again = await moveMeetingProject(deps(v, new FakeLlm([])), MEETING, 'Unsorted');
    expect(again.from).toBeNull();
    expect(v.writes.length).toBe(n);
  });

  it('an interrupted move is finished by calling it again', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '베타' }),
      transcript: makeTranscript(),
    });
    const betaPath = `${ROOT}/Projects/베타/베타.md`;
    // fail when the old project note is written (after the marker and the transplant)
    v.failOnWrite = (path) => path === betaPath;
    await expect(moveMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파')).rejects.toThrow();
    const mid = (await readMeetingDoc(v, MEETING)).frontmatter;
    expect(mid.project).toBe('알파');
    expect(mid.movingFrom).toBe('베타');
    v.failOnWrite = null;
    const r = await moveMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    expect(r.from).toBe('베타');
    expect((await readMeetingDoc(v, MEETING)).frontmatter.movingFrom).toBeNull();
    expect((await readProjectContext(v, ROOT, '베타'))!.meetings).toEqual([]);
    const a = (await readProjectContext(v, ROOT, '알파'))!;
    expect(a.meetings).toHaveLength(1);
    expect(a.actions).toHaveLength(1);
    expect(a.decisions).toHaveLength(1);
  });

  /** A meeting filed in 베타 whose derived action the user then deleted there. */
  async function betaWithDeletedAction(): Promise<FakeVault> {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '베타' }),
      transcript: makeTranscript(),
    });
    const betaPath = `${ROOT}/Projects/베타/베타.md`;
    const lines = v.get(betaPath).split(/\r?\n/);
    v.files.set(betaPath, lines.filter((l) => !l.includes('^a-20261130-1400-1')).join('\n'));
    return v;
  }
  const ALPHA = `${ROOT}/Projects/알파/알파.md`;
  const BETA = `${ROOT}/Projects/베타/베타.md`;

  it('a move interrupted while the target is filed does not resurrect a deleted action and equals an uninterrupted move', async () => {
    const clean = await betaWithDeletedAction();
    await moveMeetingProject(deps(clean, new FakeLlm([ctxResp()])), MEETING, '알파');

    const v = await betaWithDeletedAction();
    let alphaWrites = 0;
    v.failOnWrite = (path) => path === ALPHA && ++alphaWrites >= 3; // the context update on the target
    const first = await moveMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    // M4: not reported as finished, marker and old project stay
    expect(first.context).toBeNull();
    expect(first.warnings.join('\n')).toContain('이동을 마치지 못했습니다');
    expect((await readMeetingDoc(v, MEETING)).frontmatter.movingFrom).toBe('베타');
    expect((await readProjectContext(v, ROOT, '베타'))!.meetings).toHaveLength(1);
    v.failOnWrite = null;
    await moveMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    expect((await readProjectContext(v, ROOT, '알파'))!.actions).toEqual([]);
    expect((await readMeetingDoc(v, MEETING)).frontmatter.movingFrom).toBeNull();
    expect(v.get(ALPHA)).toBe(clean.get(ALPHA));
    expect(v.get(BETA)).toBe(clean.get(BETA));
    expect(v.get(MEETING)).toBe(clean.get(MEETING));
  });

  it('a move interrupted after the old project was cleaned changes nothing when it is resumed', async () => {
    const v = await betaWithDeletedAction();
    let meetingWrites = 0;
    v.failOnWrite = (path) => path === MEETING && ++meetingWrites >= 2; // the marker removal
    await expect(moveMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파')).rejects.toThrow();
    expect((await readMeetingDoc(v, MEETING)).frontmatter.movingFrom).toBe('베타');
    expect((await readProjectContext(v, ROOT, '베타'))!.meetings).toEqual([]);
    v.failOnWrite = null;
    const alpha = v.get(ALPHA);
    const beta = v.get(BETA);
    const llm = new FakeLlm([]);
    await moveMeetingProject(deps(v, llm), MEETING, '알파');
    expect(llm.calls).toHaveLength(0);
    expect(v.get(ALPHA)).toBe(alpha);
    expect(v.get(BETA)).toBe(beta);
    expect((await readProjectContext(v, ROOT, '알파'))!.actions).toEqual([]);
    expect((await readMeetingDoc(v, MEETING)).frontmatter.movingFrom).toBeNull();
  });

  it('refuses another target while a move is pending, and writes nothing', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '베타' }),
      transcript: makeTranscript(),
    });
    let n = 0;
    v.failOnWrite = (path) => path === ALPHA && ++n >= 3;
    await moveMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    v.failOnWrite = null;
    expect((await readMeetingDoc(v, MEETING)).frontmatter.movingFrom).toBe('베타');
    const writes = v.writes.length;
    for (const other of ['감마', '베타', 'Unsorted']) {
      await expect(moveMeetingProject(deps(v, new FakeLlm([])), MEETING, other)).rejects.toBeInstanceOf(InvalidInputError);
    }
    expect(v.writes.length).toBe(writes);
  });

  it('warns and still moves when the old project note is missing', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '베타' }),
      transcript: makeTranscript(),
    });
    v.files.delete(`${ROOT}/Projects/베타/베타.md`);
    const r = await moveMeetingProject(deps(v, new FakeLlm([ctxResp()])), MEETING, '알파');
    expect(r.warnings.join('\n')).toContain('원래 프로젝트 노트(‘베타’)를 찾지 못해');
    expect((await readMeetingDoc(v, MEETING)).frontmatter.project).toBe('알파');
    expect((await readProjectContext(v, ROOT, '알파'))!.meetings).toHaveLength(1);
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
