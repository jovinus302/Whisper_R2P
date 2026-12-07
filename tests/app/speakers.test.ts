import { describe, expect, it } from 'vitest';
import { patchFrontmatter, renameMeetingAttendees } from '../../src/vault';
import { assignSpeakers } from '../../src/app';
import {
  loadMeeting,
  normalizeSpeakerName,
  processPastedTranscript,
  reassignSpeaker,
  scopeIndices,
  undoSpeakerReassign,
} from '../../src/app';
import { makeDeps, routingLlm } from './helpers';

const TP = 'R2P/Transcripts/2026/11/2026-11-30 1400 구간회의 (transcript).md';

async function seed() {
  const made = makeDeps(routingLlm().llm);
  const res = await processPastedTranscript(made.deps, {
    text: [
      '화자 1 00:05\n알파 일정부터 확인하겠습니다 오늘은.',
      '화자 2 01:10\n베타 출시는 1월로 가야 합니다 정말로.',
      '화자 1 02:10\n그럼 그렇게 확정하죠 이번 주 안에 공유합니다.',
      '화자 2 03:10\n네 알겠습니다 그렇게 진행하겠습니다.',
      '화자 1 04:10\n마지막으로 다음 주 회의를 잡겠습니다.',
    ].join('\n\n'),
    title: '구간회의',
    project: '알파',
    attendees: [],
    startedAt: new Date(2026, 10, 30, 14, 0, 0),
  });
  const { transcript } = await loadMeeting(made.deps, res.notePath);
  return { ...made, meetingPath: res.notePath, t: transcript! };
}

type Seed = Awaited<ReturnType<typeof seed>>;
const speakersOf = async (s: Seed) => (await loadMeeting(s.deps, s.meetingPath)).transcript!.utterances.map((u) => u.speaker);
const at = (s: Seed, i: number, label: string, scope: 'one' | 'fromHere' | 'all', name: string) => ({
  fromIndex: i,
  label,
  startSec: s.t.utterances[i].startSec,
  scope,
  name,
});

describe('scopeIndices', () => {
  it('covers the three scopes and null speakers', async () => {
    const s = await seed();
    expect(scopeIndices(s.t, 2, 'one')).toEqual([2]);
    expect(scopeIndices(s.t, 2, 'fromHere')).toEqual([2, 4]);
    expect(scopeIndices(s.t, 2, 'all')).toEqual([0, 2, 4]);
    const nul = { ...s.t, utterances: [{ startSec: 0, speaker: null, text: 'x' }] };
    expect(scopeIndices(nul, 0, 'all')).toEqual([]);
  });
});

describe('scopeIndices range', () => {
  it('keeps only the start label inside the range, either direction', async () => {
    const s = await seed();
    expect(scopeIndices(s.t, 0, 'range', 3)).toEqual([0, 2]);
    expect(scopeIndices(s.t, 2, 'range', 0)).toEqual([0, 2]);
    expect(scopeIndices(s.t, 2, 'range', 2)).toEqual([2]);
    expect(scopeIndices(s.t, 1, 'range', 4)).toEqual([1, 3]);
  });
});

