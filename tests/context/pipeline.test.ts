import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { FakeLlm, jsonResult } from '../llm/fakeLlm';
import { makeMeta, makeTranscript, rawSummaryJson } from '../llm/fixtures';
import { LlmCallError, readMeetingDoc, VaultWriteError, CanonicalLockedError } from '../../src/vault';
import { processMeeting, runMeetingPipeline, type NotesDeps } from '../../src/context/pipeline';
import { readProjectContext } from '../../src/context/projectStore';
import { CFG, NOW, ROOT } from './helpers';

const PROJECT = `${ROOT}/Projects/알파/알파.md`;
const PACK = `${ROOT}/Projects/알파/알파 - context pack.md`;
const INDEX = `${ROOT}/00 Context/Index.md`;
const MEETING = `${ROOT}/Meetings/2026/11/2026-11-30 1400 주간회의.md`;
const TRANSCRIPT = `${ROOT}/Transcripts/2026/11/2026-11-30 1400 주간회의 (transcript).md`;

const summaryResp = (over: Record<string, unknown> = {}) => jsonResult(rawSummaryJson(over));
const ctxResp = (over: Record<string, unknown> = {}) =>
  jsonResult({ resolved: [], updated: [], new_state: '알파는 베타 출시를 1월로 준비 중', ...over });
const classifyResp = (over: Record<string, unknown> = {}) =>
  jsonResult({ project: '알파', is_new: false, confidence: 'high', reason: '제목에 알파', ...over });

const names = (llm: FakeLlm): string[] => llm.calls.map((c) => c.jsonSchema?.name ?? '?');

function deps(vault: FakeVault, llm: FakeLlm, now = NOW): NotesDeps {
  return { vault, llm, config: CFG, now: () => now };
}

