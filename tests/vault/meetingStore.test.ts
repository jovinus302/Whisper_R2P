import { describe, expect, it } from 'vitest';
import { findBlocks } from '../../src/vault/blocks';
import { newAction } from '../../src/vault/actions';
import type { MeetingMeta } from '../../src/types';
import {
  appendAnalysis,
  listMeetings,
  promoteAnalysisToCanonical,
  readMeetingDoc,
  readTranscriptForMeeting,
  resolveMeetingName,
  setMeetingAttendees,
  setSummaryStale,
  writeMeetingNotes,
} from '../../src/vault/meetingStore';
import {
  CanonicalLockedError,
  InvalidInputError,
  NoteNotFoundError,
  NoteParseError,
  VaultWriteError,
} from '../../src/vault/model';
import { parseFrontmatter, patchFrontmatter } from '../../src/vault/yaml';
import { FakeVault } from './fakeVault';
import { MEETING_NAME, MEETING_PATH, META, NOW, ROOT, TRANSCRIPT, TRANSCRIPT_PATH, makeInput, makeSummary } from './fixtures';

/** Text with frontmatter and managed-block contents removed: what must never change. */
function outsideBlocks(text: string): string {
  const fm = parseFrontmatter(text);
  const body = fm.present ? fm.body : text;
  let out = '';
  let pos = 0;
  for (const b of findBlocks(body)) {
    out += body.slice(pos, b.contentStart);
    pos = b.contentEnd;
  }
  return out + body.slice(pos);
}

function block(text: string, name: string): string {
  const b = findBlocks(text).find((x) => x.name === name);
  if (!b) throw new Error(`no block ${name}`);
  return b.content;
}

function frontmatterOf(text: string): string {
  const fm = parseFrontmatter(text);
  return text.slice(0, fm.bodyStart);
}

async function seeded(over = {}): Promise<{ vault: FakeVault; result: Awaited<ReturnType<typeof writeMeetingNotes>> }> {
  const vault = new FakeVault();
  const result = await writeMeetingNotes(vault, ROOT, makeInput(over));
  return { vault, result };
}

describe('writeMeetingNotes: new meeting', () => {
  it('writes transcript, meeting note, then people stubs, in that order', async () => {
    const { vault, result } = await seeded();
    expect(vault.writes).toEqual([TRANSCRIPT_PATH, MEETING_PATH, 'R2P/People/이바다.md', 'R2P/People/홍길동.md']);
    expect(result.written).toEqual(vault.writes);
    expect(result).toMatchObject({
      meetingPath: MEETING_PATH,
      meetingNote: MEETING_NAME,
      transcriptPath: TRANSCRIPT_PATH,
      transcriptReused: false,
      replacedCanonical: false,
      peopleCreated: ['이바다', '홍길동'],
      warnings: [],
    });
    expect(vault.folders.has('R2P/Meetings/2026/11')).toBe(true);
    expect(vault.folders.has('R2P/Transcripts/2026/11')).toBe(true);
  });

  it('assigns final action ids and writes a parseable structured canonical', async () => {
    const { vault, result } = await seeded();
    expect(result.summary?.actionItems.map((a) => a.id)).toEqual(['a-20261130-1400-1', 'a-20261130-1400-2']);
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.canonical?.format).toBe('structured');
    expect(doc.canonical?.origin).toEqual({ kind: 'pipeline', model: 'gpt-5.4', at: '2026-11-30T16:30:00' });
    expect(doc.canonical?.summary?.actionItems.map((a) => a.id)).toEqual(['a-20261130-1400-1', 'a-20261130-1400-2']);
    expect(doc.frontmatter.status).toBe('auto');
    expect(doc.frontmatter.project).toBe('알파');
    expect(doc.frontmatter.attendees).toEqual(['김하늘', '이바다']);
    expect(doc.frontmatter.transcript).toBe(`${MEETING_NAME} (transcript)`);
    expect(doc.warnings).toEqual([]);
  });

  it('uses detected attendees when none were given and marks them inferred', async () => {
    const { vault } = await seeded({ meta: { ...META, attendees: ['화자1', '화자2'] }, summary: makeSummary({ attendeesDetected: ['이바다', '화자3'] }) });
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.frontmatter.attendees).toEqual(['이바다']);
    expect(doc.frontmatter.attendeesInferred).toBe(true);
  });

  it('infers an attendee only from a real speaker label, not from a name that only appears in the text', async () => {
    const transcript = {
      ...makeInput().transcript,
      utterances: [
        { startSec: 5, speaker: '김하늘', text: '시작하겠습니다.' },
        { startSec: 40, speaker: '화자2', text: '가나다 파트장 들어왔습니다.' },
      ],
    };
    const { vault, result } = await seeded({
      transcript,
      meta: { ...META, attendees: [] },
      summary: makeSummary({ attendeesDetected: ['김하늘', '가나다 파트장'] }),
    });
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.frontmatter.attendees).toEqual(['김하늘']);
    expect(doc.frontmatter.attendeesInferred).toBe(true);
    expect(result.peopleCreated).not.toContain('가나다 파트장');
  });

  it('creates no People note for a guessed attendee', async () => {
    const { vault, result } = await seeded({ meta: { ...META, attendees: [] }, summary: makeSummary({ attendeesDetected: ['이바다'], actionItems: [] }) });
    expect((await readMeetingDoc(vault, MEETING_PATH)).frontmatter.attendeesInferred).toBe(true);
    expect(result.peopleCreated).toEqual([]);
    expect(vault.files.has(`${ROOT}/People/이바다.md`)).toBe(false);
  });

  it('falls back to the transcript duration when meta has none', async () => {
    const { vault } = await seeded({ meta: { ...META, durationMin: undefined } });
    expect((await readMeetingDoc(vault, MEETING_PATH)).frontmatter.durationMin).toBe(74);
  });

  it('writes a placeholder canonical when the summary is null', async () => {
    const { vault, result } = await seeded({ summary: null, summaryFailure: '모델 응답 시간 초과\n재시도 필요' });
    expect(result.summary).toBeNull();
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.canonical?.origin.kind).toBe('placeholder');
    expect(doc.canonical?.format).toBe('markdown');
    expect(doc.canonical?.markdown).toBe('요약을 생성하지 못했습니다: 모델 응답 시간 초과 재시도 필요\n\n전사 노트를 확인하거나 다시 정리를 실행하세요.');
    expect(vault.files.has(TRANSCRIPT_PATH)).toBe(true);
  });

  it('saveTranscript=false writes no transcript note and no transcript key', async () => {
    const { vault, result } = await seeded({ saveTranscript: false });
    expect(vault.files.has(TRANSCRIPT_PATH)).toBe(false);
    expect([...vault.files.keys()].some((k) => k.includes('Transcripts'))).toBe(false);
    expect(result.transcriptPath).toBeNull();
    const text = vault.get(MEETING_PATH);
    expect(text).not.toMatch(/^transcript:/m);
    expect((await readMeetingDoc(vault, MEETING_PATH)).frontmatter.transcript).toBeNull();
    expect(await readTranscriptForMeeting(vault, ROOT, await readMeetingDoc(vault, MEETING_PATH))).toBeNull();
  });

  it('works with an empty transcript', async () => {
    const vault = new FakeVault();
    const r = await writeMeetingNotes(vault, ROOT, makeInput({ transcript: { ...TRANSCRIPT, utterances: [], durationSec: 0 }, meta: { ...META, durationMin: undefined } }));
    expect(r.meetingPath).toBe(MEETING_PATH);
    expect(vault.get(MEETING_PATH)).not.toMatch(/^duration_min:/m);
  });

  it('works with an empty root folder', async () => {
    const vault = new FakeVault();
    const r = await writeMeetingNotes(vault, '', makeInput());
    expect(r.meetingPath).toBe(`Meetings/2026/11/${MEETING_NAME}.md`);
    expect(vault.writes[0]).toBe(`Transcripts/2026/11/${MEETING_NAME} (transcript).md`);
  });
});

