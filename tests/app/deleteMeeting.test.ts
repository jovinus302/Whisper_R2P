import { describe, expect, it } from 'vitest';
import { deleteMeeting, describeMeetingDeletion } from '../../src/app/deleteMeeting';
import { applyContextUpdate, ensureProjectNote, readProjectContext } from '../../src/context';
import { InvalidInputError, parseMeetingNote, writeMeetingNotes } from '../../src/vault';
import { FakeVault } from '../vault/fakeVault';
import { makeInput, ROOT } from '../vault/fixtures';
import { CFG, NOW } from '../context/helpers';
import { makeDeps, routingLlm } from './helpers';

async function seedWithProject() {
  const vault = new FakeVault();
  const r = await writeMeetingNotes(vault, ROOT, makeInput());
  const doc = parseMeetingNote(r.meetingPath, (await vault.read(r.meetingPath)) as string);
  const actions = doc.canonical?.summary?.actionItems ?? [];
  await ensureProjectNote(vault, ROOT, '알파', NOW);
  await applyContextUpdate(
    vault,
    CFG,
    {
      project: '알파',
      source: { kind: 'meeting', meetingNote: doc.name, meetingDate: '2026-11-30' },
      date: '2026-11-30',
      newState: null,
      addDecisions: [{ text: '베타 출시는 1월로 한다', analysisId: null }],
      addActions: actions.map((a) => ({ ...a, sourceNote: doc.name })),
      resolveActions: [],
      updateActions: [],
      linkMeeting: { date: '2026-11-30', name: doc.name },
    },
    NOW,
  );
  return { vault, path: r.meetingPath, name: doc.name, actions };
}

describe('deleteMeeting', () => {
  it('cleans the project, forgets the recording and trashes transcript and meeting note', async () => {
    const s = await seedWithProject();
    const { deps } = makeDeps(routingLlm().llm, {}, s.vault);
    await deps.jobs.recordProcessed('fp-1', s.path);
    await deps.jobs.recordProcessed('fp-2', 'other/note.md');
    const transcript = [...s.vault.files.keys()].find((k) => k.includes('/Transcripts/')) as string;

    const info = await describeMeetingDeletion(deps, s.path);
    expect(info).toMatchObject({ project: '알파', transcriptCount: 1, actions: s.actions.length, decisions: 1 });

    const r = await deleteMeeting(deps, s.path);
    expect(r.trashed).toEqual([transcript, s.path]);
    expect(s.vault.files.has(s.path)).toBe(false);
    expect(s.vault.files.has(transcript)).toBe(false);
    expect(r.projects).toEqual(['알파']);
    expect(r.removal.join('\n')).toContain('‘알파’');
    const ctx = (await readProjectContext(s.vault, ROOT, '알파'))!;
    expect(ctx.meetings).toEqual([]);
    expect(ctx.actions).toEqual([]);
    expect(ctx.decisions).toEqual([]);
    expect(await deps.jobs.isProcessed('fp-1')).toBeNull();
    expect(await deps.jobs.isProcessed('fp-2')).toBe('other/note.md');
    expect(s.vault.get(`${ROOT}/00 Context/Index.md`)).not.toContain(`[[${s.name}]]`);
  });

  it('an interrupted delete is finished by calling it again', async () => {
    const s = await seedWithProject();
    const { deps } = makeDeps(routingLlm().llm, {}, s.vault);
    const realTrash = s.vault.trash.bind(s.vault);
    let fail = true;
    s.vault.trash = async (p: string) => {
      if (fail && p === s.path) throw new Error('trash failed');
      await realTrash(p);
    };
    await expect(deleteMeeting(deps, s.path)).rejects.toThrow('trash failed');
    // the project side is already clean, the meeting note still exists
    expect((await readProjectContext(s.vault, ROOT, '알파'))!.meetings).toEqual([]);
    expect(s.vault.files.has(s.path)).toBe(true);
    fail = false;
    const r = await deleteMeeting(deps, s.path);
    expect(r.trashed).toContain(s.path);
    expect(s.vault.files.has(s.path)).toBe(false);
  });

  it('refuses before any write when the vault cannot trash', async () => {
    const s = await seedWithProject();
    const { deps } = makeDeps(routingLlm().llm, {}, s.vault);
    (s.vault as { trash?: unknown }).trash = undefined;
    const n = s.vault.writes.length;
    await expect(deleteMeeting(deps, s.path)).rejects.toBeInstanceOf(InvalidInputError);
    expect(s.vault.writes.length).toBe(n);
    expect(s.vault.files.has(s.path)).toBe(true);
  });
});