describe('range reassign', () => {
  const range = (s: Seed, from: number, to: number, name: string) => ({
    fromIndex: from,
    toIndex: to,
    label: s.t.utterances[from].speaker!,
    startSec: s.t.utterances[from].startSec,
    scope: 'range' as const,
    name,
  });

  it('changes only same-label rows inside the range, forward and reversed', async () => {
    const s = await seed();
    const r = await reassignSpeaker(s.deps, s.meetingPath, range(s, 0, 3, '김하늘'));
    expect(r.scope).toBe('range');
    expect(r.changed).toEqual([0, 2]);
    expect(await speakersOf(s)).toEqual(['김하늘', '화자 2', '김하늘', '화자 2', '화자 1']);
    const s2 = await seed();
    const r2 = await reassignSpeaker(s2.deps, s2.meetingPath, range(s2, 2, 0, '김하늘'));
    expect(r2.changed).toEqual([0, 2]);
    expect(await speakersOf(s2)).toEqual(['김하늘', '화자 2', '김하늘', '화자 2', '화자 1']);
  });

  it('a single-row range equals 이 구간만', async () => {
    const a = await seed();
    const b = await seed();
    await reassignSpeaker(a.deps, a.meetingPath, range(a, 2, 2, '김하늘'));
    await reassignSpeaker(b.deps, b.meetingPath, at(b, 2, '화자 1', 'one', '김하늘'));
    expect(a.vault.get(TP)).toBe(b.vault.get(TP));
    expect(a.vault.get(a.meetingPath)).toBe(b.vault.get(b.meetingPath));
  });

  it('rewrites headers in place, flags the summary and undo restores bytes and flag', async () => {
    const s = await seed();
    const beforeTp = s.vault.get(TP)!;
    const beforeMeeting = s.vault.get(s.meetingPath)!;
    expect(beforeMeeting).not.toContain('summary_stale');
    const r = await reassignSpeaker(s.deps, s.meetingPath, range(s, 0, 2, '김하늘'));
    expect(r.summaryStale).toBe(true);
    expect(r.notesUntouched).toBe(true);
    const after = s.vault.get(TP)!;
    expect(after.split(String.fromCharCode(10)).length).toBe(beforeTp.split(String.fromCharCode(10)).length);
    expect(after.split(String.fromCharCode(10))[0]).toBe(beforeTp.split(String.fromCharCode(10))[0]);
    expect(after).toContain('김하늘');
    expect(s.vault.get(s.meetingPath)).toContain('summary_stale: speakers');
    await undoSpeakerReassign(s.deps, s.meetingPath, r.undo!);
    expect(s.vault.get(TP)).toBe(beforeTp);
    expect(s.vault.get(s.meetingPath)).toBe(beforeMeeting);
  });

  it('keeps a stale flag that was already there on undo, and rejects a bad end row', async () => {
    const s = await seed();
    s.vault.files.set(s.meetingPath, patchFrontmatter(s.vault.get(s.meetingPath)!, [['summary_stale', 'speakers']]));
    const before = s.vault.get(s.meetingPath)!;
    const r = await reassignSpeaker(s.deps, s.meetingPath, range(s, 0, 3, '김하늘'));
    expect(r.undo!.clearStale).toBeUndefined();
    await undoSpeakerReassign(s.deps, s.meetingPath, r.undo!);
    expect(s.vault.get(s.meetingPath)).toBe(before);
    await expect(reassignSpeaker(s.deps, s.meetingPath, range(s, 0, 99, '김하늘'))).rejects.toThrow('전사 노트가 바뀌었습니다');
  });
});

describe('normalizeSpeakerName', () => {
  it('cleans separators and structural characters', () => {
    expect(normalizeSpeakerName(' 김 — 팀장 ')).toBe('김 - 팀장');
    expect(normalizeSpeakerName('[[a]]*')).toBe('a');
  });
});