describe('writeMeetingNotes: failures and retries', () => {
  it('a failing meeting-note write throws VaultWriteError, leaves the transcript, and a retry adopts it', async () => {
    const vault = new FakeVault();
    vault.failOnWrite = (path) => path === MEETING_PATH;
    let err: unknown;
    try {
      await writeMeetingNotes(vault, ROOT, makeInput());
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(VaultWriteError);
    expect((err as VaultWriteError).path).toBe(MEETING_PATH);
    expect((err as VaultWriteError).written).toEqual([TRANSCRIPT_PATH]);
    expect(vault.files.has(MEETING_PATH)).toBe(false);
    expect(vault.files.has(TRANSCRIPT_PATH)).toBe(true);
    expect(vault.writes).toEqual([TRANSCRIPT_PATH]); // no people stubs after a failed commit

    const orphan = vault.get(TRANSCRIPT_PATH);
    vault.failOnWrite = null;
    const retry = await writeMeetingNotes(vault, ROOT, makeInput());
    expect(retry.meetingNote).toBe(MEETING_NAME);
    expect(retry.transcriptReused).toBe(true);
    expect(retry.transcriptPath).toBe(TRANSCRIPT_PATH);
    expect(vault.get(TRANSCRIPT_PATH)).toBe(orphan);
    expect(vault.writes.filter((w) => w === TRANSCRIPT_PATH)).toHaveLength(1);
    expect(vault.writes.filter((w) => w === MEETING_PATH)).toHaveLength(1);
    const meetings = [...vault.files.keys()].filter((k) => k.startsWith('R2P/Meetings/'));
    expect(meetings).toEqual([MEETING_PATH]);
    expect((await readMeetingDoc(vault, MEETING_PATH)).frontmatter.transcript).toBe(`${MEETING_NAME} (transcript)`);
  });

  it('a failing transcript write throws before anything else is written', async () => {
    const vault = new FakeVault();
    vault.failOnWrite = (path) => path === TRANSCRIPT_PATH;
    await expect(writeMeetingNotes(vault, ROOT, makeInput())).rejects.toMatchObject({ name: 'VaultWriteError', path: TRANSCRIPT_PATH, written: [] });
    expect(vault.files.size).toBe(0);
  });

  it('a failing people stub is a warning, not a failure', async () => {
    const vault = new FakeVault();
    vault.failOnWrite = (path) => path.startsWith('R2P/People/이바다');
    const r = await writeMeetingNotes(vault, ROOT, makeInput());
    expect(r.peopleCreated).toEqual(['홍길동']);
    expect(r.warnings.join(' ')).toContain('이바다');
    expect(vault.files.has(MEETING_PATH)).toBe(true);
  });

  it('a different fingerprint gets (2) names for both notes', async () => {
    const vault = new FakeVault();
    await writeMeetingNotes(vault, ROOT, makeInput());
    const second = await writeMeetingNotes(vault, ROOT, makeInput({ meta: { ...META, fingerprint: 'fp-0002' } }));
    expect(second.meetingNote).toBe(`${MEETING_NAME} (2)`);
    expect(second.meetingPath).toBe(`R2P/Meetings/2026/11/${MEETING_NAME} (2).md`);
    expect(second.transcriptPath).toBe(`R2P/Transcripts/2026/11/${MEETING_NAME} (2) (transcript).md`);
    expect(second.transcriptReused).toBe(false);
    expect(second.summary?.actionItems[0].id).toBe('a-20261130-1400-k2-1');
    expect(vault.files.size).toBeGreaterThanOrEqual(4);
  });

  it('never adopts a transcript that has no matching fingerprint, and never overwrites a meeting', async () => {
    const vault = new FakeVault();
    await writeMeetingNotes(vault, ROOT, makeInput());
    const before = vault.get(MEETING_PATH);
    const noFp = await writeMeetingNotes(vault, ROOT, makeInput({ meta: { ...META, fingerprint: undefined } }));
    expect(noFp.meetingNote).toBe(`${MEETING_NAME} (2)`);
    expect(vault.get(MEETING_PATH)).toBe(before);
  });

  it('resolveMeetingName reports adoption only for an orphan transcript with the same fingerprint', async () => {
    const vault = new FakeVault();
    expect(await resolveMeetingName(vault, ROOT, META)).toEqual({ name: MEETING_NAME, adoptTranscript: false });
    vault.failOnWrite = (p) => p === MEETING_PATH;
    await expect(writeMeetingNotes(vault, ROOT, makeInput())).rejects.toThrow(VaultWriteError);
    expect(await resolveMeetingName(vault, ROOT, META)).toEqual({ name: MEETING_NAME, adoptTranscript: true });
    expect(await resolveMeetingName(vault, ROOT, { ...META, fingerprint: 'other' })).toEqual({ name: `${MEETING_NAME} (2)`, adoptTranscript: false });
  });

  it('rejects an invalid meeting date before writing', async () => {
    const vault = new FakeVault();
    await expect(writeMeetingNotes(vault, ROOT, makeInput({ meta: { ...META, date: '2026-13-40' } }))).rejects.toThrow(InvalidInputError);
    expect(vault.writes).toEqual([]);
  });
});

describe('writeMeetingNotes: reprocess', () => {
  const MEMO = '\n내 메모 입니다 😀  \n- 줄 끝 공백  \n';

  async function withUserEdits(): Promise<{ vault: FakeVault; edited: string }> {
    const { vault } = await seeded();
    const edited = vault.get(MEETING_PATH).replace('# 주간회의\n', '# 주간회의\n\n내가 쓴 소개 문단  \n').replace(/## 메모\n\n$/, `## 메모\n${MEMO}`);
    vault.files.set(MEETING_PATH, edited);
    return { vault, edited };
  }

  it('replaces only the canonical, keeps user bytes, preserves the old canonical in history, continues action ids', async () => {
    const { vault, edited } = await withUserEdits();
    const transcriptBefore = vault.get(TRANSCRIPT_PATH);
    vault.writes.length = 0;
    const newSummary = makeSummary({
      summary: ['재정리한 요약'],
      actionItems: [newAction({ task: '새 액션 하나', owner: '이바다' }), newAction({ task: '새 액션 둘', owner: '홍길동' })],
    });
    const r = await writeMeetingNotes(vault, ROOT, makeInput({ summary: newSummary, summaryModel: 'gpt-5.5', reprocessPath: MEETING_PATH, now: new Date(2026, 11, 1, 9, 0, 0) }));

    expect(vault.writes).toEqual([MEETING_PATH]);
    expect(vault.get(TRANSCRIPT_PATH)).toBe(transcriptBefore);
    expect(r.replacedCanonical).toBe(true);
    expect(r.transcriptReused).toBe(false);
    expect(r.summary?.actionItems.map((a) => a.id)).toEqual(['a-20261130-1400-3', 'a-20261130-1400-4']);

    const after = vault.get(MEETING_PATH);
    expect(outsideBlocks(after)).toBe(outsideBlocks(edited));
    expect(after).toContain('내가 쓴 소개 문단  \n');
    expect(after).toContain(`## 메모\n${MEMO}`);
    expect(block(after, 'analyses')).toBe(block(edited, 'analyses'));

    const fmBefore = parseFrontmatter(edited).data;
    const fmAfter = parseFrontmatter(after).data;
    expect(fmAfter.summary_model).toBe('gpt-5.5');
    expect({ ...fmAfter, summary_model: undefined }).toEqual({ ...fmBefore, summary_model: undefined });

    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.canonical?.summary?.summary).toEqual(['재정리한 요약']);
    expect(doc.history).toHaveLength(1);
    expect(doc.history[0]).toMatchObject({ id: 'h-20261201-1', reason: 'reprocess', replacedAt: '2026-12-01T09:00:00' });
    expect(doc.history[0].previous.summary?.summary).toEqual(['알파 출시 일정을 논의했다.']);
    expect(doc.history[0].previous.origin).toEqual({ kind: 'pipeline', model: 'gpt-5.4', at: '2026-11-30T16:30:00' });
  });

  it('stacks history newest first on repeated reprocessing', async () => {
    const { vault } = await seeded();
    await writeMeetingNotes(vault, ROOT, makeInput({ summary: makeSummary({ summary: ['둘째'] }), reprocessPath: MEETING_PATH, now: new Date(2026, 11, 1, 9, 0, 0) }));
    await writeMeetingNotes(vault, ROOT, makeInput({ summary: makeSummary({ summary: ['셋째'] }), reprocessPath: MEETING_PATH, now: new Date(2026, 11, 1, 10, 0, 0) }));
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.history.map((h) => h.id)).toEqual(['h-20261201-2', 'h-20261201-1']);
    expect(doc.history[0].previous.summary?.summary).toEqual(['둘째']);
    expect(doc.history[1].previous.summary?.summary).toEqual(['알파 출시 일정을 논의했다.']);
    expect(doc.canonical?.summary?.summary).toEqual(['셋째']);
  });

  it('does not record a placeholder canonical in history', async () => {
    const { vault } = await seeded({ summary: null, summaryFailure: '실패' });
    await writeMeetingNotes(vault, ROOT, makeInput({ reprocessPath: MEETING_PATH, now: new Date(2026, 11, 1, 9, 0, 0) }));
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.history).toEqual([]);
    expect(doc.canonical?.origin.kind).toBe('pipeline');
  });

  it('refuses a reviewed note without force, with zero writes; force succeeds', async () => {
    const { vault } = await seeded();
    vault.files.set(MEETING_PATH, vault.get(MEETING_PATH).replace('status: auto', 'status: reviewed'));
    vault.writes.length = 0;
    const before = vault.get(MEETING_PATH);
    await expect(writeMeetingNotes(vault, ROOT, makeInput({ reprocessPath: MEETING_PATH }))).rejects.toBeInstanceOf(CanonicalLockedError);
    expect(vault.writes).toEqual([]);
    expect(vault.get(MEETING_PATH)).toBe(before);

    await writeMeetingNotes(vault, ROOT, makeInput({ reprocessPath: MEETING_PATH, force: true, summary: makeSummary({ summary: ['강제'] }) }));
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.frontmatter.status).toBe('reviewed');
    expect(doc.canonical?.summary?.summary).toEqual(['강제']);
    expect(doc.history).toHaveLength(1);
  });

  it('only rewrites attendees when they were inferred', async () => {
    const inferred = await seeded({ meta: { ...META, attendees: [] }, summary: makeSummary({ attendeesDetected: ['김하늘'] }) });
    await writeMeetingNotes(inferred.vault, ROOT, makeInput({ meta: { ...META, attendees: [] }, summary: makeSummary({ attendeesDetected: ['이바다'] }), reprocessPath: MEETING_PATH }));
    expect((await readMeetingDoc(inferred.vault, MEETING_PATH)).frontmatter.attendees).toEqual(['이바다']);

    const explicit = await seeded();
    await writeMeetingNotes(explicit.vault, ROOT, makeInput({ meta: { ...META, attendees: ['박구름'] }, reprocessPath: MEETING_PATH }));
    expect((await readMeetingDoc(explicit.vault, MEETING_PATH)).frontmatter.attendees).toEqual(['김하늘', '이바다']);
  });

  it('throws NoteNotFoundError / NoteParseError without writing', async () => {
    const vault = new FakeVault();
    await expect(writeMeetingNotes(vault, ROOT, makeInput({ reprocessPath: MEETING_PATH }))).rejects.toBeInstanceOf(NoteNotFoundError);
    vault.files.set(MEETING_PATH, '# 그냥 노트\n');
    await expect(writeMeetingNotes(vault, ROOT, makeInput({ reprocessPath: MEETING_PATH }))).rejects.toBeInstanceOf(NoteParseError);
    expect(vault.writes).toEqual([]);
  });

  it('refuses to replace an unparseable canonical block (no silent loss)', async () => {
    const { vault } = await seeded();
    vault.files.set(MEETING_PATH, vault.get(MEETING_PATH).replace(/<!-- r2p:meta [^\n]*-->/, '<!-- r2p:meta {broken} -->'));
    vault.writes.length = 0;
    await expect(writeMeetingNotes(vault, ROOT, makeInput({ reprocessPath: MEETING_PATH }))).rejects.toBeInstanceOf(NoteParseError);
    expect(vault.writes).toEqual([]);
  });

  it('keeps a user-added block-free section even when blocks were deleted by the user (recreates canonical after the title)', async () => {
    const { vault } = await seeded();
    const text = vault.get(MEETING_PATH);
    const noCanonical = text.replace(/<!-- r2p:begin canonical -->[\s\S]*?<!-- r2p:end canonical -->\n\n/, '');
    vault.files.set(MEETING_PATH, noCanonical);
    await writeMeetingNotes(vault, ROOT, makeInput({ reprocessPath: MEETING_PATH, summary: makeSummary({ summary: ['복구'] }) }));
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.canonical?.summary?.summary).toEqual(['복구']);
    expect(doc.history).toEqual([]);
    expect(vault.get(MEETING_PATH)).toContain('# 주간회의\n\n<!-- r2p:begin canonical -->');
  });
});

