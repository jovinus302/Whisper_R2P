import { describe, expect, it } from 'vitest';
import { ensurePeopleStubs, isUntouchedStub, listPeople, personKey, readPeople, trashPersonNote } from '../../src/vault/people';
import { FakeVault } from './fakeVault';
import { NOW } from './fixtures';

describe('listPeople', () => {
  it('lists note names sorted, ignoring non-markdown files and other folders', async () => {
    const vault = new FakeVault({
      'R2P/People/이바다.md': '',
      'R2P/People/김하늘.md': '',
      'R2P/People/notes.txt': '',
      'R2P/People/하위/박구름.md': '',
      'R2P/Projects/알파/알파.md': '',
    });
    expect(await listPeople(vault, 'R2P')).toEqual(['김하늘', '이바다']);
    expect(await listPeople(new FakeVault(), 'R2P')).toEqual([]);
  });
});

describe('ensurePeopleStubs', () => {
  it('creates stubs only for real names that do not exist yet', async () => {
    const vault = new FakeVault({ 'R2P/People/김하늘.md': '---\ntype: person\nstatus: reviewed\n---\n# 김하늘\n\n내가 쓴 메모\n' });
    const before = vault.get('R2P/People/김하늘.md');
    const r = await ensurePeopleStubs(vault, 'R2P', ['김하늘', '이바다', '화자1', 'Speaker 2', '참석자3', '  ', '이바다', '박/구름'], NOW);
    expect(r).toEqual({ created: ['이바다', '박 구름'], failed: [] });
    expect(vault.writes).toEqual(['R2P/People/이바다.md', 'R2P/People/박 구름.md']);
    expect(vault.get('R2P/People/김하늘.md')).toBe(before);
    expect(vault.get('R2P/People/이바다.md')).toBe('---\ntype: person\nstatus: stub\ncreated: 2026-11-30\n---\n# 이바다\n\n## 메모\n\n');
  });
  it('never overwrites on a second run', async () => {
    const vault = new FakeVault();
    await ensurePeopleStubs(vault, 'R2P', ['이바다'], NOW);
    vault.files.set('R2P/People/이바다.md', '내가 고쳤다');
    vault.writes.length = 0;
    const r = await ensurePeopleStubs(vault, 'R2P', ['이바다'], NOW);
    expect(r.created).toEqual([]);
    expect(vault.writes).toEqual([]);
    expect(vault.get('R2P/People/이바다.md')).toBe('내가 고쳤다');
  });
  it('reports write failures per name', async () => {
    const vault = new FakeVault();
    vault.failOnWrite = (p) => p.includes('이바다');
    const r = await ensurePeopleStubs(vault, 'R2P', ['이바다', '김철수'], NOW);
    expect(r).toEqual({ created: ['김철수'], failed: ['이바다'] });
  });
  it('works without a root folder', async () => {
    const vault = new FakeVault();
    await ensurePeopleStubs(vault, '', ['홍길동'], NOW);
    expect(vault.files.has('People/홍길동.md')).toBe(true);
  });
});

describe('isUntouchedStub / personKey / trashPersonNote', () => {
  const fresh = '---\ntype: person\nstatus: stub\ncreated: 2026-11-30\n---\n# 이바다\n\n## 메모\n\n';
  it('recognises untouched stubs only', () => {
    expect(isUntouchedStub(fresh)).toBe(true);
    expect(isUntouchedStub(fresh.replace(/\n/g, '\r\n'))).toBe(true);
    expect(isUntouchedStub(fresh.replace('# 이바다', '# 다른 제목'))).toBe(true);
    expect(isUntouchedStub(fresh + '직접 쓴 메모\n')).toBe(false);
    expect(isUntouchedStub(fresh.replace('status: stub', 'status: reviewed'))).toBe(false);
    expect(isUntouchedStub(fresh.replace('created: 2026-11-30', 'created: 2026-11-30\nalias: x'))).toBe(false);
    expect(isUntouchedStub('# 이바다\n\n## 메모\n')).toBe(false);
  });
  it('keys sanitized and case variants together', () => {
    expect(personKey('박/구름')).toBe(personKey('박 구름'));
    expect(personKey('Alice')).toBe(personKey('alice'));
  });
  it('readPeople flags stubs; trashPersonNote respects onlyStub', async () => {
    const vault = new FakeVault({ 'R2P/People/이바다.md': fresh, 'R2P/People/김하늘.md': fresh + '메모\n' });
    expect((await readPeople(vault, 'R2P')).map((p) => [p.name, p.stub])).toEqual([
      ['김하늘', false],
      ['이바다', true],
    ]);
    expect(await trashPersonNote(vault, 'R2P', '김하늘', { onlyStub: true })).toBe('touched');
    expect(await trashPersonNote(vault, 'R2P', '이바다', { onlyStub: true })).toBe('trashed');
    expect(await trashPersonNote(vault, 'R2P', '이바다', { onlyStub: true })).toBe('missing');
    expect(await trashPersonNote(vault, 'R2P', '김하늘', { onlyStub: false })).toBe('trashed');
    const noTrash = new FakeVault({ 'R2P/People/이바다.md': fresh });
    (noTrash as { trash?: unknown }).trash = undefined;
    expect(await trashPersonNote(noTrash, 'R2P', '이바다', { onlyStub: true })).toBe('unsupported');
  });
});
