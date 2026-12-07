import { describe, expect, it } from 'vitest';
import { InvalidInputError, parseMeetingNote, readMeetingDoc, setMeetingKind, vaultPaths, writeMeetingNotes } from '../../src/vault';
import { FakeVault } from './fakeVault';
import { makeInput, ROOT } from './fixtures';

describe('meeting_kind in the note', () => {
  it('a new note renders and parses the kind and the auto flag', async () => {
    const v = new FakeVault();
    const w = await writeMeetingNotes(v, ROOT, makeInput({ meetingKind: { name: '팀장 리뷰', auto: true } }));
    const text = v.get(w.meetingPath);
    expect(text).toContain('meeting_kind: 팀장 리뷰');
    expect(text).toContain('meeting_kind_auto: true');
    expect(parseMeetingNote(w.meetingPath, text).frontmatter).toMatchObject({ meetingKind: '팀장 리뷰', meetingKindAuto: true });
  });

  it('a manual kind has no auto flag; no kind has no keys', async () => {
    const v = new FakeVault();
    const w = await writeMeetingNotes(v, ROOT, makeInput({ meetingKind: { name: '내부회의', auto: false } }));
    expect(v.get(w.meetingPath)).not.toContain('meeting_kind_auto');
    const v2 = new FakeVault();
    const w2 = await writeMeetingNotes(v2, ROOT, makeInput());
    expect(v2.get(w2.meetingPath)).not.toContain('meeting_kind');
    expect(parseMeetingNote(w2.meetingPath, v2.get(w2.meetingPath)).frontmatter).toMatchObject({ meetingKind: null, meetingKindAuto: false });
  });

  it('the reprocess patch writes a new automatic kind and keeps a manual one', async () => {
    const v = new FakeVault();
    const w = await writeMeetingNotes(v, ROOT, makeInput({ meetingKind: { name: '내부회의', auto: true } }));
    await writeMeetingNotes(v, ROOT, makeInput({ reprocessPath: w.meetingPath, meetingKind: { name: '팀장 리뷰', auto: true }, now: new Date(2026, 11, 1, 9, 0, 0) }));
    expect((await readMeetingDoc(v, w.meetingPath)).frontmatter).toMatchObject({ meetingKind: '팀장 리뷰', meetingKindAuto: true });
    await writeMeetingNotes(v, ROOT, makeInput({ reprocessPath: w.meetingPath, meetingKind: null, now: new Date(2026, 11, 1, 10, 0, 0) }));
    expect((await readMeetingDoc(v, w.meetingPath)).frontmatter.meetingKind).toBe('팀장 리뷰');
  });
});

describe('setMeetingKind', () => {
  it('removes the auto flag by default, keeps it with auto: true, and is idempotent', async () => {
    const v = new FakeVault();
    const w = await writeMeetingNotes(v, ROOT, makeInput({ meetingKind: { name: '내부회의', auto: true } }));
    const a = await setMeetingKind(v, w.meetingPath, '팀장 리뷰');
    expect(a.written).toEqual([w.meetingPath]);
    expect((await readMeetingDoc(v, w.meetingPath)).frontmatter).toMatchObject({ meetingKind: '팀장 리뷰', meetingKindAuto: false });
    const again = await setMeetingKind(v, w.meetingPath, '팀장 리뷰');
    expect(again.written).toEqual([]);
    await setMeetingKind(v, w.meetingPath, '파트장 리뷰', { auto: true });
    expect((await readMeetingDoc(v, w.meetingPath)).frontmatter).toMatchObject({ meetingKind: '파트장 리뷰', meetingKindAuto: true });
  });

  it('keeps the body untouched and rejects an empty kind', async () => {
    const v = new FakeVault();
    const w = await writeMeetingNotes(v, ROOT, makeInput());
    const before = v.get(w.meetingPath);
    await setMeetingKind(v, w.meetingPath, '내부회의');
    const after = v.get(w.meetingPath);
    expect(after.slice(after.indexOf('\n---', 4))).toBe(before.slice(before.indexOf('\n---', 4)));
    await expect(setMeetingKind(v, w.meetingPath, '  ')).rejects.toBeInstanceOf(InvalidInputError);
  });
});

describe('vaultPaths meetingKinds', () => {
  it('puts the kinds note under 00 Context', () => {
    expect(vaultPaths('R2P').meetingKinds).toBe('R2P/00 Context/Meeting Kinds.md');
  });
});
