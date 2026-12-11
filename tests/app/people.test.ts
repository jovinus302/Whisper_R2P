import { describe, expect, it } from 'vitest';
import {
  applyPersonRename,
  assignSpeakers,
  deletePerson,
  findPeopleUsage,
  loadMeeting,
  previewPersonRename,
  processPastedTranscript,
  trashOrphanStubs,
  trashUnusedStubs,
  validatePersonName,
} from '../../src/app';
import { undoRecorded } from '../../src/app/undo';
import { patchFrontmatter, personKey } from '../../src/vault';
import { rawSummaryJson } from '../llm/fixtures';
import { makeDeps, routingLlm } from './helpers';

const TEXT = [
  '화자 1 00:05\n알파 일정부터 확인하겠습니다 오늘은.',
  '화자 2 01:10\n베타 출시는 1월로 가야 합니다 정말로.',
  '화자 1 02:10\n그럼 그렇게 확정하죠 이번 주 안에 공유합니다.',
].join('\n\n');

const stub = (n: string): string => `---\ntype: person\nstatus: stub\ncreated: 2026-11-30\n---\n# ${n}\n\n## 메모\n\n`;
const sorted = (m: Map<string, string>) => [...m.entries()].sort(([a], [b]) => a.localeCompare(b));

async function seed() {
  const made = makeDeps(
    routingLlm({
      summary: () =>
        rawSummaryJson({
          action_items: [{ task: '초안 정리', owner: '화자 1', owner_inferred: true, due: '2026-12-04', timestamps: ['00:02:10'] }],
        }),
    }).llm,
  );
  const mk = async (title: string, hour: number) =>
    (
      await processPastedTranscript(made.deps, {
        text: TEXT,
        title,
        project: '알파',
        attendees: [],
        startedAt: new Date(2026, 10, 30, hour, 0, 0),
      })
    ).notePath;
  const a = await mk('첫회의', 10);
  const b = await mk('둘째회의', 14);
  await assignSpeakers(made.deps, a, { '화자 1': '이바다', '화자 2': '박구름' });
  await assignSpeakers(made.deps, b, { '화자 1': '이바다' });
  return { ...made, a, b };
}
type Seed = Awaited<ReturnType<typeof seed>>;
const speakersOf = async (s: Seed, p: string) => (await loadMeeting(s.deps, p)).transcript!.utterances.map((u) => u.speaker);

describe('personKey / validatePersonName', () => {
  it('matches sanitized and case variants', () => {
    expect(personKey('박/구름')).toBe(personKey('박 구름'));
    expect(personKey('Alice')).toBe(personKey('alice'));
  });
  it('rejects empty, numbered and too long names', () => {
    expect(validatePersonName(' ')).toEqual({ error: '이름을 입력해 주세요.' });
    expect('error' in validatePersonName('화자 1')).toBe(true);
    expect('error' in validatePersonName('가'.repeat(61))).toBe(true);
    expect(validatePersonName(' 김  하늘 ')).toEqual({ name: '김 하늘' });
  });
});

describe('findPeopleUsage / delete / cleanup', () => {
  it('counts speakers, attendees and mentions per meeting', async () => {
    const s = await seed();
    const u = (await findPeopleUsage(s.deps, ['이바다', '박구름'])).get(personKey('이바다'))!;
    expect(u.meetings.map((m) => m.path).sort()).toEqual([s.a, s.b].sort());
    expect(u.meetings.every((m) => m.speaker === 2)).toBe(true);
    const k = (await findPeopleUsage(s.deps, ['박구름'])).get(personKey('박구름'))!;
    expect(k.meetings).toHaveLength(1);
    expect(k.meetings[0].speaker).toBe(1);
  });

  it('trashUnusedStubs trashes only the leftover stub no meeting uses', async () => {
    const s = await seed();
    s.vault.files.set('R2P/People/최노을.md', stub('최노을'));
    const r = await trashUnusedStubs(s.deps);
    expect(r.trashed).toEqual(['최노을']);
    expect(s.vault.trashed).toEqual(['R2P/People/최노을.md']);
    expect(s.vault.files.has('R2P/People/이바다.md')).toBe(true);
  });

  it('deletePerson: unused stub trashed, in-use refused without writes, touched needs allowTouched', async () => {
    const s = await seed();
    s.vault.files.set('R2P/People/최노을.md', stub('최노을'));
    s.vault.files.set('R2P/People/오하나.md', `${stub('오하나')}내가 쓴 메모\n`);
    const before = new Map(s.vault.files);
    const used = await deletePerson(s.deps, '이바다', { allowTouched: false });
    expect(used.status).toBe('in-use');
    expect(used.usage!.meetings).toHaveLength(2);
    expect(sorted(s.vault.files)).toEqual(sorted(before));
    expect((await deletePerson(s.deps, '오하나', { allowTouched: false })).status).toBe('touched');
    expect((await deletePerson(s.deps, '오하나', { allowTouched: true })).status).toBe('trashed');
    expect((await deletePerson(s.deps, '최노을', { allowTouched: false })).status).toBe('trashed');
    expect((await deletePerson(s.deps, '없는이름', { allowTouched: false })).status).toBe('missing');
  });

  it('trashOrphanStubs keeps names still used, kept names and numbered labels', async () => {
    const s = await seed();
    s.vault.files.set('R2P/People/최노을.md', stub('최노을'));
    expect((await trashOrphanStubs(s.deps, ['이바다', '화자 1'], [])).trashed).toEqual([]);
    expect((await trashOrphanStubs(s.deps, ['최노을'], ['최노을'])).trashed).toEqual([]);
    expect((await trashOrphanStubs(s.deps, ['최노을'], [])).trashed).toEqual(['최노을']);
  });
});