describe('appendAnalysis', () => {
  const entry = (text: string, over = {}) => ({
    origin: { kind: 'pasted' as const, source: 'chatgpt' as const, label: null },
    question: '결정사항은?',
    date: '2026-12-01T09:00:00',
    model: null,
    text,
    ...over,
  });

  it('assigns sequential ids and leaves everything else byte-identical', async () => {
    const { vault } = await seeded();
    const before = vault.get(MEETING_PATH);
    vault.writes.length = 0;
    const first = await appendAnalysis(vault, MEETING_PATH, entry('첫 번째 답\n\n\n'));
    const mid = vault.get(MEETING_PATH);
    const second = await appendAnalysis(vault, MEETING_PATH, entry('두 번째 답', { date: '2026-12-01T10:00:00' }));
    const third = await appendAnalysis(vault, MEETING_PATH, entry('다른 날', { date: '2026-12-02T10:00:00' }));
    expect([first.entry.id, second.entry.id, third.entry.id]).toEqual(['an-20261201-1', 'an-20261201-2', 'an-20261202-1']);
    expect(first.entry.text).toBe('첫 번째 답');
    expect(first.written).toEqual([MEETING_PATH]);
    expect(vault.writes).toEqual([MEETING_PATH, MEETING_PATH, MEETING_PATH]);

    const after = vault.get(MEETING_PATH);
    expect(frontmatterOf(after)).toBe(frontmatterOf(before));
    expect(outsideBlocks(after)).toBe(outsideBlocks(before));
    expect(block(after, 'canonical')).toBe(block(before, 'canonical'));
    expect(block(after, 'history')).toBe(block(before, 'history'));
    // existing entry bytes are never re-rendered
    expect(block(after, 'analyses').startsWith(block(mid, 'analyses'))).toBe(true);

    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.analyses.map((a) => a.id)).toEqual(['an-20261201-1', 'an-20261201-2', 'an-20261202-1']);
    expect(doc.analyses.map((a) => a.text)).toEqual(['첫 번째 답', '두 번째 답', '다른 날']);
  });

  it('round-trips text with headings, a code fence, an HTML comment and the literal end marker', async () => {
    const { vault } = await seeded();
    const nasty = [
      '# 제목',
      '## 소제목',
      '```ts',
      'const x = "<!-- r2p:end analyses -->";',
      '```',
      '<!-- 그냥 주석 -->',
      '<!-- r2p:end analyses -->',
      '<!-- r2p:entry-end an-20261201-1 -->',
      '  들여쓴 줄  ',
      '> 인용',
      '끝',
    ].join('\n');
    await appendAnalysis(vault, MEETING_PATH, entry(nasty));
    const text = vault.get(MEETING_PATH);
    expect(findBlocks(text).map((b) => b.name)).toEqual(['canonical', 'analyses', 'history']);
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.warnings).toEqual([]);
    expect(doc.analyses).toHaveLength(1);
    expect(doc.analyses[0].text).toBe(nasty);
    expect(doc.analyses[0].question).toBe('결정사항은?');
  });

  it('normalises CRLF input and rejects empty text without writing', async () => {
    const { vault } = await seeded();
    vault.writes.length = 0;
    const r = await appendAnalysis(vault, MEETING_PATH, entry('줄1\r\n줄2\r\n'));
    expect(r.entry.text).toBe('줄1\n줄2');
    await expect(appendAnalysis(vault, MEETING_PATH, entry('  \r\n\n '))).rejects.toBeInstanceOf(InvalidInputError);
    expect(vault.writes).toHaveLength(1);
  });

  it('recreates a missing analyses block before the history heading', async () => {
    const { vault } = await seeded();
    vault.files.set(MEETING_PATH, vault.get(MEETING_PATH).replace(/## 추가 분석\n\n<!-- r2p:begin analyses -->\n<!-- r2p:end analyses -->\n\n/, ''));
    await appendAnalysis(vault, MEETING_PATH, entry('복구된 답'));
    const text = vault.get(MEETING_PATH);
    expect(text).toMatch(/## 추가 분석\n\n<!-- r2p:begin analyses -->[\s\S]*<!-- r2p:end analyses -->\n\n## 정리 이력/);
    expect((await readMeetingDoc(vault, MEETING_PATH)).analyses).toHaveLength(1);
  });

  it('refuses malformed notes and unknown paths without writing', async () => {
    const { vault } = await seeded();
    vault.files.set(MEETING_PATH, vault.get(MEETING_PATH) + '\n<!-- r2p:begin analyses -->\n<!-- r2p:end analyses -->\n');
    vault.writes.length = 0;
    await expect(appendAnalysis(vault, MEETING_PATH, entry('x'))).rejects.toBeInstanceOf(NoteParseError);
    await expect(appendAnalysis(vault, 'R2P/Meetings/2026/11/없음.md', entry('x'))).rejects.toBeInstanceOf(NoteNotFoundError);
    expect(vault.writes).toEqual([]);
  });

  it('keeps user text placed between and inside entries area untouched', async () => {
    const { vault } = await seeded();
    await appendAnalysis(vault, MEETING_PATH, entry('하나'));
    vault.files.set(MEETING_PATH, vault.get(MEETING_PATH).replace('## 정리 이력', '내가 사이에 적은 글\n\n## 정리 이력'));
    const before = vault.get(MEETING_PATH);
    await appendAnalysis(vault, MEETING_PATH, entry('둘'));
    expect(outsideBlocks(vault.get(MEETING_PATH))).toBe(outsideBlocks(before));
  });
});

describe('promoteAnalysisToCanonical', () => {
  const pasted = (text: string, model: string | null = null) => ({
    origin: { kind: 'pasted' as const, source: 'claude' as const, label: null },
    question: null,
    date: '2026-12-01T09:00:00',
    model,
    text,
  });

  it('keeps the previous canonical in history, makes the analysis text canonical, keeps the analysis', async () => {
    const { vault } = await seeded();
    const added = await appendAnalysis(vault, MEETING_PATH, pasted('## 새 정리\n- 다른 해석\n<!-- r2p:end canonical -->'));
    const before = vault.get(MEETING_PATH);
    const oldDoc = await readMeetingDoc(vault, MEETING_PATH);
    vault.writes.length = 0;

    const r = await promoteAnalysisToCanonical(vault, MEETING_PATH, added.entry.id, new Date(2026, 11, 2, 11, 0, 0));
    expect(r).toEqual({ meetingPath: MEETING_PATH, historyId: 'h-20261202-1', written: [MEETING_PATH] });
    expect(vault.writes).toEqual([MEETING_PATH]);

    const after = vault.get(MEETING_PATH);
    expect(outsideBlocks(after)).toBe(outsideBlocks(before));
    expect(block(after, 'analyses')).toBe(block(before, 'analyses'));
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.warnings).toEqual([]);
    expect(doc.canonical).toEqual({
      origin: { kind: 'promoted', analysisId: added.entry.id, from: added.entry.origin, model: null, at: '2026-12-02T11:00:00' },
      format: 'markdown',
      markdown: '## 새 정리\n- 다른 해석\n<!-- r2p:end canonical -->',
      summary: null,
    });
    expect(doc.history).toHaveLength(1);
    expect(doc.history[0]).toMatchObject({ id: 'h-20261202-1', reason: 'promote', replacedAt: '2026-12-02T11:00:00' });
    expect(doc.history[0].previous).toEqual(oldDoc.canonical);
    expect(doc.analyses).toEqual(oldDoc.analyses);
    expect(parseFrontmatter(after).data.summary_model).toBe('external:claude');
    expect(parseFrontmatter(after).data.status).toBe('auto');
  });

  it('works on a reviewed note (the approval is the force) and uses the analysis model when known', async () => {
    const { vault } = await seeded();
    vault.files.set(MEETING_PATH, vault.get(MEETING_PATH).replace('status: auto', 'status: reviewed'));
    const a = await appendAnalysis(vault, MEETING_PATH, pasted('승격할 답', 'gpt-5.4'));
    await promoteAnalysisToCanonical(vault, MEETING_PATH, a.entry.id, NOW);
    const text = vault.get(MEETING_PATH);
    expect(parseFrontmatter(text).data.summary_model).toBe('gpt-5.4');
    expect(parseFrontmatter(text).data.status).toBe('reviewed');
  });

  it('stacks history on repeated promotions, newest first, and keeps the first canonical reachable', async () => {
    const { vault } = await seeded();
    const first = (await readMeetingDoc(vault, MEETING_PATH)).canonical;
    const a = await appendAnalysis(vault, MEETING_PATH, pasted('답 A'));
    const b = await appendAnalysis(vault, MEETING_PATH, pasted('답 B', null));
    await promoteAnalysisToCanonical(vault, MEETING_PATH, a.entry.id, new Date(2026, 11, 2, 9, 0, 0));
    await promoteAnalysisToCanonical(vault, MEETING_PATH, b.entry.id, new Date(2026, 11, 2, 10, 0, 0));
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(doc.history.map((h) => h.id)).toEqual(['h-20261202-2', 'h-20261202-1']);
    expect(doc.history[0].previous.markdown).toBe('답 A');
    expect(doc.history[1].previous).toEqual(first);
    expect(doc.canonical?.markdown).toBe('답 B');
    expect(doc.analyses).toHaveLength(2);
  });

  it('does not add history when the current canonical is a placeholder', async () => {
    const { vault } = await seeded({ summary: null, summaryFailure: '실패' });
    const a = await appendAnalysis(vault, MEETING_PATH, pasted('대체 정리'));
    const r = await promoteAnalysisToCanonical(vault, MEETING_PATH, a.entry.id, NOW);
    expect(r.historyId).toBeNull();
    expect((await readMeetingDoc(vault, MEETING_PATH)).history).toEqual([]);
  });

  it('fails loudly for an unknown analysis id, without writing', async () => {
    const { vault } = await seeded();
    vault.writes.length = 0;
    const before = vault.get(MEETING_PATH);
    await expect(promoteAnalysisToCanonical(vault, MEETING_PATH, 'an-20261201-9', NOW)).rejects.toBeInstanceOf(InvalidInputError);
    expect(vault.writes).toEqual([]);
    expect(vault.get(MEETING_PATH)).toBe(before);
  });

  it('a failing write leaves the note untouched', async () => {
    const { vault } = await seeded();
    const a = await appendAnalysis(vault, MEETING_PATH, pasted('답'));
    const before = vault.get(MEETING_PATH);
    vault.failOnWrite = () => true;
    await expect(promoteAnalysisToCanonical(vault, MEETING_PATH, a.entry.id, NOW)).rejects.toBeInstanceOf(VaultWriteError);
    expect(vault.get(MEETING_PATH)).toBe(before);
  });
});

