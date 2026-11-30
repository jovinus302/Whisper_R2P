import { firstTextLine, parseMeetingNote, stripObsidian, type CanonicalRecord } from '../vault';

/** Read-only helpers for the R2P app view (never writes a note). Imported by path, not through the barrel. */
export type CanonicalState = 'structured' | 'markdown' | 'placeholder' | 'none';

export interface NoteDigest {
  /** First line of the summary (structured) or first text line (markdown); null otherwise. */
  summaryLine: string | null;
  canonical: CanonicalState;
  /** Structured: action items not done; else 0. */
  openActions: number;
  /** parseMeetingNote threw. */
  unreadable: boolean;
}

export function canonicalStateOf(rec: CanonicalRecord | null): CanonicalState {
  if (!rec) return 'none';
  if (rec.origin.kind === 'placeholder') return 'placeholder';
  return rec.summary !== null ? 'structured' : 'markdown';
}

function cut(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t;
}

function markdownLine(markdown: string): string {
  const stripped = stripObsidian(markdown)
    .split(/\r?\n/)
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n');
  return firstTextLine(stripped);
}

export function summaryLineOf(rec: CanonicalRecord | null, max = 120): string | null {
  const state = canonicalStateOf(rec);
  if (!rec || state === 'none' || state === 'placeholder') return null;
  if (state === 'structured') {
    const first = rec.summary?.summary[0]?.trim();
    if (first) return cut(first, max);
  }
  const line = markdownLine(rec.markdown);
  return line === '' ? null : cut(line, max);
}

export function digestMeetingNote(path: string, text: string): NoteDigest {
  try {
    const doc = parseMeetingNote(path, text);
    const rec = doc.canonical;
    const open = rec?.summary ? rec.summary.actionItems.filter((a) => !a.done).length : 0;
    return { summaryLine: summaryLineOf(rec), canonical: canonicalStateOf(rec), openActions: open, unreadable: false };
  } catch {
    return { summaryLine: null, canonical: 'none', openActions: 0, unreadable: true };
  }
}
