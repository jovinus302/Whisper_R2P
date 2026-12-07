/** Transcript note: pure render/parse (turn granularity) and plain transcript lines for prompts/clipboard. */
import type { Transcript, TranscriptGap, Utterance } from '../types';
import type { IsoDate } from './model';
import { parseFrontmatter, renderFrontmatter } from './yaml';
import { formatHms, parseHms } from './time';

export interface TranscriptNoteInput {
  name: string;
  meetingName: string;
  title: string;
  date: IsoDate;
  transcript: Transcript;
  fingerprint: string | null;
  /**
   * Re-render of a parsed note: one block per utterance, inner line breaks kept, empty utterances kept,
   * so parse(render(t)) has the same utterance count/order as t.
   */
  keepTurns?: boolean;
}

export const HEADER_RE = /^\*\*\[(\d{2,3}:\d{2}:\d{2})\](?: (.+?))?\*\*$/;
export const GAP_RE = /^> \[!warning\] (\d{2,3}:\d{2}:\d{2})–(\d{2,3}:\d{2}:\d{2}) 전사 실패(?: \((.*)\))?$/;
const UNKNOWN_SPEAKER = '(화자 미상)';
/** A same-speaker run is split into a new block (header repeated) once an utterance starts this far after the block's header time. */
export const BLOCK_SPLIT_SEC = 30;