describe('readTranscriptForMeeting', () => {
  it('reads and parses the transcript note, never writing', async () => {
    const { vault } = await seeded();
    vault.writes.length = 0;
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    const t = await readTranscriptForMeeting(vault, ROOT, doc);
    expect(t?.utterances.map((u) => u.speaker)).toEqual(['김하늘', '이바다', null]);
    expect(t?.durationSec).toBe(4452);
    expect(vault.writes).toEqual([]);
  });
  it('falls back to the transcript named in the frontmatter', async () => {
    const { vault } = await seeded();
    const renamed = `R2P/Transcripts/2026/11/${MEETING_NAME} (2) (transcript).md`;
    vault.files.set(renamed, vault.get(TRANSCRIPT_PATH));
    vault.files.delete(TRANSCRIPT_PATH);
    const text = vault.get(MEETING_PATH).replace(`[[${MEETING_NAME} (transcript)]]`, `[[${MEETING_NAME} (2) (transcript)]]`);
    vault.files.set(MEETING_PATH, text);
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect(await readTranscriptForMeeting(vault, ROOT, doc)).not.toBeNull();
  });
  it('returns null when absent', async () => {
    const { vault } = await seeded();
    vault.files.delete(TRANSCRIPT_PATH);
    expect(await readTranscriptForMeeting(vault, ROOT, await readMeetingDoc(vault, MEETING_PATH))).toBeNull();
  });
});

