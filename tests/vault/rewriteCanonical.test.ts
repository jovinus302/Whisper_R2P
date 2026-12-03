import { describe, expect, it } from 'vitest';
import { parseMeetingNote, parseCanonicalBody, patchFrontmatter, rewriteCanonicalSummary, writeMeetingNotes } from '../../src/vault';
import { FakeVault } from './fakeVault';
import { makeInput, makeSummary, ROOT } from './fixtures';

const LATER = new Date(2026, 11, 1, 9, 0, 0);

async function seed(over = {}) {
  const vault = new FakeVault();
  const r = await writeMeetingNotes(vault, ROOT, makeInput(over));
  const text = (await vault.read(r.meetingPath)) as string;
  return { vault, path: r.meetingPath, text, doc: parseMeetingNote(r.meetingPath, text) };
}

describe('rewriteCanonicalSummary', () => {
  it('writes the new summary, keeps the old one in history and leaves other bytes alone', async () => {
    const s = await seed();
    const next = { ...s.doc.canonical!.summary!, summary: ['새 한 줄'] };
    const r = await rewriteCanonicalSummary(s.vault, s.path, next, LATER);
    expect(r.written).toEqual([s.path]);
    expect(r.historyId).toBeTruthy();
    const after = parseMeetingNote(s.path, (await s.vault.read(s.path)) as string);
    expect(after.canonical?.summary?.summary).toEqual(['새 한 줄']);
    expect(after.canonical?.format).toBe('structured');
    expect(after.history).toHaveLength(1);
    expect(after.history[0].reason).toBe('correct');
    expect(after.history[0].previous.markdown).toBe(s.doc.canonical!.markdown);
    expect(parseCanonicalBody(after.canonical!.markdown)).toEqual(after.canonical!.summary);
    expect(after.warnings).toEqual([]);
    // text outside the managed blocks is the same
    const strip = (t: string): string => t.replace(/<!-- r2p:begin (canonical|history) -->[\s\S]*?<!-- r2p:end \1 -->/g, '');
    expect(strip((await s.vault.read(s.path)) as string)).toBe(strip(s.text));
  });

  it('refuses an unchanged summary and writes nothing', async () => {
    const s = await seed();
    const before = new Map(s.vault.files);
    await expect(rewriteCanonicalSummary(s.vault, s.path, s.doc.canonical!.summary!, LATER)).rejects.toThrow('바뀐 내용이 없습니다');
    expect(s.vault.files).toEqual(before);
  });

  it('keeps status reviewed', async () => {
    const s = await seed();
    s.vault.files.set(s.path, patchFrontmatter(s.text, [['status', 'reviewed']], []));
    const next = { ...makeSummary(), summary: ['고친 줄'] };
    await rewriteCanonicalSummary(s.vault, s.path, next, LATER);
    const after = parseMeetingNote(s.path, (await s.vault.read(s.path)) as string);
    expect(after.frontmatter.status).toBe('reviewed');
  });
});