describe('processMeeting', () => {
  it('meta.project given: no classify call; notes, project context, pack and index are written in order', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([summaryResp(), ctxResp()]);
    const r = await processMeeting(deps(v, llm), { meta: makeMeta({ project: '알파' }), transcript: makeTranscript() });

    expect(names(llm)).toEqual(['meeting_summary', 'context_update']);
    expect(llm.calls[0].model).toBe(CFG.models.summarize);
    expect(llm.calls[1].model).toBe(CFG.models.summarize);
    expect(r.project).toMatchObject({ project: '알파', isNew: true, method: 'meta' });
    expect(r.summaryError).toBeNull();
    expect(r.warnings).toEqual([]);

    // write order: transcript, meeting, project note, index (registry), pack (no People stub: the summary's attendees are guesses)
    const w = r.written;
    const at = (p: string) => w.indexOf(p);
    expect(at(TRANSCRIPT)).toBe(0);
    expect(at(MEETING)).toBe(1);
    expect(at(`${ROOT}/People/이바다.md`)).toBe(-1);
    expect(at(PROJECT)).toBeGreaterThan(1);
    expect(at(PACK)).toBeGreaterThan(at(PROJECT));
    expect(w.indexOf(INDEX)).toBeGreaterThan(at(PROJECT));
    expect(new Set(w).size).toBe(w.length);

    const ctx = (await readProjectContext(v, ROOT, '알파'))!;
    expect(ctx.state).toBe('알파는 베타 출시를 1월로 준비 중');
    expect(ctx.stateSource).toBe('2026-11-30 1400 주간회의');
    expect(ctx.decisions.map((d) => d.text)).toEqual(['베타 출시는 1월로 한다']);
    expect(ctx.actions.map((a) => [a.id, a.sourceNote])).toEqual([['a-20261130-1400-1', '2026-11-30 1400 주간회의']]);
    expect(ctx.meetings).toEqual([{ date: '2026-11-30', name: '2026-11-30 1400 주간회의' }]);
    expect(r.context?.report.decisionsAdded).toBe(1);
    expect(v.get(PACK)).toContain('베타 출시는 1월로 한다');
    expect(v.get(INDEX)).toContain('- [[알파]] — 알파는 베타 출시를 1월로 준비 중 · 열린 액션 1');
    expect(v.get(INDEX)).toContain('- [[2026-11-30 1400 주간회의]] · 알파');

    const doc = await readMeetingDoc(v, MEETING);
    expect(doc.frontmatter.project).toBe('알파');
    expect(doc.canonical?.origin.kind).toBe('pipeline');
    expect(doc.canonical?.summary?.actionItems[0].id).toBe('a-20261130-1400-1');
  });

  it('classify path: light model chooses the project, then the normal flow runs', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파' }),
      transcript: makeTranscript(),
    });
    const llm = new FakeLlm([classifyResp(), summaryResp(), ctxResp({ new_state: '두 번째 상태' })]);
    const r = await processMeeting(deps(v, llm), {
      meta: makeMeta({ startTime: '16:00', fingerprint: 'fp-2', title: '알파 점검' }),
      transcript: makeTranscript(),
    });
    expect(names(llm)).toEqual(['project_choice', 'meeting_summary', 'context_update']);
    expect(llm.calls[0].model).toBe(CFG.models.light);
    expect(String(llm.calls[0].messages[1].content)).toContain('- 알파: 알파는 베타 출시를 1월로 준비 중');
    expect(r.project).toMatchObject({ project: '알파', isNew: false, method: 'llm' });
    const ctx = (await readProjectContext(v, ROOT, '알파'))!;
    expect(ctx.state).toBe('두 번째 상태');
    expect(ctx.stateHistory.map((h) => h.text)).toEqual(['알파는 베타 출시를 1월로 준비 중']);
    // the same decision text from the second meeting is not duplicated
    expect(ctx.decisions).toHaveLength(1);
    expect(r.context?.report.decisionsSkippedDuplicate).toBe(1);
    expect(ctx.meetings.map((m) => m.name)).toEqual(['2026-11-30 1600 알파 점검', '2026-11-30 1400 주간회의']);
    // the summarization prompt of meeting 2 received the project context
    const user = String(llm.calls[1].messages[1].content);
    expect(user).toContain('<project_state>\n알파는 베타 출시를 1월로 준비 중\n</project_state>');
    expect(user).toContain('### 2026-11-30 1400 주간회의');
  });

  it('a later meeting can resolve an earlier open action through the proposal', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파' }),
      transcript: makeTranscript(),
    });
    const llm = new FakeLlm([
      summaryResp({ decisions: [], action_items: [] }),
      ctxResp({ resolved: [{ id: 'a-20261130-1400-1', evidence: '초안 정리를 마쳤다고 보고' }, { id: 'ghost', evidence: 'x' }] }),
    ]);
    const r = await processMeeting(deps(v, llm, new Date(2026, 11, 4, 10, 0, 0)), {
      meta: makeMeta({ date: '2026-12-04', startTime: '10:00', fingerprint: 'fp-3', project: '알파' }),
      transcript: makeTranscript(),
    });
    const ctx = (await readProjectContext(v, ROOT, '알파'))!;
    const a = ctx.actions[0];
    expect([a.done, a.doneDate, a.resolvedIn]).toEqual([true, '2026-12-04', '2026-12-04 1000 주간회의']);
    expect(r.warnings.join('\n')).toContain('ghost');
  });

  it('summary failure: placeholder note, summaryError set, no context update, index still written', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([new Error('gateway 500')]);
    const r = await processMeeting(deps(v, llm), { meta: makeMeta({ project: '알파' }), transcript: makeTranscript() });
    expect(names(llm)).toEqual(['meeting_summary']);
    expect(r.summaryError).toBeInstanceOf(LlmCallError);
    expect(r.meeting.summary).toBeNull();
    expect(r.context).toBeNull();
    expect(await v.exists(PROJECT)).toBe(false);
    expect(await v.exists(PACK)).toBe(false);
    expect(r.written).toContain(TRANSCRIPT);
    expect(r.written).toContain(MEETING);
    expect(r.written).toContain(INDEX);
    const doc = await readMeetingDoc(v, MEETING);
    expect(doc.canonical?.origin.kind).toBe('placeholder');
    expect(doc.canonical?.markdown).toContain('gateway 500');
    expect(v.get(TRANSCRIPT)).toContain('오늘은 알파 일정부터 보겠습니다.');
  });

  it('invalid summary output twice is also a placeholder, not a throw', async () => {
    const v = new FakeVault();
    const r = await processMeeting(deps(v, new FakeLlm([jsonResult({}), jsonResult({})])), {
      meta: makeMeta({ project: '알파' }),
      transcript: makeTranscript(),
    });
    expect(r.summaryError?.code).toBe('llm-output');
    expect((await readMeetingDoc(v, MEETING)).canonical?.origin.kind).toBe('placeholder');
  });

  it('context-update LLM failure: decisions, actions and meeting link still applied, state kept, warning', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([summaryResp(), new Error('timeout')]);
    const r = await processMeeting(deps(v, llm), { meta: makeMeta({ project: '알파' }), transcript: makeTranscript() });
    expect(r.warnings.some((w) => w.includes('프로젝트 상태 갱신 제안 실패'))).toBe(true);
    const ctx = (await readProjectContext(v, ROOT, '알파'))!;
    expect(ctx.state).toBe('');
    expect(ctx.decisions).toHaveLength(1);
    expect(ctx.actions).toHaveLength(1);
    expect(ctx.meetings).toHaveLength(1);
    expect(await v.exists(PACK)).toBe(true);
  });

  it('Unsorted: no project note or context update, index updated', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([classifyResp({ project: null, confidence: 'low' }), summaryResp()]);
    // a registered project exists so the classifier is called
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파', fingerprint: 'fp-0', startTime: '09:00' }),
      transcript: makeTranscript(),
    });
    const projectBefore = v.get(PROJECT);
    const r = await processMeeting(deps(v, llm), {
      meta: makeMeta({ title: '잡담', startTime: '17:00', fingerprint: 'fp-9' }),
      transcript: makeTranscript(),
    });
    expect(names(llm)).toEqual(['project_choice', 'meeting_summary']);
    expect(r.project.project).toBe('Unsorted');
    expect(r.context).toBeNull();
    expect(v.get(PROJECT)).toBe(projectBefore);
    expect(await v.exists(`${ROOT}/Projects/Unsorted/Unsorted.md`)).toBe(false);
    expect(v.get(INDEX)).toContain('- [[2026-11-30 1700 잡담]] · 미분류');
    expect((await readMeetingDoc(v, `${ROOT}/Meetings/2026/11/2026-11-30 1700 잡담.md`)).frontmatter.project).toBe('Unsorted');
    // the context passed to the summarizer is the Unsorted one
    expect(String(llm.calls[1].messages[1].content)).toContain('<project name="미분류">');
  });

  it('classifier failure falls back to Unsorted without failing the pipeline', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파', fingerprint: 'fp-0', startTime: '09:00' }),
      transcript: makeTranscript(),
    });
    const llm = new FakeLlm([new Error('boom'), summaryResp()]);
    const r = await processMeeting(deps(v, llm), {
      meta: makeMeta({ startTime: '18:00', fingerprint: 'fp-8' }),
      transcript: makeTranscript(),
    });
    expect(r.project).toMatchObject({ project: 'Unsorted', method: 'fallback' });
    expect(r.summaryError).toBeNull();
  });

  it('reprocess: updates the project context without duplicating decisions or actions', async () => {
    const v = new FakeVault();
    const first = await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파' }),
      transcript: makeTranscript(),
    });
    const transcriptBefore = v.get(TRANSCRIPT);
    const llm = new FakeLlm([
      summaryResp({ summary: ['다시 정리한 요약이다.'] }),
      ctxResp({ new_state: '다시 정리한 상태' }),
    ]);
    const r = await processMeeting(deps(v, llm, new Date(2026, 11, 1, 9, 0, 0)), {
      meta: makeMeta({ project: undefined }),
      transcript: makeTranscript(),
      reprocessPath: first.meeting.meetingPath,
    });
    expect(names(llm)).toEqual(['meeting_summary', 'context_update']);
    expect(r.project).toMatchObject({ project: '알파', method: 'meta', isNew: false });
    expect(r.meeting.transcriptChange).toBe('none');
    expect(v.get(TRANSCRIPT)).toBe(transcriptBefore);

    const ctx = (await readProjectContext(v, ROOT, '알파'))!;
    expect(ctx.decisions).toHaveLength(1);
    expect(ctx.actions.map((a) => a.id)).toEqual(['a-20261130-1400-1']);
    expect(ctx.meetings).toHaveLength(1);
    expect(ctx.state).toBe('다시 정리한 상태');
    expect(ctx.stateHistory.map((h) => h.text)).toEqual(['알파는 베타 출시를 1월로 준비 중']);
    expect(v.get(PACK)).toContain('다시 정리한 상태');

    const doc = await readMeetingDoc(v, MEETING);
    expect(doc.canonical?.markdown).toContain('다시 정리한 요약이다.');
    expect(doc.history).toHaveLength(1);
    expect(doc.history[0].previous.markdown).toContain('베타 출시를 1월로 정했다.');
    // re-derived actions keep their ids
    expect(doc.canonical?.summary?.actionItems[0].id).toBe('a-20261130-1400-1');
  });

  it('reprocess twice with the same output leaves the project files untouched the second time', async () => {
    const v = new FakeVault();
    const first = await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파' }),
      transcript: makeTranscript(),
    });
    const run = () =>
      processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
        meta: makeMeta(),
        transcript: makeTranscript(),
        reprocessPath: first.meeting.meetingPath,
      });
    await run();
    const snapshot = new Map(v.files);
    const second = await run();
    expect(second.context?.changed).toBe(false);
    for (const [k, val] of snapshot) {
      if (k === MEETING) continue;
      expect(v.get(k)).toBe(val);
    }
    expect((await readMeetingDoc(v, MEETING)).history).toHaveLength(2);
  });

  it('reprocess carries speaker names over to a re-transcription with permuted labels', async () => {
    const v = new FakeVault();
    const named = makeTranscript();
    named.utterances = [
      { startSec: 5, speaker: '김하늘', text: '오늘 안건은 알파 일정입니다 길게 말합니다' },
      { startSec: 40, speaker: '이바다', text: '베타 출시는 1월로 가야 합니다 길게 말합니다' },
      { startSec: 90, speaker: '김하늘', text: '그럼 그렇게 확정하죠 길게 말합니다' },
      { startSec: 140, speaker: '이바다', text: '일정표는 제가 공유하겠습니다 길게 말합니다' },
    ];
    const first = await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파' }),
      transcript: named,
    });
    const labelled = structuredClone(named);
    for (const u of labelled.utterances) u.speaker = u.speaker === '김하늘' ? '화자2' : '화자1';
    const llm = new FakeLlm([summaryResp(), ctxResp()]);
    const transcriptBefore = v.get(TRANSCRIPT);
    const r = await processMeeting(deps(v, llm), {
      meta: makeMeta(),
      transcript: labelled,
      reprocessPath: first.meeting.meetingPath,
    });
    const prompt = String(llm.calls[0].messages[1].content);
    expect(prompt).toContain('김하늘');
    expect(prompt).not.toContain('화자1');
    expect(r.meeting.transcriptChange).toBe('none');
    expect(v.get(TRANSCRIPT)).toBe(transcriptBefore);
    expect(r.warnings.some((w) => w.includes('화자 이름을 자동으로'))).toBe(false);
  });

  it('reprocess excludes the meeting itself from the summary context', async () => {
    const v = new FakeVault();
    const first = await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파' }),
      transcript: makeTranscript(),
    });
    const llm = new FakeLlm([summaryResp(), ctxResp()]);
    await processMeeting(deps(v, llm), { meta: makeMeta(), transcript: makeTranscript(), reprocessPath: first.meeting.meetingPath });
    const user = String(llm.calls[0].messages[1].content);
    expect(user).toContain('<project_state>');
    expect(user).not.toContain('### 2026-11-30 1400 주간회의');
    expect(user).not.toContain('a-20261130-1400-1');
  });

  it('reprocess of a reviewed note without force throws before any write', async () => {
    const v = new FakeVault();
    const first = await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파' }),
      transcript: makeTranscript(),
    });
    v.files.set(MEETING, v.get(MEETING).replace('status: auto', 'status: reviewed'));
    const n = v.writes.length;
    await expect(
      processMeeting(deps(v, new FakeLlm([summaryResp()])), {
        meta: makeMeta(),
        transcript: makeTranscript(),
        reprocessPath: first.meeting.meetingPath,
      }),
    ).rejects.toBeInstanceOf(CanonicalLockedError);
    expect(v.writes.length).toBe(n);
  });

  it('a failed meeting write throws; the retry adopts the transcript and yields exactly one note pair', async () => {
    const v = new FakeVault();
    v.failOnWrite = (p) => p === MEETING;
    const input = { meta: makeMeta({ project: '알파' }), transcript: makeTranscript() };
    await expect(processMeeting(deps(v, new FakeLlm([summaryResp()])), input)).rejects.toBeInstanceOf(VaultWriteError);
    expect(await v.exists(MEETING)).toBe(false);
    expect(await v.exists(PROJECT)).toBe(false);
    expect(await v.exists(TRANSCRIPT)).toBe(true);

    v.failOnWrite = null;
    const r = await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), input);
    expect(r.meeting.transcriptReused).toBe(true);
    expect(r.meeting.meetingNote).toBe('2026-11-30 1400 주간회의');
    const meetingFiles = (await v.list(`${ROOT}/Meetings/2026/11`)).length;
    const transcriptFiles = (await v.list(`${ROOT}/Transcripts/2026/11`)).length;
    expect([meetingFiles, transcriptFiles]).toEqual([1, 1]);
    expect((await readProjectContext(v, ROOT, '알파'))?.decisions).toHaveLength(1);
  });

  it('a failure after the commit point becomes a warning, not a throw', async () => {
    const v = new FakeVault();
    v.failOnWrite = (p) => p === PACK;
    const r = await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '알파' }),
      transcript: makeTranscript(),
    });
    expect(r.warnings.some((w) => w.includes('프로젝트 맥락 갱신 실패'))).toBe(true);
    expect(await v.exists(MEETING)).toBe(true);
    expect(r.written).toContain(PROJECT);
    expect(r.written).toContain(INDEX);
    expect(r.written).not.toContain(PACK);
  });
});