describe('reassignSpeaker', () => {
  it('changes exactly one row and leaves the other notes alone', async () => {
    const s = await seed();
    const notesBefore = [...s.vault.files.entries()].filter(([k]) => k !== TP && k !== s.meetingPath && !k.includes('People'));
    const noteBefore = s.vault.get(s.meetingPath)!;
    const r = await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'one', '박구름'));
    expect(r.changed).toEqual([2]);
    expect(r.undo).not.toBeNull();
    expect(r.notesUntouched).toBe(true);
    expect(r.written).toEqual([TP, s.meetingPath]);
    expect(await speakersOf(s)).toEqual(['화자 1', '화자 2', '박구름', '화자 2', '화자 1']);
    expect(r.peopleCreated).toEqual(['박구름']);
    // the meeting note only gains the out-of-date flag
    expect(s.vault.get(s.meetingPath)).toBe(patchFrontmatter(noteBefore, [['summary_stale', 'speakers']]));
    for (const [k, v] of notesBefore) expect(s.vault.files.get(k)).toBe(v);
  });

  it('keeps neighbouring same-name rows separate', async () => {
    const s = await seed();
    await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'one', '화자 2'));
    const u = (await loadMeeting(s.deps, s.meetingPath)).transcript!.utterances;
    expect(u).toHaveLength(5);
    expect(u.map((x) => x.startSec)).toEqual(s.t.utterances.map((x) => x.startSec));
  });

  it('fromHere changes only later rows of the same speaker; merging into an existing speaker makes no stub', async () => {
    const s = await seed();
    const r = await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'fromHere', '화자 2'));
    expect(r.changed).toEqual([2, 4]);
    expect(r.peopleCreated).toEqual([]);
    expect(await speakersOf(s)).toEqual(['화자 1', '화자 2', '화자 2', '화자 2', '화자 2']);
  });

  it('promotes a partial change that removes the old label to a full rename', async () => {
    const s = await seed();
    const r = await reassignSpeaker(s.deps, s.meetingPath, at(s, 0, '화자 1', 'fromHere', '김하늘'));
    expect(r.scope).toBe('all');
    expect(r.undo).toBeNull();
    expect(r.notesUntouched).toBe(false);
    expect(s.vault.get(TP)).not.toContain('화자 1');
  });

  it('all renames every row of the speaker', async () => {
    const s = await seed();
    const r = await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'all', '김하늘'));
    expect(r.changed).toEqual([0, 2, 4]);
    expect(await speakersOf(s)).toEqual(['김하늘', '화자 2', '김하늘', '화자 2', '김하늘']);
  });

  it('is a no-op for the same or an empty name', async () => {
    const s = await seed();
    s.vault.writes.length = 0;
    for (const name of ['화자 1', ' ']) {
      const r = await reassignSpeaker(s.deps, s.meetingPath, at(s, 0, '화자 1', 'one', name));
      expect(r.changed).toEqual([]);
    }
    expect(s.vault.writes).toEqual([]);
  });

  it('rejects a stale row', async () => {
    const s = await seed();
    await expect(reassignSpeaker(s.deps, s.meetingPath, at(s, 0, '화자 2', 'one', '김하늘'))).rejects.toThrow('전사 노트가 바뀌었습니다');
    await expect(reassignSpeaker(s.deps, s.meetingPath, { ...at(s, 0, '화자 1', 'one', '김하늘'), startSec: 999 })).rejects.toThrow(
      '전사 노트가 바뀌었습니다',
    );
  });

  it('undo restores the transcript and refuses after another change', async () => {
    const s = await seed();
    const first = await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'one', '김하늘'));
    const afterFirst = s.vault.get(TP);
    await undoSpeakerReassign(s.deps, s.meetingPath, first.undo!);
    expect(await speakersOf(s)).toEqual(['화자 1', '화자 2', '화자 1', '화자 2', '화자 1']);
    const again = await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'one', '김하늘'));
    expect(s.vault.get(TP)).toBe(afterFirst);
    await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '김하늘', 'one', '박구름'));
    await expect(undoSpeakerReassign(s.deps, s.meetingPath, again.undo!)).rejects.toThrow('되돌릴 수 없습니다');
  });
});

