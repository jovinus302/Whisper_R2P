import { describe, expect, it, vi } from 'vitest';
import { cleanGlossaryConflicts, deleteGlossaryEntry, importDeviceGlossary, loadGlossary, saveGlossaryEntry } from '../../src/app';
import { InvalidInputError } from '../../src/vault';
import { GLOSSARY_TEMPLATE, parseGlossary } from '../../src/glossary';
import { readGlossary } from '../../src/glossary/store';
import { makeDeps, routingLlm } from '../app/helpers';
import { FakeVault } from '../vault/fakeVault';

const PATH = 'R2P/00 Context/Glossary.md';

describe('glossary store', () => {
  it('reads a missing note as empty', async () => {
    const r = await readGlossary(new FakeVault(), 'R2P');
    expect(r.text).toBeNull();
    expect(r.parsed.entries).toEqual([]);
    expect(r.path).toBe(PATH);
  });

  it('creates the note from the template on the first save', async () => {
    const { deps, vault } = makeDeps(routingLlm().llm);
    const r = await saveGlossaryEntry(deps, { term: 'R2P', category: '약어', variants: ['알투피'] }, 'merge');
    expect(r.written).toEqual([PATH]);
    const text = vault.get(PATH);
    expect(text.startsWith(GLOSSARY_TEMPLATE)).toBe(true);
    expect(parseGlossary(text).entries).toMatchObject([{ term: 'R2P', category: '약어', variants: ['알투피'] }]);
    expect((await loadGlossary(deps)).parsed.entries).toHaveLength(1);
  });

  it('keeps both of two concurrent saves', async () => {
    const { deps, vault } = makeDeps(routingLlm().llm);
    await Promise.all([
      saveGlossaryEntry(deps, { term: '알파', variants: ['알퍼'] }, 'merge'),
      saveGlossaryEntry(deps, { term: 'Betaflow', variants: ['베타프로'] }, 'merge'),
      saveGlossaryEntry(deps, { term: '감마', variants: ['감마마'] }, 'merge'),
    ]);
    expect(parseGlossary(vault.get(PATH)).entries.map((e) => e.term).sort()).toEqual(['Betaflow', '감마', '알파'].sort());
  });

  it('rejects invalid input without writing', async () => {
    const { deps, vault } = makeDeps(routingLlm().llm);
    await expect(saveGlossaryEntry(deps, { term: '' }, 'merge')).rejects.toThrow(InvalidInputError);
    await expect(saveGlossaryEntry(deps, { term: 'R2P', variants: ['R2P'] }, 'merge')).rejects.toThrow('틀린 표기와 바른 표기가 같습니다.');
    await expect(saveGlossaryEntry(deps, { term: 'R2P', variants: ['화자1'] }, 'merge')).rejects.toThrow(InvalidInputError);
    expect(vault.files.has(PATH)).toBe(false);
    expect(vault.writes).toEqual([]);
  });

  it('deletes entries and cleans conflict markers', async () => {
    const { deps, vault } = makeDeps(routingLlm().llm);
    await saveGlossaryEntry(deps, { term: '알파' }, 'merge');
    await saveGlossaryEntry(deps, { term: '감마' }, 'merge');
    await deleteGlossaryEntry(deps, '알파');
    expect(parseGlossary(vault.get(PATH)).entries.map((e) => e.term)).toEqual(['감마']);
    vault.files.set(PATH, vault.get(PATH) + '<<<<<<< HEAD\n- 델타\n=======\n- 엡실론\n>>>>>>> x\n');
    const r = await cleanGlossaryConflicts(deps);
    expect(r.written).toEqual([PATH]);
    const g = parseGlossary(vault.get(PATH));
    expect(g.conflictMarkers).toBe(false);
    expect(g.entries.map((e) => e.term)).toEqual(['감마', '델타', '엡실론']);
    expect((await deleteGlossaryEntry(deps, '없음')).written).toEqual([]);
  });

  it('imports the device list into the note and empties the setting', async () => {
    const { deps, vault } = makeDeps(routingLlm().llm);
    const persist = vi.fn(async () => {});
    deps.persistSettings = persist;
    deps.settings.glossary = ['알파 프로젝트', 'Betaflow', 'Betaflow'];
    const r = await importDeviceGlossary(deps);
    expect(r.added).toBe(2);
    expect(deps.settings.glossary).toEqual([]);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(parseGlossary(vault.get(PATH)).entries.map((e) => e.term).sort()).toEqual(['Betaflow', '알파 프로젝트'].sort());
  });
});
