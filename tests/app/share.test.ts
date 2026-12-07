import { describe, expect, it } from 'vitest';
import {
  adviseAttached,
  applyAdvice,
  askMeeting,
  assignSpeakers,
  attachAsked,
  copyForGpt,
  glossaryTerms,
  listSpeakers,
  loadMeeting,
  loadSpeakers,
  mergeTerms,
  pasteAnswer,
  processPastedTranscript,
  reviseAdviceFor,
} from '../../src/app';
import { adviceChange, CLOVA_TEXT, makeDeps, promptText, routingLlm, type FakeBehavior } from './helpers';

async function seed(behavior: FakeBehavior = {}, project = '알파') {
  const r = routingLlm(behavior);
  const made = makeDeps(r.llm);
  const res = await processPastedTranscript(made.deps, {
    text: CLOVA_TEXT,
    title: '주간회의',
    project,
    attendees: ['김하늘'],
    startedAt: new Date(2026, 10, 30, 14, 0, 0),
  });
  return { ...r, ...made, meetingPath: res.notePath, res };
}

const addDecision = (text = '베타 출시는 1월로 확정') =>
  adviceChange({
    kind: 'add_decision',
    text,
    rationale: '회의에서 직접 확정',
    evidence: [{ quote: '베타 출시는 1월로 가야 합니다', timestamp: '00:01:10' }],
  });

describe('processPastedTranscript', () => {
  it('parses speaker/time headers and writes the notes', async () => {
    const s = await seed();
    expect(s.meetingPath).toBe('R2P/Meetings/2026/11/2026-11-30 1400 주간회의.md');
    const t = s.vault.get('R2P/Transcripts/2026/11/2026-11-30 1400 주간회의 (transcript).md');
    expect(t).toContain('김하늘');
    expect(t).toContain('source: import');
    expect(s.res.parseWarnings).toEqual([]);
    expect(s.count.transcribe).toBe(0);
  });

  it('falls back to plain text without speakers and reports the parser warning', async () => {
    const { llm } = routingLlm();
    const { deps } = makeDeps(llm);
    const r = await processPastedTranscript(deps, {
      text: '그냥 메모처럼 적힌 회의 내용입니다.\n두 번째 줄입니다.',
      title: '메모',
      attendees: [],
      startedAt: new Date(2026, 10, 30, 9, 0, 0),
    });
    expect(r.parseWarnings.length).toBeGreaterThan(0);
    expect(r.notePath).toContain('메모');
  });

  it('rejects empty text', async () => {
    const { llm } = routingLlm();
    const { deps } = makeDeps(llm);
    await expect(
      processPastedTranscript(deps, { text: '  \n ', title: 't', attendees: [], startedAt: new Date() }),
    ).rejects.toThrow('비어');
  });
});

describe('copyForGpt', () => {
  it('builds summary, transcript, summary+context and transcript subsets from the stored notes', async () => {
    const s = await seed();
    const summary = await copyForGpt(s.deps, s.meetingPath, { kind: 'summary' });
    expect(summary).toContain('# 회의: 주간회의');
    const transcript = await copyForGpt(s.deps, s.meetingPath, { kind: 'transcript' });
    expect(transcript).toContain('이바다: 베타 출시는 1월로 가야 합니다.');
    const ctx = await copyForGpt(s.deps, s.meetingPath, { kind: 'summary+context' });
    expect(ctx).toContain('프로젝트 맥락: 알파');
    const range = await copyForGpt(s.deps, s.meetingPath, { kind: 'transcript-range', fromSec: 60, toSec: 120 });
    expect(range).toContain('베타 출시는 1월로');
    expect(range).not.toContain('알파 일정부터');
    const sp = await copyForGpt(s.deps, s.meetingPath, { kind: 'transcript-speakers', speakers: ['이바다'] });
    expect(sp).toContain('이바다');
    expect(sp).not.toContain('김하늘:');
  });

  it('is read-only', async () => {
    const s = await seed();
    const before = new Map(s.vault.files);
    await copyForGpt(s.deps, s.meetingPath, { kind: 'summary+context' });
    expect(new Map(s.vault.files)).toEqual(before);
  });
});