describe('readMeetingDoc', () => {
  it('throws NoteNotFoundError for a missing note', async () => {
    await expect(readMeetingDoc(new FakeVault(), 'x.md')).rejects.toBeInstanceOf(NoteNotFoundError);
  });
});

describe('listMeetings', () => {
  it('lists newest first across months and years, ignoring non-meeting files', async () => {
    const mk = (m: MeetingMeta) => m;
    void mk;
    const vault = new FakeVault({
      'R2P/Meetings/2025/12/2025-12-31 0900 연말회의.md': '',
      'R2P/Meetings/2026/01/2026-01-05 1000 새해회의.md': '',
      'R2P/Meetings/2026/11/2026-11-30 1400 주간회의.md': '',
      'R2P/Meetings/2026/11/2026-11-30 1400 주간회의 (2).md': '',
      'R2P/Meetings/2026/11/2026-11-02 주간회의.md': '',
      'R2P/Meetings/2026/11/README.md': '',
      'R2P/Meetings/2026/11/2026-11-09 메모.txt': '',
      'R2P/Meetings/2027/02/2027-02-01 0800 내년회의.md': '',
      'R2P/Meetings/2010/01/2010-01-01 1000 너무오래.md': '',
      'Other/Meetings/2026/11/2026-11-30 1400 남의것.md': '',
    });
    const refs = await listMeetings(vault, ROOT, NOW);
    expect(refs.map((r) => r.name)).toEqual([
      '2027-02-01 0800 내년회의',
      '2026-11-30 1400 주간회의 (2)',
      '2026-11-30 1400 주간회의',
      '2026-11-02 주간회의',
      '2026-01-05 1000 새해회의',
      '2025-12-31 0900 연말회의',
    ]);
    expect(refs[0]).toEqual({ name: '2027-02-01 0800 내년회의', path: 'R2P/Meetings/2027/02/2027-02-01 0800 내년회의.md', date: '2027-02-01' });
    expect((await listMeetings(vault, ROOT, NOW, 20)).map((r) => r.name)).toContain('2010-01-01 1000 너무오래');
    expect(await listMeetings(new FakeVault(), ROOT, NOW)).toEqual([]);
  });
});

