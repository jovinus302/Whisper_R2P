import { describe, expect, it } from 'vitest';
import { assignSpeakers, processPastedTranscript } from '../../src/app';
import { applyKindBackfill, previewKindBackfill } from '../../src/app/kindBackfill';
import { changeMeetingKind, ensureKindsNote, reRuleMeetingKind } from '../../src/app/meetingKind';
import { undoRecorded } from '../../src/app/undo';
import { parseMeetingNote, setMeetingKind, writeMeetingNotes } from '../../src/vault';
import { FakeVault } from '../vault/fakeVault';
import { makeInput, ROOT } from '../vault/fixtures';
import { makeDeps, routingLlm } from './helpers';

const kindOf = (v: FakeVault, p: string) => parseMeetingNote(p, v.get(p)).frontmatter;

async function seedLabelled() {
  const made = makeDeps(routingLlm().llm);
  const res = await processPastedTranscript(made.deps, {
    text: [
      '화자 1 00:05\n알파 일정부터 확인하겠습니다 오늘은.',
      '화자 2 01:10\n베타 출시는 1월로 가야 합니다 정말로.',
      '화자 1 02:10\n그럼 그렇게 확정하죠 이번 주 안에 공유합니다.',
    ].join('\n\n'),
    title: '구간회의',
    project: '알파',
    attendees: [],
    startedAt: new Date(2026, 10, 30, 14, 0, 0),
  });
  return { ...made, path: res.notePath };
}

describe('changeMeetingKind', () => {
  it('sets a manual kind and undo restores the note', async () => {
    const vault = new FakeVault();
    const w = await writeMeetingNotes(vault, ROOT, makeInput({ meetingKind: { name: '내부회의', auto: true } }));
    const { deps } = makeDeps(routingLlm().llm, {}, vault);
    const before = vault.get(w.meetingPath);
    const r = await changeMeetingKind(deps, w.meetingPath, '팀장 리뷰');
    expect(kindOf(vault, w.meetingPath)).toMatchObject({ meetingKind: '팀장 리뷰', meetingKindAuto: false });
    expect(r.undo).not.toBeNull();
    await undoRecorded(vault, r.undo!);
    expect(vault.get(w.meetingPath)).toBe(before);
  });

  it('writes nothing and gives no undo when the kind is unchanged', async () => {
    const vault = new FakeVault();
    const w = await writeMeetingNotes(vault, ROOT, makeInput({ meetingKind: { name: '내부회의', auto: false } }));
    const { deps } = makeDeps(routingLlm().llm, {}, vault);
    const r = await changeMeetingKind(deps, w.meetingPath, '내부회의');
    expect(r.written).toEqual([]);
    expect(r.undo).toBeNull();
  });
});

describe('re-rule after a speaker rename', () => {
  it('a whole rename that brings a title decides the kind (automatic)', async () => {
    const s = await seedLabelled();
    expect(kindOf(s.vault, s.path).meetingKind).toBeNull();
    const r = await assignSpeakers(s.deps, s.path, { '화자 1': '김가람 팀장' });
    expect(r.warnings).toEqual([]);
    expect(kindOf(s.vault, s.path)).toMatchObject({ meetingKind: '팀장 리뷰', meetingKindAuto: true });
  });

  it('never overrides a manual kind', async () => {
    const s = await seedLabelled();
    await setMeetingKind(s.vault, s.path, '그룹장 리뷰', { auto: false });
    await assignSpeakers(s.deps, s.path, { '화자 1': '김가람 팀장' });
    expect(kindOf(s.vault, s.path)).toMatchObject({ meetingKind: '그룹장 리뷰', meetingKindAuto: false });
  });

  it('reRuleMeetingKind with no decisive evidence leaves the note alone', async () => {
    const s = await seedLabelled();
    const before = s.vault.get(s.path);
    const labelled = { utterances: [{ startSec: 0, speaker: '화자 1', text: '내용입니다' }], durationSec: 10, model: 'm', source: 'import' as const, gaps: [] };
    const r = await reRuleMeetingKind(s.deps, s.path, labelled);
    expect(r.written).toEqual([]);
    expect(s.vault.get(s.path)).toBe(before);
  });
});

describe('kind backfill', () => {
  it('previews by rule, skips meetings that have a kind, applies and undoes', async () => {
    const vault = new FakeVault();
    const a = await writeMeetingNotes(vault, ROOT, makeInput());
    await writeMeetingNotes(
      vault,
      ROOT,
      makeInput({
        meta: { ...makeInput().meta, title: '다른회의', startTime: '16:00', fingerprint: 'fp-2', sourceFile: 'Voice 002.m4a', attendees: ['박다온 상무'] },
        meetingKind: { name: '내부회의', auto: false },
      }),
    );
    const { deps } = makeDeps(routingLlm().llm, {}, vault);
    const items = await previewKindBackfill(deps, { cancelled: false });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ path: a.meetingPath, proposal: '내부회의', method: 'fallback-rule' });

    const before = vault.get(a.meetingPath);
    const r = await applyKindBackfill(deps, items);
    expect(r.written).toContain(a.meetingPath);
    expect(kindOf(vault, a.meetingPath)).toMatchObject({ meetingKind: '내부회의', meetingKindAuto: true });
    await undoRecorded(vault, r.undo!);
    expect(vault.get(a.meetingPath)).toBe(before);
  });

  it('skips a note that gained a kind after the preview', async () => {
    const vault = new FakeVault();
    const a = await writeMeetingNotes(vault, ROOT, makeInput());
    const { deps } = makeDeps(routingLlm().llm, {}, vault);
    const items = await previewKindBackfill(deps, { cancelled: false });
    await setMeetingKind(vault, a.meetingPath, '팀장 리뷰', { auto: false });
    const r = await applyKindBackfill(deps, items);
    expect(r.skipped).toBe(1);
    expect(r.written).toEqual([]);
    expect(kindOf(vault, a.meetingPath).meetingKind).toBe('팀장 리뷰');
  });

  it('an empty kinds list (feature off) previews nothing', async () => {
    const vault = new FakeVault();
    await writeMeetingNotes(vault, ROOT, makeInput());
    const { deps } = makeDeps(routingLlm().llm, {}, vault);
    vault.files.set(`${ROOT}/00 Context/Meeting Kinds.md`, '# x\n\n## 유형\n\n');
    expect(await previewKindBackfill(deps, { cancelled: false })).toEqual([]);
  });

  it('a cancelled scan returns what it has', async () => {
    const vault = new FakeVault();
    await writeMeetingNotes(vault, ROOT, makeInput());
    const { deps } = makeDeps(routingLlm().llm, {}, vault);
    expect(await previewKindBackfill(deps, { cancelled: true })).toEqual([]);
  });
});

describe('ensureKindsNote', () => {
  it('creates the note once and never overwrites it', async () => {
    const vault = new FakeVault();
    const { deps } = makeDeps(routingLlm().llm, {}, vault);
    const p = await ensureKindsNote(deps);
    expect(vault.get(p)).toContain('## 유형');
    vault.files.set(p, '## 유형\n\n- 가\n');
    await ensureKindsNote(deps);
    expect(vault.get(p)).toBe('## 유형\n\n- 가\n');
  });
});