describe('attendees follow a whole-meeting rename', () => {
  const fmLine = (s: Seed, key: string) => new RegExp(`^${key}:.*(?:\n[ \t]+-.*|\n- .*)*`, 'm').exec(s.vault.get(s.meetingPath)!)?.[0] ?? '';
  async function withAttendees(list: string[], inferred = false) {
    const s = await seed();
    s.vault.files.set(
      s.meetingPath,
      patchFrontmatter(s.vault.get(s.meetingPath)!, [
        ['attendees', list],
        ['attendees_inferred', inferred],
      ]),
    );
    return s;
  }
  const attendeesOf = async (s: Seed) => (await loadMeeting(s.deps, s.meetingPath)).doc.frontmatter.attendees;

  it('swaps keep order and do not add labels that are not attendees', async () => {
    const s = await withAttendees(['[[이바다]]', '[[화자 2]]', '[[최노을]]'], true);
    await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '박구름', '화자 2': '화자 1' });
    expect(await attendeesOf(s)).toEqual(['이바다', '화자 1', '최노을']);
  });

  it('renames an attendee entry, preserving wikilink format and marker', async () => {
    const s = await withAttendees(['[[화자 1]]', '[[이바다]]'], true);
    const r = await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '김하늘' });
    expect(await attendeesOf(s)).toEqual(['김하늘', '이바다']);
    expect(fmLine(s, 'attendees')).toContain('[[김하늘]]');
    expect(s.vault.get(s.meetingPath)).toContain('attendees_inferred: true');
    expect(r.written).toContain(s.meetingPath);
  });

  it('keeps plain real-name entries plain and untouched', async () => {
    const t = await withAttendees(['화자 1', '이바다']);
    await assignSpeakers(t.deps, t.meetingPath, { '화자 1': '김하늘' });
    expect(await attendeesOf(t)).toEqual(['김하늘', '이바다']);
    expect(fmLine(t, 'attendees')).toContain('[[김하늘]]'); // a label becomes a real name, written as new notes do
    expect(fmLine(t, 'attendees')).not.toContain('[[이바다]]');
    const u = await withAttendees(['Lee A', '이바다']);
    const before = u.vault.get(u.meetingPath);
    await assignSpeakers(u.deps, u.meetingPath, { '화자 1': 'Lee A' });
    expect(u.vault.get(u.meetingPath)).toBe(before);
  });

  it('de-duplicates when the new name is already an attendee (merge)', async () => {
    const s = await withAttendees(['[[화자 1]]', '[[이바다]]', '[[김하늘]]']);
    await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '김하늘' });
    expect(await attendeesOf(s)).toEqual(['김하늘', '이바다']);
    const s2 = await withAttendees(['[[이바다]]', '[[김하늘]]', '[[화자 1]]']);
    await assignSpeakers(s2.deps, s2.meetingPath, { '화자 1': '김하늘' });
    expect(await attendeesOf(s2)).toEqual(['이바다', '김하늘']);
  });

  it('does not add a named speaker that is not an attendee', async () => {
    const s = await withAttendees(['[[이바다]]']);
    await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '김하늘' });
    expect(await attendeesOf(s)).toEqual(['이바다']);
  });

  it('leaves attendees alone for partial scopes', async () => {
    const s = await withAttendees(['[[화자 1]]', '[[이바다]]']);
    const before = s.vault.get(s.meetingPath)!;
    await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'one', '김하늘'));
    await reassignSpeaker(s.deps, s.meetingPath, at(s, 4, '화자 1', 'fromHere', '박구름'));
    expect(s.vault.get(s.meetingPath)).toBe(patchFrontmatter(before, [['summary_stale', 'speakers']]));
  });

  it('updates attendees for scope all and for a promoted partial change', async () => {
    const s = await withAttendees(['[[화자 1]]', '[[이바다]]']);
    await reassignSpeaker(s.deps, s.meetingPath, at(s, 2, '화자 1', 'all', '김하늘'));
    expect(await attendeesOf(s)).toEqual(['김하늘', '이바다']);
    const p = await withAttendees(['[[화자 1]]', '[[이바다]]']);
    const r = await reassignSpeaker(p.deps, p.meetingPath, at(p, 0, '화자 1', 'fromHere', '김하늘'));
    expect(r.scope).toBe('all');
    expect(await attendeesOf(p)).toEqual(['김하늘', '이바다']);
  });

  it('is idempotent and preserves the rest of the note', async () => {
    const s = await withAttendees(['[[화자 1]]', '[[이바다]]']);
    await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '김하늘' });
    const once = s.vault.get(s.meetingPath)!;
    const res = await renameMeetingAttendees(s.vault, s.meetingPath, { '화자 1': '김하늘' });
    expect(res.written).toEqual([]);
    expect(s.vault.get(s.meetingPath)).toBe(once);
    expect(once).toContain('type: meeting');
    expect(once).toContain('## 메모');
  });

  it('reports a failure as a warning, not a failed rename', async () => {
    const s = await withAttendees(['[[화자 1]]']);
    const orig = s.vault.write.bind(s.vault);
    s.vault.write = async (p: string, c: string) => {
      if (p === s.meetingPath && c.includes('[[김하늘]]') && c.includes('attendees')) throw new Error('disk full');
      return orig(p, c);
    };
    const r = await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '김하늘' });
    expect(await speakersOf(s)).toContain('김하늘');
    expect(r.warnings.join(' ')).toContain('참석자');
  });
});