describe('never invents a project', () => {
  it('empty vault + automatic: Unsorted, no project files, suggestion from the summary', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([summaryResp({ new_project: '감마/신규' })]);
    const r = await processMeeting(deps(v, llm), { meta: makeMeta(), transcript: makeTranscript() });
    expect(names(llm)).toEqual(['meeting_summary']);
    expect(r.project).toMatchObject({ project: 'Unsorted', isNew: false, suggestedProject: '감마 신규' });
    expect(r.context).toBeNull();
    expect([...v.files.keys()].some((k) => k.startsWith(`${ROOT}/Projects/`))).toBe(false);
    expect((await readMeetingDoc(v, MEETING)).frontmatter.project).toBe('Unsorted');
    expect(v.get(INDEX)).toContain('- [[2026-11-30 1400 주간회의]] · 미분류');
  });

  it('an explicit new name still creates the project', async () => {
    const v = new FakeVault();
    const r = await processMeeting(deps(v, new FakeLlm([summaryResp(), ctxResp()])), {
      meta: makeMeta({ project: '감마' }),
      transcript: makeTranscript(),
    });
    expect(r.project).toMatchObject({ project: '감마', isNew: true, method: 'meta' });
    expect(await v.exists(`${ROOT}/Projects/감마/감마.md`)).toBe(true);
  });

  it('a legacy stored automatic new-project choice is converted to Unsorted', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([]);
    const r = await runMeetingPipeline(deps(v, llm), {
      meta: makeMeta(),
      transcript: makeTranscript(),
      reuse: {
        choice: { project: '감마', isNew: true, method: 'llm', confidence: 'high', reason: '옛 판단' },
        summary: (await import('./helpers')).summaryOf(),
        model: 'sum-model',
        warnings: [],
      },
    });
    expect(r.summaryReused).toBe(true);
    expect(r.project).toMatchObject({ project: 'Unsorted', isNew: false, method: 'fallback', suggestedProject: '감마' });
    expect(await v.exists(`${ROOT}/Projects/감마/감마.md`)).toBe(false);
  });
});

