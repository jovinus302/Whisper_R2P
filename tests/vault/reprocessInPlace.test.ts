import { describe, expect, it } from 'vitest';
import { assignActionIds, newAction } from '../../src/vault/actions';
import { textSimilarity } from '../../src/vault/markdown';
import {
  assertReprocessable,
  readMeetingDoc,
  readTranscriptForMeeting,
  setMeetingProject,
  writeMeetingNotes,
} from '../../src/vault/meetingStore';
import { CanonicalLockedError, NoteNotFoundError, NoteParseError, UNSORTED_PROJECT } from '../../src/vault/model';
import { transcriptNotePathForName, versionedTranscriptNoteName } from '../../src/vault/paths';
import { sameTranscript } from '../../src/vault/transcriptNote';
import { parseFrontmatter } from '../../src/vault/yaml';
import { FakeVault } from './fakeVault';
import { MEETING_NAME, MEETING_PATH, META, ROOT, TRANSCRIPT, TRANSCRIPT_PATH, makeInput, makeSummary } from './fixtures';

const LATER = new Date(2026, 11, 1, 9, 0, 0);
const task = (t: string, owner: string | null = '김하늘', id = 'x') => ({ ...newAction({ task: t, owner }), id });

describe('textSimilarity', () => {
  it('is 1 for the same text, high for a rewording, 0 for disjoint or empty text', () => {
    expect(textSimilarity('견적서 발송', '견적서  발송!')).toBe(1);
    expect(textSimilarity('베타 출시를 1월로 한다', '베타 출시는 1월로 한다')).toBeGreaterThan(0.6);
    expect(textSimilarity('견적서 발송', '회식 장소 예약')).toBeLessThan(0.3);
    expect(textSimilarity('가나다', 'xyz')).toBe(0);
    expect(textSimilarity('', '가나다')).toBe(0);
  });
});

describe('assignActionIds', () => {
  const P = 'a-20261130-1400';
  it('reuses ids for exact and fuzzy matches, numbers the rest from nextIndex, ignores foreign prefixes', () => {
    const prior = [
      task('견적서 발송', '홍길동', `${P}-1`),
      task('일정표를 갱신한다', '김하늘', `${P}-2`),
      task('견적서 발송', '홍길동', 'a-20260101-0000-1'),
    ];
    const out = assignActionIds(
      [task('일정표를 갱신해 공유한다', '김하늘'), task('견적서 발송', '홍길동'), task('새 일', '이바다')],
      prior,
      P,
      5,
    );
    expect(out.map((a) => a.id)).toEqual([`${P}-2`, `${P}-1`, `${P}-5`]);
  });

  it('never reuses an id twice and respects owner mismatches', () => {
    const prior = [task('견적서 발송', '홍길동', `${P}-1`), task('견적서 발송', '홍길동', `${P}-1`)];
    const out = assignActionIds([task('견적서 발송', '홍길동'), task('견적서 발송', '홍길동')], prior, P, 2);
    expect(out.map((a) => a.id)).toEqual([`${P}-1`, `${P}-2`]);
    const other = assignActionIds([task('견적서 발송', '이바다')], [task('견적서 발송', '홍길동', `${P}-1`)], P, 2);
    expect(other[0].id).toBe(`${P}-2`);
    const nullOwner = assignActionIds([task('견적서 발송', null)], [task('견적서 발송', '홍길동', `${P}-1`)], P, 2);
    expect(nullOwner[0].id).toBe(`${P}-1`);
  });
});

describe('sameTranscript / versioned names', () => {
  it('compares after the note round trip and detects changed text', () => {
    const copy = structuredClone(TRANSCRIPT);
    copy.utterances[0].startSec = 5.2;
    expect(sameTranscript(TRANSCRIPT, copy)).toBe(true);
    copy.utterances[1].text = '1월 셋째 주가 가능합니다.';
    expect(sameTranscript(TRANSCRIPT, copy)).toBe(false);
  });

  it('names versions', () => {
    expect(versionedTranscriptNoteName(MEETING_NAME, 1)).toBe(`${MEETING_NAME} (transcript)`);
    expect(versionedTranscriptNoteName(MEETING_NAME, 3)).toBe(`${MEETING_NAME} (transcript v3)`);
    expect(transcriptNotePathForName(ROOT, MEETING_NAME, 'x')).toBe('R2P/Transcripts/2026/11/x.md');
  });
});

