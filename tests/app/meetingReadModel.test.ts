import { describe, expect, it } from 'vitest';
import { canonicalStateOf, digestMeetingNote, summaryLineOf } from '../../src/app/meetingReadModel';
import { writeMeetingNotes } from '../../src/vault';
import type { CanonicalRecord } from '../../src/vault';
import { FakeVault } from '../vault/fakeVault';
import { makeInput, makeSummary, MEETING_PATH, ROOT } from '../vault/fixtures';

async function noteText(over = {}): Promise<{ path: string; text: string }> {
  const vault = new FakeVault();
  const r = await writeMeetingNotes(vault, ROOT, makeInput(over));
  return { path: r.meetingPath, text: (await vault.read(r.meetingPath)) as string };
}

describe('digestMeetingNote', () => {
  it('structured: first summary line and undone action count', async () => {
    const { path, text } = await noteText();
    expect(path).toBe(MEETING_PATH);
    const d = digestMeetingNote(path, text);
    expect(d).toMatchObject({ canonical: 'structured', summaryLine: '알파 출시 일정을 논의했다.', openActions: 2, unreadable: false });
  });

  it('placeholder when the summary failed', async () => {
    const { path, text } = await noteText({ summary: null, summaryFailure: 'timeout' });
    const d = digestMeetingNote(path, text);
    expect(d.canonical).toBe('placeholder');
    expect(d.summaryLine).toBeNull();
    expect(d.unreadable).toBe(false);
  });

  it('never throws on garbage', () => {
    expect(digestMeetingNote('R2P/Meetings/x.md', 'not a note at all')).toEqual({
      summaryLine: null,
      canonical: 'none',
      openActions: 0,
      unreadable: true,
    });
  });

  it('counts only undone actions', async () => {
    const s = makeSummary();
    s.actionItems[0] = { ...s.actionItems[0], done: true };
    const { path, text } = await noteText({ summary: s });
    expect(digestMeetingNote(path, text).openActions).toBe(1);
  });
});

describe('summaryLineOf', () => {
  const rec = (over: Partial<CanonicalRecord>): CanonicalRecord =>
    ({ origin: { kind: 'pasted' }, format: 'markdown', markdown: '', summary: null, ...over }) as unknown as CanonicalRecord;

  it('null for none and placeholder', () => {
    expect(summaryLineOf(null)).toBeNull();
    expect(canonicalStateOf(null)).toBe('none');
    expect(summaryLineOf(rec({ origin: { kind: 'placeholder' } as never, markdown: '안내' }))).toBeNull();
  });

  it('markdown: first text line, skipping headings', () => {
    const r = rec({ markdown: '## 요약\n\n- 알파 일정이 확정되었다.\n- 둘째' });
    expect(canonicalStateOf(r)).toBe('markdown');
    expect(summaryLineOf(r)).toBe('알파 일정이 확정되었다.');
  });

  it('cuts at 120 characters with an ellipsis', () => {
    const long = '가'.repeat(200);
    const line = summaryLineOf(rec({ markdown: long }));
    expect(line).toBe(`${'가'.repeat(120)}…`);
    expect(summaryLineOf(rec({ markdown: long }), 10)).toBe(`${'가'.repeat(10)}…`);
  });
});