describe('runMeetingPipeline', () => {
  it('processMeeting and a pass with hooks produce the same writes in the same order', async () => {
    const run = async (hooks: boolean) => {
      const v = new FakeVault();
      const stages: string[] = [];
      const llm = new FakeLlm([summaryResp(), ctxResp()]);
      const input = { meta: makeMeta({ project: '알파' }), transcript: makeTranscript() };
      const r = hooks
        ? await runMeetingPipeline(deps(v, llm), { ...input, onStage: (s) => stages.push(s), onSummary: async () => undefined })
        : await processMeeting(deps(v, llm), input);
      return { written: r.written, stages };
    };
    const a = await run(false);
    const b = await run(true);
    expect(b.written).toEqual(a.written);
    expect(b.stages).toEqual(['summarize', 'write', 'context']);
  });
});

describe('automatic title', () => {
  const AUTO = ROOT + '/Meetings/2026/11/2026-11-30 1400 베타 출시 일정 점검.md';
  const autoMeta = (over = {}) => makeMeta({ title: 'rec 001', autoTitle: true, ...over });

  it('uses the generated title for the note name and frontmatter, with title_auto', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([summaryResp()]);
    const r = await processMeeting(deps(v, llm), { meta: autoMeta(), transcript: makeTranscript() });
    expect(r.meeting.meetingNote).toBe('2026-11-30 1400 베타 출시 일정 점검');
    expect(r.meeting.title).toBe('베타 출시 일정 점검');
    const text = v.get(AUTO);
    expect(text).toMatch(/title: 베타 출시 일정 점검\ntitle_auto: true\n/);
    expect(text).toContain('# 베타 출시 일정 점검');
    expect((await readMeetingDoc(v, AUTO)).frontmatter.titleAuto).toBe(true);
  });

  it('keeps a title the user typed, and the file-name title when the setting is off or the summary failed', async () => {
    const typed = new FakeVault();
    await processMeeting(deps(typed, new FakeLlm([summaryResp()])), { meta: makeMeta(), transcript: makeTranscript() });
    expect(await typed.exists(MEETING)).toBe(true);
    expect(typed.get(MEETING)).not.toContain('title_auto');

    const off = new FakeVault();
    await processMeeting({ ...deps(off, new FakeLlm([summaryResp()])), config: { ...CFG, autoTitle: false } }, { meta: autoMeta(), transcript: makeTranscript() });
    expect(await off.exists(`${ROOT}/Meetings/2026/11/2026-11-30 1400 rec 001.md`)).toBe(true);

    const failed = new FakeVault();
    const llm = new FakeLlm([new LlmCallError('summarize', 'down'), new LlmCallError('summarize', 'down')]);
    const r = await processMeeting(deps(failed, llm), { meta: autoMeta(), transcript: makeTranscript() });
    expect(r.summaryError).not.toBeNull();
    expect(r.meeting.meetingNote).toBe('2026-11-30 1400 rec 001');
  });

  it('a too-short transcript keeps the file-name title without a model call', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([]);
    const t = makeTranscript();
    t.utterances = [{ startSec: 1, speaker: '화자1', text: '네' }];
    const r = await processMeeting(deps(v, llm), { meta: autoMeta(), transcript: t });
    expect(llm.calls).toHaveLength(0);
    expect(r.meeting.meetingNote).toBe('2026-11-30 1400 rec 001');
  });

  it('reprocess in place keeps the existing title and name', async () => {
    const v = new FakeVault();
    const first = await processMeeting(deps(v, new FakeLlm([summaryResp()])), { meta: autoMeta(), transcript: makeTranscript() });
    const r = await runMeetingPipeline(deps(v, new FakeLlm([summaryResp({ meeting_title: '다른 제목' })])), {
      meta: autoMeta(),
      transcript: makeTranscript(),
      reprocessPath: first.meeting.meetingPath,
    });
    expect(r.meeting.meetingPath).toBe(AUTO);
    expect(r.meeting.title).toBe('베타 출시 일정 점검');
    expect(r.titleAuto).toBe(false);
    expect(v.get(AUTO)).toContain('title_auto: true');
  });

  it('onSummary receives the title; a reuse writes the same name with no model call', async () => {
    const v = new FakeVault();
    let stored: import('../../src/context/pipeline').ReusedSummary | null = null;
    await runMeetingPipeline(deps(v, new FakeLlm([summaryResp()])), {
      meta: autoMeta(),
      transcript: makeTranscript(),
      onSummary: async (s) => {
        stored = s;
      },
    });
    expect(stored!.meetingTitle).toBe('베타 출시 일정 점검');
    const v2 = new FakeVault();
    const llm = new FakeLlm([]);
    const r = await runMeetingPipeline(deps(v2, llm), { meta: autoMeta(), transcript: makeTranscript(), reuse: stored });
    expect(llm.calls).toHaveLength(0);
    expect(r.summaryReused).toBe(true);
    expect(r.meeting.meetingNote).toBe('2026-11-30 1400 베타 출시 일정 점검');
  });

  it('a same-minute collision with the same generated title gets the (2) name', async () => {
    const v = new FakeVault();
    await processMeeting(deps(v, new FakeLlm([summaryResp()])), { meta: autoMeta(), transcript: makeTranscript() });
    const r = await processMeeting(deps(v, new FakeLlm([summaryResp()])), { meta: autoMeta({ fingerprint: 'fp-2' }), transcript: makeTranscript() });
    expect(r.meeting.meetingNote).toBe('2026-11-30 1400 베타 출시 일정 점검 (2)');
  });
});