describe('orphan People stub cleanup after a whole rename', () => {
  const stubOf = (n: string): string => `---\ntype: person\nstatus: stub\ncreated: 2026-11-30\n---\n# ${n}\n\n## 메모\n\n`;
  const second = (s: Seed) =>
    processPastedTranscript(s.deps, {
      text: '화자 1 00:05\n다른 회의의 첫 발언입니다 충분히 길게.\n\n화자 2 01:10\n다른 회의의 두번째 발언입니다 충분히 길게.',
      title: '다른회의',
      project: '알파',
      attendees: [],
      startedAt: new Date(2026, 10, 30, 9, 0, 0),
    });

  it('trashes the unused stub of the replaced name and reports it', async () => {
    const s = await seed();
    await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '이바다' });
    expect(s.vault.files.has('R2P/People/이바다.md')).toBe(true);
    const r = await assignSpeakers(s.deps, s.meetingPath, { 이바다: '김하늘' });
    expect(r.peopleTrashed).toEqual(['이바다']);
    expect(s.vault.files.has('R2P/People/이바다.md')).toBe(false);
    expect(s.vault.files.has('R2P/People/김하늘.md')).toBe(true);
  });

  it('keeps the stub while another meeting still uses the name, or when the note has a memo', async () => {
    const s = await seed();
    const other = await second(s);
    await assignSpeakers(s.deps, other.notePath, { '화자 1': '이바다' });
    await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '이바다' });
    const r = await assignSpeakers(s.deps, s.meetingPath, { 이바다: '김하늘' });
    expect(r.peopleTrashed).toEqual([]);
    expect(s.vault.files.has('R2P/People/이바다.md')).toBe(true);

    const t = await seed();
    await assignSpeakers(t.deps, t.meetingPath, { '화자 1': '이바다' });
    t.vault.files.set('R2P/People/이바다.md', `${stubOf('이바다')}직접 쓴 메모\n`);
    expect((await assignSpeakers(t.deps, t.meetingPath, { 이바다: '김하늘' })).peopleTrashed).toEqual([]);
  });

  it('keeps stubs on a swap, for numbered labels, and after a partial reassign', async () => {
    const s = await seed();
    await assignSpeakers(s.deps, s.meetingPath, { '화자 1': '이바다', '화자 2': '박구름' });
    const swap = await assignSpeakers(s.deps, s.meetingPath, { 이바다: '박구름', 박구름: '이바다' });
    expect(swap.peopleTrashed).toEqual([]);
    const t = await seed();
    const r2 = await assignSpeakers(t.deps, t.meetingPath, { '화자 1': '화자 3' });
    expect(r2.peopleTrashed).toEqual([]);
    const u = await seed();
    await assignSpeakers(u.deps, u.meetingPath, { '화자 1': '이바다' });
    const utt = (await loadMeeting(u.deps, u.meetingPath)).transcript!.utterances;
    const part = await reassignSpeaker(u.deps, u.meetingPath, {
      fromIndex: 2,
      label: '이바다',
      startSec: utt[2].startSec,
      scope: 'one',
      name: '김하늘',
    });
    expect(part.peopleTrashed).toEqual([]);
    expect(u.vault.files.has('R2P/People/이바다.md')).toBe(true);
  });
});