describe('setMeetingAttendees', () => {
  it('replaces the list with wikilinks for names and plain generic labels, and clears the AI-guess flag', async () => {
    const { vault } = await seeded();
    vault.files.set(MEETING_PATH, patchFrontmatter(vault.get(MEETING_PATH), [['attendees_inferred', true]]));
    const r = await setMeetingAttendees(vault, MEETING_PATH, ['김하늘', '이준', '김하늘', '화자 1']);
    expect(r.written).toEqual([MEETING_PATH]);
    const text = vault.get(MEETING_PATH);
    expect(text).toContain('[[김하늘]]');
    expect(text).toContain('[[이준]]');
    expect(text).not.toContain('[[화자 1]]');
    expect(text).toContain('attendees_inferred: false');
    expect((await readMeetingDoc(vault, MEETING_PATH)).frontmatter.attendees).toEqual(['김하늘', '이준', '화자 1']);
  });

  it('writes nothing when the list and the flag already match, and writes when only the flag differs', async () => {
    const { vault } = await seeded();
    await setMeetingAttendees(vault, MEETING_PATH, ['김하늘', '이준']);
    vault.writes.length = 0;
    expect((await setMeetingAttendees(vault, MEETING_PATH, ['김하늘', '이준'])).written).toEqual([]);
    expect(vault.writes).toEqual([]);
    vault.files.set(MEETING_PATH, patchFrontmatter(vault.get(MEETING_PATH), [['attendees_inferred', true]]));
    expect((await setMeetingAttendees(vault, MEETING_PATH, ['김하늘', '이준'])).written).toEqual([MEETING_PATH]);
    expect(vault.get(MEETING_PATH)).toContain('attendees_inferred: false');
  });
});