describe('setMeetingProject', () => {
  it('patches only the project line and reports no write when nothing changes', async () => {
    const vault = new FakeVault();
    await writeMeetingNotes(vault, ROOT, makeInput({ project: UNSORTED_PROJECT }));
    const before = vault.get(MEETING_PATH);
    expect((await setMeetingProject(vault, MEETING_PATH, '알파')).written).toEqual([MEETING_PATH]);
    const after = vault.get(MEETING_PATH);
    expect(after).toContain('project: "[[알파]]"');
    expect(after.replace('project: "[[알파]]"', 'project: Unsorted')).toBe(before);
    expect((await setMeetingProject(vault, MEETING_PATH, '알파')).written).toEqual([]);
  });
});

describe('writeMeetingNotes: reprocess in place', () => {
  async function seeded() {
    const vault = new FakeVault();
    const first = await writeMeetingNotes(vault, ROOT, makeInput());
    return { vault, first };
  }

  it('keeps ids of re-derived actions, reports the note date and no transcript change', async () => {
    const { vault, first } = await seeded();
    const before = first.summary?.actionItems.map((a) => a.id);
    vault.writes.length = 0;
    const r = await writeMeetingNotes(
      vault,
      ROOT,
      makeInput({ meta: { ...META, date: '2026-12-25' }, reprocessPath: MEETING_PATH, now: LATER }),
    );
    expect(r.summary?.actionItems.map((a) => a.id)).toEqual(before);
    expect(r.meetingDate).toBe('2026-11-30');
    expect(r.transcriptChange).toBe('none');
    expect(vault.writes).toEqual([MEETING_PATH]);
    expect((await readMeetingDoc(vault, MEETING_PATH)).history).toHaveLength(1);
  });

  describe('ticked action items survive a reprocess', () => {
    async function seededTicked(ticked: string[]) {
      const { vault, first } = await seeded();
      let text = vault.get(MEETING_PATH)!;
      for (const t of ticked) text = text.replace(`- [ ] ${t}`, `- [x] ${t}`);
      await vault.write(MEETING_PATH, text);
      return { vault, first };
    }
    const reprocess = (vault: FakeVault, actionItems: ReturnType<typeof newAction>[]) =>
      writeMeetingNotes(vault, ROOT, makeInput({ summary: makeSummary({ actionItems }), reprocessPath: MEETING_PATH, now: LATER }));

    it('keeps the tick of an identical item and does not tick the unticked one', async () => {
      const { vault } = await seededTicked(['견적서 발송']);
      const r = await reprocess(vault, [
        newAction({ task: '견적서 발송', owner: '홍길동' }),
        newAction({ task: '일정표 갱신', owner: '김하늘' }),
      ]);
      expect(r.summary?.actionItems.map((a) => a.done)).toEqual([true, false]);
      expect((await readMeetingDoc(vault, MEETING_PATH)).canonical?.summary?.actionItems.map((a) => a.done)).toEqual([true, false]);
    });

    it('keeps the tick of a reworded but same item (same id)', async () => {
      const { vault, first } = await seededTicked(['일정표 갱신']);
      const r = await reprocess(vault, [newAction({ task: '일정표 갱신하기', owner: '김하늘' })]);
      const old = first.summary!.actionItems[1];
      expect(r.summary?.actionItems[0].id).toBe(old.id);
      expect(r.summary?.actionItems[0].done).toBe(true);
    });

    it('drops an item that disappeared, and a new item starts unticked', async () => {
      const { vault } = await seededTicked(['견적서 발송']);
      const r = await reprocess(vault, [newAction({ task: '완전히 새로운 안건 정리', owner: '이바다' })]);
      expect(r.summary?.actionItems).toHaveLength(1);
      expect(r.summary?.actionItems[0].done).toBe(false);
      expect(r.summary?.actionItems[0].task).toBe('완전히 새로운 안건 정리');
    });

    it('also honours a tick held in priorActions (project note)', async () => {
      const { vault, first } = await seeded();
      const id = first.summary!.actionItems[0].id;
      const r = await writeMeetingNotes(
        vault,
        ROOT,
        makeInput({
          summary: makeSummary({ actionItems: [newAction({ task: '견적서 발송', owner: '홍길동' })] }),
          reprocessPath: MEETING_PATH,
          priorActions: [{ ...task('견적서 발송', '홍길동', id), done: true, doneDate: '2026-12-01' }],
          now: LATER,
        }),
      );
      expect(r.summary?.actionItems[0]).toMatchObject({ id, done: true, doneDate: '2026-12-01' });
    });
  });

  it('uses priorActions held elsewhere to reuse ids', async () => {
    const { vault } = await seeded();
    const r = await writeMeetingNotes(
      vault,
      ROOT,
      makeInput({
        summary: makeSummary({ actionItems: [newAction({ task: '완전히 다른 새 일', owner: '이바다' })] }),
        reprocessPath: MEETING_PATH,
        priorActions: [task('완전히 다른 새 일', '이바다', 'a-20261130-1400-7')],
        now: LATER,
      }),
    );
    expect(r.summary?.actionItems[0].id).toBe('a-20261130-1400-7');
  });

  it('a different transcript becomes a new version; the old note stays byte-identical', async () => {
    const { vault } = await seeded();
    const oldBytes = vault.get(TRANSCRIPT_PATH);
    const changed = structuredClone(TRANSCRIPT);
    changed.utterances[1].text = '1월 셋째 주가 가능합니다.';
    const r = await writeMeetingNotes(vault, ROOT, makeInput({ transcript: changed, reprocessPath: MEETING_PATH, now: LATER }));
    const v2 = `R2P/Transcripts/2026/11/${MEETING_NAME} (transcript v2).md`;
    expect(r.transcriptChange).toBe('new-version');
    expect(r.transcriptPath).toBe(v2);
    expect(r.written).toEqual([v2, MEETING_PATH]);
    expect(vault.get(TRANSCRIPT_PATH)).toBe(oldBytes);
    const fm = parseFrontmatter(vault.get(MEETING_PATH)).data;
    expect(fm.transcript).toBe(`[[${MEETING_NAME} (transcript v2)]]`);
    expect(fm.previous_transcripts).toEqual([`[[${MEETING_NAME} (transcript)]]`]);
    const doc = await readMeetingDoc(vault, MEETING_PATH);
    expect((await readTranscriptForMeeting(vault, ROOT, doc))?.utterances[1].text).toBe('1월 셋째 주가 가능합니다.');

    // a third, different transcript while v2 exists leads to v3
    const again = structuredClone(TRANSCRIPT);
    again.utterances[1].text = '1월 넷째 주가 가능합니다.';
    const r3 = await writeMeetingNotes(vault, ROOT, makeInput({ transcript: again, reprocessPath: MEETING_PATH, now: LATER }));
    expect(r3.transcriptPath).toBe(`R2P/Transcripts/2026/11/${MEETING_NAME} (transcript v3).md`);
    expect(parseFrontmatter(vault.get(MEETING_PATH)).data.previous_transcripts).toHaveLength(2);
  });

  it('writes a first transcript when none exists and saving is on', async () => {
    const { vault } = await seeded();
    vault.files.delete(TRANSCRIPT_PATH);
    const r = await writeMeetingNotes(vault, ROOT, makeInput({ reprocessPath: MEETING_PATH, now: LATER }));
    expect(r.transcriptChange).toBe('created');
    expect(await vault.exists(TRANSCRIPT_PATH)).toBe(true);
  });

  const changedTranscript = () => {
    const changed = structuredClone(TRANSCRIPT);
    changed.utterances[1].text = '1월 셋째 주가 가능합니다.';
    return changed;
  };

  it('F7: a renamed meeting note (no date prefix) still gets a new transcript version next to the linked one', async () => {
    const { vault } = await seeded();
    const renamed = 'R2P/Meetings/2026/11/주간회의 정리.md';
    await vault.write(renamed, vault.get(MEETING_PATH));
    vault.files.delete(MEETING_PATH);
    const r = await writeMeetingNotes(vault, ROOT, makeInput({ transcript: changedTranscript(), reprocessPath: renamed, now: LATER }));
    expect(r.transcriptChange).toBe('new-version');
    expect(r.transcriptPath).toBe('R2P/Transcripts/2026/11/주간회의 정리 (transcript v2).md');
    expect(await vault.exists(r.transcriptPath!)).toBe(true);
  });

  it('F7: without a linked transcript the note date decides the folder; without any date the version is skipped with a warning', async () => {
    const strip = (text: string, key: string) => text.replace(new RegExp(`^${key}:.*\\n`, 'm'), '');
    const { vault } = await seeded();
    const renamed = 'R2P/Meetings/2026/11/주간회의 정리.md';
    const original = vault.get(MEETING_PATH);
    await vault.write(renamed, strip(original, 'transcript'));
    vault.files.delete(MEETING_PATH);
    vault.files.delete(TRANSCRIPT_PATH);
    const r = await writeMeetingNotes(vault, ROOT, makeInput({ transcript: changedTranscript(), reprocessPath: renamed, now: LATER }));
    expect(r.transcriptChange).toBe('created');
    expect(r.transcriptPath).toBe('R2P/Transcripts/2026/11/주간회의 정리 (transcript).md');

    const v2 = new FakeVault();
    await v2.write(renamed, strip(strip(original, 'transcript'), 'date'));
    const r2 = await writeMeetingNotes(v2, ROOT, makeInput({ reprocessPath: renamed, now: LATER, meta: { ...META, date: '' } }));
    expect(r2.warnings.join('\n')).toContain('전사 버전을 저장하지 못했습니다');
    expect(r2.transcriptChange).toBe('none');
    expect(r2.replacedCanonical).toBe(true);
  });

  it('F8: an unlinked orphan version of the same transcript is linked instead of writing another version', async () => {
    const { vault } = await seeded();
    const beforeBytes = vault.get(MEETING_PATH);
    const first = await writeMeetingNotes(vault, ROOT, makeInput({ transcript: changedTranscript(), reprocessPath: MEETING_PATH, now: LATER }));
    const v2 = `R2P/Transcripts/2026/11/${MEETING_NAME} (transcript v2).md`;
    expect(first.transcriptPath).toBe(v2);
    // the meeting commit "failed": the note is back to the old text, the new transcript note is an orphan
    await vault.write(MEETING_PATH, beforeBytes);
    const writesBefore = vault.writes.length;
    const again = await writeMeetingNotes(vault, ROOT, makeInput({ transcript: changedTranscript(), reprocessPath: MEETING_PATH, now: LATER }));
    expect(again.transcriptPath).toBe(v2);
    expect(again.transcriptChange).toBe('new-version');
    expect(await vault.exists(`R2P/Transcripts/2026/11/${MEETING_NAME} (transcript v3).md`)).toBe(false);
    expect(vault.writes.slice(writesBefore)).toEqual([MEETING_PATH]);
    expect(parseFrontmatter(vault.get(MEETING_PATH)).data.transcript).toBe(`[[${MEETING_NAME} (transcript v2)]]`);
  });
});

describe('assertReprocessable', () => {
  it('throws for missing, reviewed and unparseable notes, returns the doc otherwise', async () => {
    const vault = new FakeVault();
    await expect(assertReprocessable(vault, MEETING_PATH, false)).rejects.toBeInstanceOf(NoteNotFoundError);
    await writeMeetingNotes(vault, ROOT, makeInput());
    expect((await assertReprocessable(vault, MEETING_PATH, false)).name).toBe(MEETING_NAME);
    const ok = vault.get(MEETING_PATH);
    vault.files.set(MEETING_PATH, ok.replace('status: auto', 'status: reviewed'));
    await expect(assertReprocessable(vault, MEETING_PATH, false)).rejects.toBeInstanceOf(CanonicalLockedError);
    await expect(assertReprocessable(vault, MEETING_PATH, true)).resolves.toBeDefined();
    vault.files.set(MEETING_PATH, ok.replace(/<!-- r2p:meta [^\n]*-->/, '<!-- r2p:meta {broken} -->'));
    await expect(assertReprocessable(vault, MEETING_PATH, false)).rejects.toBeInstanceOf(NoteParseError);
  });
});