describe('pasteAnswer / applyAdvice', () => {
  const pasted = {
    text: '## 요약\n- 베타 출시는 1월로 확정',
    origin: { kind: 'pasted', source: 'chatgpt', label: null } as const,
    question: '요약해줘',
    model: null,
  };

  it('attaches the answer, advises, and applies nothing to the project until approval', async () => {
    const s = await seed({ advice: () => ({ advice: '대체로 일치합니다.', changes: [addDecision()] }) });
    const projectBefore = s.vault.get('R2P/Projects/알파/알파.md');
    const r = await pasteAnswer(s.deps, { meetingPath: s.meetingPath, ...pasted });
    expect(r.adviceError).toBeNull();
    expect(r.advice?.changes).toHaveLength(1);
    expect(r.advice?.prose).toContain('일치');
    const doc = (await loadMeeting(s.deps, s.meetingPath)).doc;
    expect(doc.analyses).toHaveLength(1);
    expect(doc.analyses[0].text).toContain('베타 출시는 1월로 확정');
    expect(s.vault.get('R2P/Projects/알파/알파.md')).toBe(projectBefore);
  });

  it('applyAdvice with no approved ids writes nothing', async () => {
    const s = await seed({ advice: () => ({ advice: 'x', changes: [addDecision()] }) });
    const r = await pasteAnswer(s.deps, { meetingPath: s.meetingPath, ...pasted });
    const before = new Map(s.vault.files);
    s.vault.writes.length = 0;
    const res = await applyAdvice(s.deps, r.advice!, []);
    expect(res.applied).toEqual([]);
    expect(s.vault.writes).toEqual([]);
    expect(new Map(s.vault.files)).toEqual(before);
  });

  it('applies only the checked item', async () => {
    const s = await seed({
      advice: () => ({
        advice: 'x',
        changes: [addDecision('베타 출시는 1월로 확정'), addDecision('두 번째 결정은 선택하지 않는다')],
      }),
    });
    const r = await pasteAnswer(s.deps, { meetingPath: s.meetingPath, ...pasted });
    const [first, second] = r.advice!.changes;
    const res = await applyAdvice(s.deps, r.advice!, [first.id]);
    expect(res.applied).toEqual([first.id]);
    const project = s.vault.get('R2P/Projects/알파/알파.md');
    expect(project).toContain('베타 출시는 1월로 확정');
    expect(project).not.toContain('두 번째 결정은 선택하지 않는다');
    expect(second.id).not.toBe(first.id);
  });

  it('keeps the stored answer and reports adviceError when the advise call fails; retry works', async () => {
    let fail = true;
    const s = await seed({ advice: () => (fail ? new Error('advice down') : { advice: '재시도 성공', changes: [] }) });
    const r = await pasteAnswer(s.deps, { meetingPath: s.meetingPath, ...pasted });
    expect(r.advice).toBeNull();
    expect(r.adviceError).toContain('advice');
    expect((await loadMeeting(s.deps, s.meetingPath)).doc.analyses).toHaveLength(1);
    fail = false;
    const again = await adviseAttached(s.deps, s.meetingPath, r.entry.id);
    expect(again.prose).toBe('재시도 성공');
  });

  it('re-runs the advice with a follow-up instruction (revision 1) using the previous conversation', async () => {
    const s = await seed({
      advice: (_req, n) => ({ advice: n === 0 ? '첫 조언' : '수정된 조언', changes: n === 0 ? [addDecision()] : [] }),
    });
    const r = await pasteAnswer(s.deps, { meetingPath: s.meetingPath, ...pasted });
    const revised = await reviseAdviceFor(s.deps, r.advice!, '이건 결정이 아니라 의견이야');
    expect(revised.revision).toBe(1);
    expect(revised.prose).toBe('수정된 조언');
    expect(revised.changes).toEqual([]);
    const last = s.calls[s.calls.length - 1];
    expect(promptText(last)).toContain('이건 결정이 아니라 의견이야');
  });

  it('rejects empty pasted text', async () => {
    const s = await seed();
    await expect(pasteAnswer(s.deps, { meetingPath: s.meetingPath, ...pasted, text: '  ' })).rejects.toThrow();
  });
});

describe('askMeeting', () => {
  it('uses the chosen model and scope, and the answer can be attached + advised', async () => {
    const s = await seed({ ask: () => '결정은 베타 출시 1월입니다.' });
    const a = await askMeeting(s.deps, { meetingPath: s.meetingPath, question: '결정이 뭐야?', scope: 'transcript', model: 'claude-test' });
    expect(a.answer).toContain('베타');
    expect(a.model).toBe('claude-test');
    expect(a.scope).toBe('transcript');
    const askReq = s.calls[s.calls.length - 1];
    expect(askReq.model).toBe('claude-test');
    expect(promptText(askReq)).toContain('베타 출시는 1월로 가야 합니다');

    const att = await attachAsked(s.deps, s.meetingPath, a);
    expect(att.entry.origin).toMatchObject({ kind: 'asked', model: 'claude-test', scope: 'transcript' });
    expect(att.advice).not.toBeNull();
  });

  it('defaults to the configured advise model and rejects an empty question', async () => {
    const s = await seed();
    await askMeeting(s.deps, { meetingPath: s.meetingPath, question: '요약?', scope: 'summary' });
    expect(s.calls[s.calls.length - 1].model).toBe(s.deps.settings.llm.adviseModel);
    await expect(askMeeting(s.deps, { meetingPath: s.meetingPath, question: ' ', scope: 'summary' })).rejects.toThrow();
  });
});