describe('summary_speakers flag and setSummaryStale', () => {
  const generic = { ...TRANSCRIPT, utterances: TRANSCRIPT.utterances.map((u, i) => ({ ...u, speaker: i === 0 ? '화자1' : i === 1 ? '화자2' : null })) };

  it('a new note with 2+ speakers and generic labels gets summary_speakers: generic; named ones do not', async () => {
    const a = await seeded({ transcript: generic });
    expect((await readMeetingDoc(a.vault, MEETING_PATH)).frontmatter.summarySpeakers).toBe('generic');
    expect(a.vault.get(MEETING_PATH)).toContain('summary_speakers: generic');
    const b = await seeded();
    expect((await readMeetingDoc(b.vault, MEETING_PATH)).frontmatter.summarySpeakers).toBeUndefined();
    expect(b.vault.get(MEETING_PATH)).not.toContain('summary_speakers');
  });

  it('a reprocess removes the key once the labels are named, and clears summary_stale', async () => {
    const { vault } = await seeded({ transcript: generic });
    vault.files.set(MEETING_PATH, patchFrontmatter(vault.get(MEETING_PATH), [['summary_stale', 'speakers']]));
    await writeMeetingNotes(vault, ROOT, makeInput({ transcript: TRANSCRIPT, reprocessPath: MEETING_PATH }));
    const fm = (await readMeetingDoc(vault, MEETING_PATH)).frontmatter;
    expect(fm.summarySpeakers).toBeUndefined();
    expect(fm.summaryStale).toBeUndefined();
    await writeMeetingNotes(vault, ROOT, makeInput({ transcript: generic, reprocessPath: MEETING_PATH }));
    expect((await readMeetingDoc(vault, MEETING_PATH)).frontmatter.summarySpeakers).toBe('generic');
  });

  it('a placeholder note gets no flag, and a failed re-make leaves the key alone', async () => {
    const p = await seeded({ transcript: generic, summary: null, summaryFailure: '실패' });
    expect(p.vault.get(MEETING_PATH)).not.toContain('summary_speakers');
    const { vault } = await seeded({ transcript: generic });
    await writeMeetingNotes(vault, ROOT, makeInput({ transcript: TRANSCRIPT, summary: null, summaryFailure: '실패', reprocessPath: MEETING_PATH }));
    expect((await readMeetingDoc(vault, MEETING_PATH)).frontmatter.summarySpeakers).toBe('generic');
  });

  it('setSummaryStale does nothing for a placeholder summary, and sets/clears for a real one', async () => {
    const p = await seeded({ summary: null, summaryFailure: '실패' });
    expect(await setSummaryStale(p.vault, MEETING_PATH, 'speakers')).toEqual({ written: [] });
    expect(p.vault.get(MEETING_PATH)).not.toContain('summary_stale');
    const { vault } = await seeded();
    expect((await setSummaryStale(vault, MEETING_PATH, 'speakers')).written).toEqual([MEETING_PATH]);
    expect((await readMeetingDoc(vault, MEETING_PATH)).frontmatter.summaryStale).toBe('speakers');
    expect((await setSummaryStale(vault, MEETING_PATH, null)).written).toEqual([MEETING_PATH]);
    expect((await readMeetingDoc(vault, MEETING_PATH)).frontmatter.summaryStale).toBeUndefined();
  });
});