describe('automatic project creation', () => {
  const ON = { ...CFG, autoCreateProject: true };
  const GAMMA = `${ROOT}/Projects/감마 출시/감마 출시.md`;
  const newClassify = (over: Record<string, unknown> = {}) =>
    classifyResp({ project: '감마 출시', is_new: true, confidence: 'high', ...over });
  const newSummary = (name: string | null = '감마 출시') => summaryResp({ new_project: name });
  const unsortedMeta = (over = {}) => makeMeta({ project: '', ...over });

  it('creates the project note, files the meeting and marks both as automatic', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([newClassify(), newSummary(), ctxResp()]);
    const r = await processMeeting({ ...deps(v, llm), config: ON }, { meta: unsortedMeta(), transcript: makeTranscript() });
    expect(names(llm)).toEqual(['project_choice', 'meeting_summary', 'context_update']);
    expect(r.project).toMatchObject({ project: '감마 출시', isNew: true, method: 'llm', autoCreated: true });
    expect(v.get(GAMMA)).toMatch(/auto_created: true/);
    expect(v.get(GAMMA)).toContain('auto_created_from: "[[2026-11-30 1400 주간회의]]"');
    const doc = await readMeetingDoc(v, MEETING);
    expect(doc.frontmatter).toMatchObject({ project: '감마 출시', projectAuto: true });
    expect((await readProjectContext(v, ROOT, '감마 출시'))!.meetings).toHaveLength(1);
  });

  it('stays Unsorted when the setting is off, the summary disagrees or the confidence is medium', async () => {
    const runs: Array<[typeof CFG, FakeLlm]> = [
      // the setting off: the classifier is not asked with an empty vault
      [CFG, new FakeLlm([newSummary()])],
      [ON, new FakeLlm([newClassify(), newSummary('전혀 다른 주제')])],
      [ON, new FakeLlm([newClassify({ confidence: 'medium' }), newSummary()])],
    ];
    for (const [cfg, llm] of runs) {
      const v = new FakeVault();
      const r = await processMeeting({ ...deps(v, llm), config: cfg }, { meta: unsortedMeta(), transcript: makeTranscript() });
      expect(r.project.project).toBe('Unsorted');
      expect(await v.exists(GAMMA)).toBe(false);
      expect(v.get(MEETING)).not.toContain('project_auto');
    }
  });

  it('a stored auto-created choice is kept on resume and creates the note', async () => {
    const v = new FakeVault();
    const llm = new FakeLlm([ctxResp()]);
    const r = await runMeetingPipeline({ ...deps(v, llm), config: ON }, {
      meta: unsortedMeta(),
      transcript: makeTranscript(),
      reuse: {
        choice: { project: '감마 출시', isNew: true, method: 'llm', confidence: 'high', reason: '근거', autoCreated: true },
        summary: (await import('./helpers')).summaryOf(),
        model: 'sum-model',
        warnings: [],
      },
    });
    expect(r.project).toMatchObject({ project: '감마 출시', autoCreated: true });
    expect(v.get(GAMMA)).toContain('auto_created: true');
  });

  it('onSummary receives the decided choice', async () => {
    const v = new FakeVault();
    let got: import('../../src/context/pipeline').ReusedSummary | null = null;
    await runMeetingPipeline({ ...deps(v, new FakeLlm([newClassify(), newSummary(), ctxResp()])), config: ON }, {
      meta: unsortedMeta(),
      transcript: makeTranscript(),
      onSummary: async (s) => {
        got = s;
      },
    });
    expect(got!.choice.autoCreated).toBe(true);
  });
});
