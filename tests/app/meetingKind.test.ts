import { describe, expect, it } from 'vitest';
import { assignSpeakers, processPastedTranscript } from '../../src/app';
import { applyKindBackfill, previewKindBackfill } from '../../src/app/kindBackfill';
import { renameMeetingTitle } from '../../src/app/meetingEdits';
import { rawSummaryJson } from '../llm/fixtures';
import { changeMeetingKind, ensureKindsNote, reRuleMeetingKind } from '../../src/app/meetingKind';
import { undoRecorded } from '../../src/app/undo';
import { parseMeetingNote, patchFrontmatter, setMeetingKind, writeMeetingNotes } from '../../src/vault';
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

  it('reRuleMeetingKind ignores a guessed (inferred) attendee title but uses a confirmed one', async () => {
    const labelled = { utterances: [{ startSec: 0, speaker: '화자 1', text: '내용입니다' }], durationSec: 10, model: 'm', source: 'import' as const, gaps: [] };
    const guessed = await seedLabelled();
    guessed.vault.files.set(
      guessed.path,
      patchFrontmatter(guessed.vault.get(guessed.path), [['attendees', ['[[김가람 팀장]]']], ['attendees_inferred', true]], ['meeting_kind', 'meeting_kind_auto']),
    );
    const before = guessed.vault.get(guessed.path);
    expect((await reRuleMeetingKind(guessed.deps, guessed.path, labelled)).written).toEqual([]);
    expect(guessed.vault.get(guessed.path)).toBe(before);

    const confirmed = await seedLabelled();
    confirmed.vault.files.set(
      confirmed.path,
      patchFrontmatter(confirmed.vault.get(confirmed.path), [['attendees', ['[[김가람 팀장]]']], ['attendees_inferred', false]], ['meeting_kind', 'meeting_kind_auto']),
    );
    await reRuleMeetingKind(confirmed.deps, confirmed.path, labelled);
    expect(kindOf(confirmed.vault, confirmed.path).meetingKind).toBe('팀장 리뷰');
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

  it('does not take a title from a guessed (inferred) attendee list', async () => {
    const vault = new FakeVault();
    const a = await writeMeetingNotes(vault, ROOT, makeInput({ meta: { ...makeInput().meta, attendees: [] } }));
    vault.files.set(a.meetingPath, patchFrontmatter(vault.get(a.meetingPath), [['attendees', ['[[김가람 팀장]]']], ['attendees_inferred', true]], []));
    const { deps } = makeDeps(routingLlm().llm, {}, vault);
    const items = await previewKindBackfill(deps, { cancelled: false });
    expect(items.find((i) => i.path === a.meetingPath)?.proposal).not.toBe('팀장 리뷰');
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

describe('title keyword kinds', () => {
  const KINDS_PATH = `${ROOT}/00 Context/Meeting Kinds.md`;
  const note = (...l: string[]) => `## 유형\n\n${l.join('\n')}\n`;
  const TITLE_FIRST = note('- 설계 점검 ← 제목: 설계 점검', '- 팀장 리뷰 ← 팀장', '- 내부회의 (기본)');
  const TITLE_LAST = note('- 팀장 리뷰 ← 팀장', '- 설계 점검 ← 제목: 설계 점검', '- 내부회의 (기본)');
  const paste = (deps: ReturnType<typeof makeDeps>['deps'], title: string) =>
    processPastedTranscript(deps, {
      text: '화자 1 00:05\n알파 일정부터 확인하겠습니다 오늘은.\n\n화자 2 01:10\n베타 출시는 1월로 가야 합니다 정말로.',
      title,
      project: '알파',
      attendees: ['김가람 팀장'],
      startedAt: new Date(2026, 10, 30, 14, 0, 0),
    });

  it('a typed title with the keyword wins over a 팀장 attendee when listed first', async () => {
    const made = makeDeps(routingLlm().llm);
    made.vault.files.set(KINDS_PATH, TITLE_FIRST);
    const r = await paste(made.deps, '알파 설계 점검');
    expect(kindOf(made.vault, r.notePath)).toMatchObject({ meetingKind: '설계 점검', meetingKindAuto: true });
  });

  it('another title or a later position gives 팀장 리뷰', async () => {
    const a = makeDeps(routingLlm().llm);
    a.vault.files.set(KINDS_PATH, TITLE_FIRST);
    expect(kindOf(a.vault, (await paste(a.deps, '알파 주간')).notePath).meetingKind).toBe('팀장 리뷰');
    const b = makeDeps(routingLlm().llm);
    b.vault.files.set(KINDS_PATH, TITLE_LAST);
    expect(kindOf(b.vault, (await paste(b.deps, '알파 설계 점검')).notePath).meetingKind).toBe('팀장 리뷰');
  });

  it('the FINAL (generated) title decides: the keyword comes from the summary call', async () => {
    const made = makeDeps(routingLlm({ summary: () => ({ ...(rawSummaryJson() as object), meeting_title: '알파 설계 점검' }) }).llm);
    made.vault.files.set(KINDS_PATH, TITLE_FIRST);
    const r = await paste(made.deps, '');
    expect(kindOf(made.vault, r.notePath)).toMatchObject({ title: '알파 설계 점검', meetingKind: '설계 점검', meetingKindAuto: true });
  });

  it('a manual kind is never replaced by the title, at creation or on a title change', async () => {
    const made = makeDeps(routingLlm().llm);
    made.vault.files.set(KINDS_PATH, TITLE_FIRST);
    const r = await paste(made.deps, '알파 주간');
    await changeMeetingKind(made.deps, r.notePath, '내부회의');
    await renameMeetingTitle(made.deps, r.notePath, '알파 설계 점검');
    expect(kindOf(made.vault, r.notePath)).toMatchObject({ meetingKind: '내부회의', meetingKindAuto: false });
  });

  it('changing the title of an automatic-kind meeting re-evaluates the kind', async () => {
    const made = makeDeps(routingLlm().llm);
    made.vault.files.set(KINDS_PATH, TITLE_FIRST);
    const r = await paste(made.deps, '알파 주간');
    expect(kindOf(made.vault, r.notePath)).toMatchObject({ meetingKind: '팀장 리뷰', meetingKindAuto: true });
    const t = await renameMeetingTitle(made.deps, r.notePath, '알파 설계 점검');
    expect(t.written).toContain(r.notePath);
    expect(kindOf(made.vault, r.notePath)).toMatchObject({ meetingKind: '설계 점검', meetingKindAuto: true });
  });

  it('backfill preview offers an automatic kind that a title keyword now changes, not a manual one', async () => {
    const vault = new FakeVault();
    const auto = await writeMeetingNotes(vault, ROOT, makeInput({ meetingKind: { name: '팀장 리뷰', auto: true }, meta: { ...makeInput().meta, title: '알파 설계 점검' } }));
    await writeMeetingNotes(
      vault,
      ROOT,
      makeInput({
        meta: { ...makeInput().meta, title: '베타 설계 점검', startTime: '16:00', fingerprint: 'fp-2', sourceFile: 'Voice 002.m4a' },
        meetingKind: { name: '팀장 리뷰', auto: false },
      }),
    );
    vault.files.set(KINDS_PATH, TITLE_FIRST);
    const { deps } = makeDeps(routingLlm().llm, {}, vault);
    const items = await previewKindBackfill(deps, { cancelled: false });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ path: auto.meetingPath, proposal: '설계 점검', currentKind: '팀장 리뷰', method: 'rule', confidence: 'high' });
    const r = await applyKindBackfill(deps, items);
    expect(r.written).toContain(auto.meetingPath);
    expect(kindOf(vault, auto.meetingPath)).toMatchObject({ meetingKind: '설계 점검', meetingKindAuto: true });
  });
});