describe('rename everywhere', () => {
  it('previews counts, applies across two meetings, and one undo restores every file byte for byte', async () => {
    const s = await seed();
    s.vault.files.set('R2P/People/김하늘.md', stub('김하늘')); // guessed attendees create no People notes
    const before = new Map(s.vault.files);
    const p = await previewPersonRename(s.deps, '이바다', '김하늘');
    expect(p.items).toHaveLength(2);
    expect(p.items.every((i) => i.skip === null && i.speaker === 2)).toBe(true);
    expect(p.people).toBe('merge'); // 김하늘 already has a note
    expect((await previewPersonRename(s.deps, '이바다', '정다솜')).people).toBe('create');
    expect(p.tooLargeForUndo).toBe(false);

    const r = await applyPersonRename(s.deps, p);
    expect(r.done).toHaveLength(2);
    expect(r.failed).toEqual([]);
    expect(r.people.trashed).toEqual(['이바다']);
    expect(await speakersOf(s, s.a)).toEqual(['김하늘', '박구름', '김하늘']);
    expect(await speakersOf(s, s.b)).toEqual(['김하늘', '화자 2', '김하늘']);
    for (const path of [s.a, s.b]) {
      const text = s.vault.get(path);
      expect(text).not.toContain('이바다');
    }
    expect(s.vault.get('R2P/Projects/알파/알파.md')).not.toContain('이바다');
    expect(s.vault.files.has('R2P/People/이바다.md')).toBe(false);
    expect(s.vault.files.has('R2P/People/김하늘.md')).toBe(true);

    const u = await undoRecorded(s.vault, r.undo!);
    expect(u.skipped.map((x) => x.path)).toEqual(['R2P/People/이바다.md']); // the trashed stub is never restored
    for (const [k, v] of before) if (!k.startsWith('R2P/People/')) expect(s.vault.files.get(k)).toBe(v);
  });

  it('skips a meeting with an unfinished move and keeps the old stub', async () => {
    const s = await seed();
    s.vault.files.set(s.b, patchFrontmatter(s.vault.get(s.b), [['moving_from', '베타']]));
    const p = await previewPersonRename(s.deps, '이바다', '김하늘');
    expect(p.items.filter((i) => i.skip !== null)).toHaveLength(1);
    const r = await applyPersonRename(s.deps, p);
    expect(r.done).toEqual([s.a]);
    expect(r.skipped).toHaveLength(1);
    expect(r.people.trashed).toEqual([]);
    expect(r.warnings.join(' ')).toContain('남겨 두었습니다');
    expect(s.vault.files.has('R2P/People/이바다.md')).toBe(true);
  });

  it('the skip callback is honoured at preview time', async () => {
    const s = await seed();
    const p = await previewPersonRename(s.deps, '이바다', '김하늘', { skip: (path) => (path === s.a ? '처리 중' : null) });
    expect(p.items.find((i) => i.path === s.a)!.skip).toBe('지금 처리 중인 회의입니다');
  });

  it('keeps a People note with content and a case-only change', async () => {
    const s = await seed();
    s.vault.files.set('R2P/People/이바다.md', `${stub('이바다')}내가 쓴 메모\n`);
    const p = await previewPersonRename(s.deps, '이바다', '김하늘');
    expect(p.people).toBe('kept-touched');
    const r = await applyPersonRename(s.deps, p);
    expect(r.people.note).toContain('직접 쓴 내용');
    expect(s.vault.files.has('R2P/People/이바다.md')).toBe(true);
    const s2 = await seed();
    expect((await previewPersonRename(s2.deps, '이바다', '이바다')).people).toBe('kept-case');
  });

  it('merges into an existing person and remembers in the glossary only on request', async () => {
    const s = await seed();
    s.vault.files.set('R2P/People/김하늘.md', stub('김하늘'));
    const p = await previewPersonRename(s.deps, '이바다', '김하늘');
    expect(p.people).toBe('merge');
    const r = await applyPersonRename(s.deps, p, { remember: true });
    expect(r.glossary).toBe(true);
    const g = [...s.vault.files.entries()].find(([k]) => k.endsWith('Glossary.md'));
    expect(g?.[1] ?? '').toContain('이바다');
    const s2 = await seed();
    const r2 = await applyPersonRename(s2.deps, await previewPersonRename(s2.deps, '이바다', '김하늘'));
    expect(r2.glossary).toBe(false);
    expect([...s2.vault.files.keys()].some((k) => k.endsWith('Glossary.md'))).toBe(false);
  });
});