function oneLine(s: string): string {
  return s.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

/** True if the line, ignoring leading backslashes, looks like a header or a warning callout. */
function looksStructural(line: string): boolean {
  const bare = line.replace(/^\\+/, '');
  return HEADER_RE.test(bare) || bare.startsWith('> [!warning]');
}

export function escapeTextLine(line: string): string {
  return looksStructural(line) ? `\\${line}` : line;
}

export function unescapeTextLine(line: string): string {
  return line.startsWith('\\') && looksStructural(line) ? line.slice(1) : line;
}

function gapLine(g: TranscriptGap): string {
  const reason = oneLine(g.reason);
  return `> [!warning] ${formatHms(g.startSec)}–${formatHms(g.endSec)} 전사 실패${reason !== '' ? ` (${reason})` : ''}`;
}

export function renderTranscriptNote(input: TranscriptNoteInput): string {
  const t = input.transcript;
  const fm = renderFrontmatter([
    ['type', 'transcript'],
    ['meeting', `[[${input.meetingName}]]`],
    ['date', input.date],
    ['source', t.source],
    ['model', t.model],
    ['duration_sec', Math.round(t.durationSec)],
    ['duration_min', Math.round(t.durationSec / 60)],
    ['fingerprint', input.fingerprint === null ? undefined : input.fingerprint],
  ]);

  const gaps = [...t.gaps].sort((a, b) => a.startSec - b.startSec);
  let gi = 0;
  const parts: string[] = [];
  const flushGaps = (before: number): void => {
    while (gi < gaps.length && gaps[gi].startSec <= before) parts.push(gapLine(gaps[gi++]));
  };

  const headerOf = (u: Utterance): string =>
    `**[${formatHms(u.startSec)}]${u.speaker !== null && u.speaker !== '' ? ` ${u.speaker}` : ''}**`;
  const utts = input.keepTurns ? [] : t.utterances.filter((u) => oneLine(u.text) !== '');
  if (input.keepTurns) {
    for (const u of t.utterances) {
      const lines = u.text
        .split(/\r?\n/)
        .map(oneLine)
        .filter((l) => l !== '')
        .map(escapeTextLine);
      flushGaps(u.startSec);
      parts.push(lines.length > 0 ? `${headerOf(u)}\n${lines.join('\n')}` : headerOf(u));
    }
  }
  let i = 0;
  while (i < utts.length) {
    const first = utts[i];
    let j = i;
    const lines: string[] = [];
    while (j < utts.length && utts[j].speaker === first.speaker && (j === i || utts[j].startSec - first.startSec < BLOCK_SPLIT_SEC)) {
      lines.push(escapeTextLine(oneLine(utts[j].text)));
      j++;
    }
    flushGaps(first.startSec);
    parts.push(`${headerOf(first)}\n${lines.join('\n')}`);
    i = j;
  }
  while (gi < gaps.length) parts.push(gapLine(gaps[gi++]));

  const title = oneLine(input.title) || input.meetingName;
  return `${fm}# ${title} (전사)\n\n${parts.length > 0 ? parts.join('\n\n') + '\n' : ''}`;
}

export function parseTranscriptNote(text: string): Transcript {
  const fm = parseFrontmatter(text);
  const d = fm.data;
  const utterances: Utterance[] = [];
  const gaps: TranscriptGap[] = [];
  let cur: { startSec: number; speaker: string | null; lines: string[] } | null = null;
  const close = (): void => {
    if (cur) {
      utterances.push({ startSec: cur.startSec, speaker: cur.speaker, text: cur.lines.join('\n') });
      cur = null;
    }
  };
  for (const raw of fm.body.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const h = HEADER_RE.exec(line);
    if (h) {
      close();
      cur = { startSec: parseHms(h[1]) ?? 0, speaker: h[2] ?? null, lines: [] };
      continue;
    }
    const g = GAP_RE.exec(line);
    if (g) {
      close();
      gaps.push({ startSec: parseHms(g[1]) ?? 0, endSec: parseHms(g[2]) ?? 0, reason: g[3] ?? '' });
      continue;
    }
    if (line.trim() === '') continue;
    if (cur) (cur as { lines: string[] }).lines.push(unescapeTextLine(line));
  }
  close();

  const durSec = typeof d.duration_sec === 'number' ? d.duration_sec : null;
  const durMin = typeof d.duration_min === 'number' ? d.duration_min : null;
  const last = utterances.length > 0 ? utterances[utterances.length - 1].startSec : 0;
  return {
    utterances,
    durationSec: durSec ?? (durMin !== null ? durMin * 60 : last),
    model: typeof d.model === 'string' ? d.model : '',
    source: d.source === 'import' ? 'import' : 'gateway',
    gaps,
  };
}

/**
 * Changes only the speaker of utterance header lines, in place. Header k (same order as parseTranscriptNote:
 * HEADER_RE lines of the body after the frontmatter) gets to[k]. Frontmatter (all keys), text above the first
 * header, text lines, gap lines, blank lines and CRLF stay byte-identical; a header keeps its time text as written.
 * Returns null when the note does not match `from` (header count or a current speaker differs) or lengths differ.
 */
export function rewriteTranscriptSpeakers(text: string, from: (string | null)[], to: (string | null)[]): string | null {
  if (from.length !== to.length) return null;
  const { bodyStart } = parseFrontmatter(text);
  const head = text.slice(0, bodyStart);
  const lines = text.slice(bodyStart).split('\n');
  let k = 0;
  for (let i = 0; i < lines.length; i++) {
    const cr = lines[i].endsWith('\r') ? '\r' : '';
    const line = cr ? lines[i].slice(0, -1) : lines[i];
    const h = HEADER_RE.exec(line);
    if (!h) continue;
    if (k >= from.length) return null;
    if ((h[2] ?? null) !== from[k]) return null;
    if (to[k] !== from[k]) lines[i] = `**[${h[1]}]${to[k] ? ` ${to[k]}` : ''}**${cr}`;
    k++;
  }
  if (k !== from.length) return null;
  return head + lines.join('\n');
}

export interface TranscriptLineOptions {
  fromSec?: number;
  toSec?: number;
  speakers?: string[];
  includeGaps?: boolean;
}

export function renderTranscriptLines(t: Transcript, opts: TranscriptLineOptions = {}): string {
  const from = opts.fromSec ?? -Infinity;
  const to = opts.toSec ?? Infinity;
  const speakers = opts.speakers && opts.speakers.length > 0 ? new Set(opts.speakers) : null;
  const out: string[] = [];
  const gaps = opts.includeGaps && !speakers ? [...t.gaps].sort((a, b) => a.startSec - b.startSec) : [];
  let gi = 0;
  const gapOverlaps = (g: TranscriptGap): boolean => g.endSec > from && g.startSec < to;
  const flushGaps = (before: number): void => {
    while (gi < gaps.length && gaps[gi].startSec <= before) {
      const g = gaps[gi++];
      if (gapOverlaps(g)) out.push(`[${formatHms(g.startSec)}–${formatHms(g.endSec)}] (전사 실패 구간)`);
    }
  };
  for (const u of t.utterances) {
    if (!(u.startSec >= from && u.startSec < to)) continue;
    if (speakers && !speakers.has(u.speaker ?? UNKNOWN_SPEAKER)) continue;
    flushGaps(u.startSec);
    out.push(`[${formatHms(u.startSec)}] ${u.speaker !== null && u.speaker !== '' ? u.speaker : UNKNOWN_SPEAKER}: ${oneLine(u.text)}`);
  }
  flushGaps(Infinity);
  return out.join('\n');
}

/**
 * True when two transcripts say the same thing, compared the way a note stores them: both go through a
 * render -> parse round trip first (turn merging, second rounding), then utterances and gaps are compared.
 */
export function sameTranscript(a: Transcript, b: Transcript): boolean {
  const norm = (t: Transcript): Transcript =>
    parseTranscriptNote(
      renderTranscriptNote({ name: 'x', meetingName: 'x', title: 'x', date: '2000-01-01', transcript: t, fingerprint: null }),
    );
  // Blocks of the same speaker next to each other count as one turn, so a note rendered with an older rule
  // (no 30 s split) still equals the same transcript.
  const merge = (t: Transcript): Utterance[] => {
    const out: Utterance[] = [];
    for (const u of t.utterances) {
      const last = out[out.length - 1];
      if (last && last.speaker === u.speaker) last.text = `${last.text}
${u.text}`;
      else out.push({ ...u });
    }
    return out;
  };
  const nx = norm(a);
  const ny = norm(b);
  const x = { ...nx, utterances: merge(nx) };
  const y = { ...ny, utterances: merge(ny) };
  if (x.utterances.length !== y.utterances.length || x.gaps.length !== y.gaps.length) return false;
  for (let i = 0; i < x.utterances.length; i++) {
    const u = x.utterances[i];
    const v = y.utterances[i];
    if (u.startSec !== v.startSec || u.speaker !== v.speaker || oneLine(u.text) !== oneLine(v.text)) return false;
  }
  for (let i = 0; i < x.gaps.length; i++) {
    const g = x.gaps[i];
    const h = y.gaps[i];
    if (g.startSec !== h.startSec || g.endSec !== h.endSec) return false;
  }
  return true;
}
