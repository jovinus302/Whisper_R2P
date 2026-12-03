import { describe, expect, it } from 'vitest';
import { moveMeetingToProject, trashEmptyAutoProject } from '../../src/app/assignProject';
import { ensureProjectNote, readProjectContext } from '../../src/context';
import { InvalidInputError, parseMeetingNote, writeMeetingNotes } from '../../src/vault';
import { FakeVault } from '../vault/fakeVault';
import { makeInput, ROOT } from '../vault/fixtures';
import { NOW } from '../context/helpers';
import { makeDeps, routingLlm } from './helpers';

const deps = (vault: FakeVault) => makeDeps(routingLlm().llm, {}, vault).deps;

describe('moveMeetingToProject', () => {
  it('moves a meeting from one project to another and unfiles it again', async () => {
    const vault = new FakeVault();
    const r = await writeMeetingNotes(vault, ROOT, makeInput({ project: '베타' }));
    await ensureProjectNote(vault, ROOT, '베타', NOW);
    const d = deps(vault);
    const moved = await moveMeetingToProject(d, r.meetingPath, '알파');
    expect(moved).toMatchObject({ from: '베타', project: '알파', unfiled: false });
    expect(parseMeetingNote(r.meetingPath, vault.get(r.meetingPath)).frontmatter.project).toBe('알파');
    const un = await moveMeetingToProject(d, r.meetingPath, 'Unsorted');
    expect(un).toMatchObject({ from: '알파', unfiled: true });
    expect((await readProjectContext(vault, ROOT, '알파'))!.meetings).toEqual([]);
  });
});

describe('trashEmptyAutoProject', () => {
  it('trashes an empty auto-created project and keeps a normal or non-empty one', async () => {
    const vault = new FakeVault();
    const d = deps(vault);
    await ensureProjectNote(vault, ROOT, '자동', NOW, { autoCreatedFrom: '2026-11-30 1400 회의' });
    await ensureProjectNote(vault, ROOT, '수동', NOW);
    expect((await trashEmptyAutoProject(d, '수동')).trashed).toEqual([]);
    expect(vault.files.has(`${ROOT}/Projects/수동/수동.md`)).toBe(true);
    const r = await trashEmptyAutoProject(d, '자동');
    expect(r.trashed).toEqual([`${ROOT}/Projects/자동/자동.md`]);
    expect(vault.files.has(`${ROOT}/Projects/자동/자동.md`)).toBe(false);
    expect(vault.folders.has(`${ROOT}/Projects/자동`)).toBe(false);
  });

  it('keeps the project folder when something else is in it', async () => {
    const vault = new FakeVault();
    const d = deps(vault);
    await ensureProjectNote(vault, ROOT, '자동', NOW, { autoCreatedFrom: '2026-11-30 1400 회의' });
    vault.files.set(`${ROOT}/Projects/자동/첨부.md`, 'x');
    await trashEmptyAutoProject(d, '자동');
    expect(vault.files.has(`${ROOT}/Projects/자동/첨부.md`)).toBe(true);
  });

  it('keeps an auto-created project whose glossary the user filled in', async () => {
    const vault = new FakeVault();
    const d = deps(vault);
    await ensureProjectNote(vault, ROOT, '자동', NOW, { autoCreatedFrom: '2026-11-30 1400 회의' });
    const path = `${ROOT}/Projects/자동/자동.md`;
    vault.files.set(path, vault.get(path).replace('- 용어: 설명', '- 베타: 시범 서비스'));
    expect((await trashEmptyAutoProject(d, '자동')).trashed).toEqual([]);
    expect(vault.files.has(path)).toBe(true);
  });

  it('refuses without trash support', async () => {
    const vault = new FakeVault();
    (vault as { trash?: unknown }).trash = undefined;
    await expect(trashEmptyAutoProject(deps(vault), 'x')).rejects.toBeInstanceOf(InvalidInputError);
  });
});
