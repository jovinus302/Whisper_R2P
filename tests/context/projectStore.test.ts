import { describe, expect, it } from 'vitest';
import { FakeVault } from '../vault/fakeVault';
import { InvalidInputError, NoteNotFoundError, VaultWriteError } from '../../src/vault';
import type { ContextUpdate } from '../../src/vault';
import {
  applyContextUpdate,
  ensureProjectNote,
  listProjects,
  openActions,
  readProjectContext,
} from '../../src/context/projectStore';
import { readProjectRegistry } from '../../src/context/indexNote';
import { action, CFG, NOW, ROOT } from './helpers';

const NOTE_PATH = `${ROOT}/Projects/알파/알파.md`;
const INDEX = `${ROOT}/00 Context/Index.md`;

const update = (over: Partial<ContextUpdate> = {}): ContextUpdate => ({
  project: '알파',
  source: { kind: 'meeting', meetingNote: '2026-11-30 1400 주간회의', meetingDate: '2026-11-30' },
  date: '2026-11-30',
  newState: null,
  addDecisions: [{ text: '결정 하나', analysisId: null }],
  addActions: [],
  resolveActions: [],
  updateActions: [],
  linkMeeting: null,
  ...over,
});

describe('ensureProjectNote', () => {
  it('creates and registers once, never overwrites', async () => {
    const v = new FakeVault();
    const r1 = await ensureProjectNote(v, ROOT, '알파', NOW);
    expect(r1).toEqual({ path: NOTE_PATH, created: true, written: [NOTE_PATH, INDEX] });
    expect(await readProjectRegistry(v, ROOT)).toEqual(['알파']);
    const text = v.get(NOTE_PATH);
    const r2 = await ensureProjectNote(v, ROOT, '알파', NOW);
    expect(r2).toEqual({ path: NOTE_PATH, created: false, written: [] });
    expect(v.get(NOTE_PATH)).toBe(text);
    expect(v.writes).toHaveLength(2);
  });

  it('refuses Unsorted', async () => {
    await expect(ensureProjectNote(new FakeVault(), ROOT, 'Unsorted', NOW)).rejects.toBeInstanceOf(InvalidInputError);
  });

  it('reports a write failure with a VaultWriteError', async () => {
    const v = new FakeVault();
    v.failOnWrite = (p) => p === NOTE_PATH;
    await expect(ensureProjectNote(v, ROOT, '알파', NOW)).rejects.toBeInstanceOf(VaultWriteError);
    expect(await readProjectRegistry(v, ROOT)).toEqual([]);
  });
});

describe('readProjectContext', () => {
  it('is null when absent and parsed when present, never writing', async () => {
    const v = new FakeVault();
    expect(await readProjectContext(v, ROOT, '알파')).toBeNull();
    await ensureProjectNote(v, ROOT, '알파', NOW);
    const n = v.writes.length;
    const ctx = await readProjectContext(v, ROOT, '알파');
    expect(ctx?.project).toBe('알파');
    expect(ctx?.state).toBe('');
    expect(v.writes.length).toBe(n);
  });
});

describe('applyContextUpdate', () => {
  it('writes only the project note, only when changed', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '알파', NOW);
    const n = v.writes.length;
    const r = await applyContextUpdate(v, CFG, update(), NOW);
    expect(r.changed).toBe(true);
    expect(r.written).toEqual([NOTE_PATH]);
    expect(r.report.decisionsAdded).toBe(1);
    expect(v.writes.length).toBe(n + 1);
    const again = await applyContextUpdate(v, CFG, update(), NOW);
    expect(again.changed).toBe(false);
    expect(again.written).toEqual([]);
    expect(v.writes.length).toBe(n + 1);
  });

  it('requires an existing note', async () => {
    await expect(applyContextUpdate(new FakeVault(), CFG, update(), NOW)).rejects.toBeInstanceOf(NoteNotFoundError);
  });

  it('validates provenance and refuses Unsorted', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '알파', NOW);
    const approved = (adviceId: string, changeIds: string[]): ContextUpdate['source'] => ({
      kind: 'approved', meetingNote: 'N', adviceId, analysisId: 'an-1', changeIds,
    });
    await expect(applyContextUpdate(v, CFG, update({ source: approved('adv-1', []) }), NOW)).rejects.toBeInstanceOf(InvalidInputError);
    await expect(applyContextUpdate(v, CFG, update({ source: approved('', ['r0c1']) }), NOW)).rejects.toBeInstanceOf(InvalidInputError);
    await expect(
      applyContextUpdate(v, CFG, update({ source: { kind: 'meeting', meetingNote: '', meetingDate: '2026-11-30' } }), NOW),
    ).rejects.toBeInstanceOf(InvalidInputError);
    await expect(applyContextUpdate(v, CFG, update({ project: 'Unsorted' }), NOW)).rejects.toBeInstanceOf(InvalidInputError);
    const ok = await applyContextUpdate(v, CFG, update({ source: approved('adv-1', ['r0c1']) }), NOW);
    expect(ok.changed).toBe(true);
  });

  it('maps a write failure to VaultWriteError', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '알파', NOW);
    v.failOnWrite = (p) => p === NOTE_PATH;
    await expect(applyContextUpdate(v, CFG, update(), NOW)).rejects.toBeInstanceOf(VaultWriteError);
  });
});

describe('listProjects / openActions', () => {
  it('unions the registry with extensionless list entries, sorted, without Unsorted', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '알파', NOW);
    await ensureProjectNote(v, ROOT, '베타', NOW);
    // a future adapter that lists folders
    v.files.set(`${ROOT}/Projects/감마`, '');
    v.files.set(`${ROOT}/Projects/Unsorted`, '');
    v.files.set(`${ROOT}/Projects/readme.md`, '');
    expect(await listProjects(v, ROOT)).toEqual(['감마', '베타', '알파'].sort());
  });

  it('openActions filters done items', async () => {
    const v = new FakeVault();
    await ensureProjectNote(v, ROOT, '알파', NOW);
    await applyContextUpdate(v, CFG, update({ addActions: [action('a-1', '하나'), action('a-2', '둘')], resolveActions: [{ id: 'a-1', evidence: 'x' }] }), NOW);
    // resolve in the same update targets an id that was just added: allowed
    const ctx = await readProjectContext(v, ROOT, '알파');
    expect(ctx?.actions).toHaveLength(2);
    expect(openActions(ctx!).map((a) => a.id)).toEqual(['a-2']);
  });
});
