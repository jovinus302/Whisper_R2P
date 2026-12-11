import { describe, expect, it } from 'vitest';
import { processRecording, vocabularyHints } from '../../src/app';
import { fixtureSource } from '../audio/helpers';
import { FakeVault } from '../vault/fakeVault';
import { makeDeps, routingLlm } from './helpers';

class ThrowingPeopleVault extends FakeVault {
  armed = false;
  async list(folder: string): Promise<string[]> {
    if (this.armed && folder.endsWith('/People')) throw new Error('boom');
    return super.list(folder);
  }
}

const seed = async (vault: FakeVault, over = {}) => {
  const { llm } = routingLlm();
  const { deps } = makeDeps(llm, over, vault);
  await processRecording(deps, {
    source: fixtureSource('tone-silence.m4a'),
    title: '주간회의',
    project: '알파',
    attendees: [],
    startedAt: new Date(2026, 10, 30, 14, 0, 0),
  });
  vault.files.set(
    'R2P/Projects/알파/알파.md',
    vault.get('R2P/Projects/알파/알파.md').replace('- 용어: 설명', '- 스프린트: 두 주 단위 작업 묶음'),
  );
  vault.files.set('R2P/00 Context/Glossary.md', '## 용어\n\n- 감마\n- 델타 ← 델타파\n');
  vault.files.set('R2P/People/최민수.md', '---\ntype: person\n---\n');
  vault.files.set('R2P/People/김하늘.md', '---\ntype: person\n---\n');
  return deps;
};

describe('vocabularyHints', () => {
  it('orders: project glossary, entries with variants, other entries, projects, device list, people', async () => {
    const deps = await seed(new FakeVault(), { glossary: ['온보딩'] });
    const h = await vocabularyHints(deps, { project: '알파', attendees: ['김하늘'] });
    expect(h.terms).toEqual(['스프린트', '델타', '감마', '알파', '온보딩']);
    // People are for the summarizer's <people> only, never transcription glossary terms
    expect(h.people).toEqual(['최민수']); // (no stub for the pipeline's guessed attendee)
    expect(h.misheard).toEqual([{ right: '델타', wrong: ['델타파'] }]);
    expect(h.rules).toEqual([{ wrong: '델타파', right: '델타' }]);
  });

  it('keeps People names (e.g. with a title) out of terms', async () => {
    const vault = new FakeVault();
    const deps = await seed(vault);
    vault.files.set('R2P/People/가나다 파트장.md', '---\ntype: person\n---\n');
    const h = await vocabularyHints(deps, { project: '알파', attendees: [] });
    expect(h.people).toContain('가나다 파트장');
    expect(h.terms).not.toContain('가나다 파트장');
    expect(h.terms.join(' ')).not.toContain('가나다');
  });

  it('puts the meeting-specific fixes first and skips invalid ones', async () => {
    const deps = await seed(new FakeVault());
    const h = await vocabularyHints(deps, { attendees: [], meetingFixes: ['베타 → 감마', '깨진 항목'] });
    expect(h.rules).toEqual([
      { wrong: '베타', right: '감마' },
      { wrong: '델타파', right: '델타' },
    ]);
  });

  it('skips a source that throws', async () => {
    const vault = new ThrowingPeopleVault();
    const deps = await seed(vault);
    vault.armed = true;
    const h = await vocabularyHints(deps, { project: '알파', attendees: [] });
    expect(h.terms).toContain('감마');
    expect(h.people).toEqual([]);
  });

  it('caps misheard entries at 3 variants each and 20 entries', async () => {
    const vault = new FakeVault();
    const deps = await seed(vault);
    const lines = Array.from({ length: 25 }, (_, i) => `- 용어${i} ← 오${i}가, 오${i}나, 오${i}다, 오${i}라`).join('\n');
    vault.files.set('R2P/00 Context/Glossary.md', `## 용어\n\n${lines}\n`);
    const h = await vocabularyHints(deps, { attendees: [] });
    expect(h.misheard).toHaveLength(20);
    expect(h.misheard[0].wrong).toHaveLength(3);
    expect(h.rules).toHaveLength(100);
  });
});