describe('assignSpeakers', () => {
  async function seedLabeled() {
    const r = routingLlm();
    const made = makeDeps(r.llm);
    const res = await processPastedTranscript(made.deps, {
      text: '화자 1 00:05\n알파 일정부터 확인하겠습니다 오늘은.\n\n화자 2 01:10\n베타 출시는 1월로 가야 합니다 정말로.\n\n화자 1 02:10\n그럼 그렇게 확정하죠 이번 주 안에 공유합니다.',
      title: '라벨회의',
      project: '알파',
      attendees: [],
      startedAt: new Date(2026, 10, 30, 14, 0, 0),
    });
    return { ...made, meetingPath: res.notePath };
  }

  it('lists speakers with samples', async () => {
    const s = await seedLabeled();
    const sp = await loadSpeakers(s.deps, s.meetingPath);
    expect(sp.map((x) => x.label)).toEqual(['화자 1', '화자 2']);
    expect(sp[0].utterances).toBe(2);
    expect(sp[0].samples.length).toBeGreaterThan(0);
    expect(listSpeakers({ utterances: [], durationSec: 0, model: '', source: 'import', gaps: [] })).toEqual([]);
  });

  it('rewrites the transcript note with real names and creates a People stub', async () => {
    const s = await seedLabeled();
    const tp = 'R2P/Transcripts/2026/11/2026-11-30 1400 라벨회의 (transcript).md';
    const r = await assignSpeakers(s.deps, s.meetingPath, { '화자 1': ' 박구름 ', '화자 2': '' });
    expect(r.renamed).toEqual({ '화자 1': '박구름' });
    expect(r.written).toEqual([tp]);
    const text = s.vault.get(tp);
    expect(text).toContain('박구름');
    expect(text).not.toContain('화자 1');
    expect(text).toContain('화자 2');
    expect(text).toContain('type: transcript');
    expect(r.peopleCreated).toEqual(['박구름']);
    expect(s.vault.files.has('R2P/People/박구름.md')).toBe(true);
    // the renamed transcript is what clipboard export now sees
    expect(await copyForGpt(s.deps, s.meetingPath, { kind: 'transcript' })).toContain('박구름: 알파 일정부터');
  });

  it('keeps multi-line blocks when renaming', async () => {
    const s = await seedLabeled();
    const tp = 'R2P/Transcripts/2026/11/2026-11-30 1400 라벨회의 (transcript).md';
    await s.vault.write(tp, (s.vault.get(tp) ?? '').replace('알파 일정부터 확인하겠습니다 오늘은.', '알파 일정부터\n확인하겠습니다 오늘은.'));
    await assignSpeakers(s.deps, s.meetingPath, { '화자 2': '이바다' });
    expect(s.vault.get(tp)).toContain('알파 일정부터\n확인하겠습니다 오늘은.');
  });

  it('is a no-op for empty input and rejects unknown labels', async () => {
    const s = await seedLabeled();
    s.vault.writes.length = 0;
    expect(await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '  ' })).toEqual({ renamed: {}, written: [], peopleCreated: [], peopleTrashed: [], warnings: [] });
    expect(s.vault.writes).toEqual([]);
    await expect(assignSpeakers(s.deps, s.meetingPath, { '없는 화자': '홍길동' })).rejects.toThrow('전사에 없는');
  });
});

describe('hints', () => {
  it('extracts glossary terms and skips the template line', () => {
    expect(glossaryTerms('- 용어: 설명')).toEqual([]);
    expect(glossaryTerms('- 스프린트: 두 주\n* **에이전트**: 도우미\n- 단독 용어\n')).toEqual(['스프린트', '에이전트', '단독 용어']);
  });
  it('merges without duplicates and caps the list', () => {
    expect(mergeTerms(['A', 'b'], ['a', 'C', ' '])).toEqual(['A', 'b', 'C']);
    expect(mergeTerms(Array.from({ length: 100 }, (_, i) => `t${i}`))).toHaveLength(60);
  });
});
