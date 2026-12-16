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

export const MINUTES_MODEL = 'minutes';

export function isMinutesTranscript(t: Transcript | null): boolean {
  return !!t && t.model === MINUTES_MODEL;
}

/** BOM and CRLF removed, trailing spaces/tabs of each line and leading/trailing blank lines trimmed. */
export function normalizeMinutesText(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '');
}

/** Minutes -> transcript: ONE speaker-less utterance at 0 s holding the whole text verbatim. */
export function minutesTranscript(text: string): Transcript {
  const t = normalizeMinutesText(text);
  return {
    utterances: t === '' ? [] : [{ startSec: 0, speaker: null, text: t }],
    durationSec: 0,
    model: MINUTES_MODEL,
    source: 'import',
    gaps: [],
  };
}

export function minutesText(t: Transcript): string {
  return normalizeMinutesText(t.utterances.map((u) => u.text).join('\n'));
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

  if (isMinutesTranscript(t)) {
    const body = minutesText(t);
    const lines = body === '' ? [] : body.split('\n').map(escapeTextLine);
    const title = oneLine(input.title) || input.meetingName;
    return `${fm}# ${title} (회의록 원문)\n\n${lines.length > 0 ? `**[00:00:00]**\n${lines.join('\n')}\n` : ''}`;
  }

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
  const minutes = d.model === MINUTES_MODEL;
  let cur: { startSec: number; speaker: string | null; lines: string[] } | null = null;
  const close = (): void => {
    if (cur) {
      if (minutes) while (cur.lines.length > 0 && cur.lines[cur.lines.length - 1].trim() === '') cur.lines.pop();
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
    if (line.trim() === '') {
      if (minutes && cur) (cur as { lines: string[] }).lines.push('');
      continue;
    }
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

interface BlockLocator {
  head: string;
  lines: string[];
  /** Line index of header k and of the last non-blank text line of block k (== header index when there is none). */
  headers: number[];
  lastText: (k: number) => number;
  cr: (i: number) => string;
}

/** Locates the header lines of a note body against `from` (null when the note does not match it). */
function locateBlocks(text: string, from: (string | null)[]): BlockLocator | null {
  const { bodyStart } = parseFrontmatter(text);
  const head = text.slice(0, bodyStart);
  const lines = text.slice(bodyStart).split('\n');
  const headers: number[] = [];
  const stop: boolean[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    const h = HEADER_RE.exec(line);
    stop.push(h !== null || GAP_RE.test(line));
    if (!h) continue;
    if (headers.length >= from.length || (h[2] ?? null) !== from[headers.length]) return null;
    headers.push(i);
  }
  if (headers.length !== from.length) return null;
  return {
    head,
    lines,
    headers,
    cr: (i) => (lines[i].endsWith('\r') ? '\r' : ''),
    lastText: (k) => {
      let last = headers[k];
      for (let i = headers[k] + 1; i < lines.length && !stop[i]; i++) if (lines[i].trim() !== '') last = i;
      return last;
    },
  };
}

export interface BlockEdit {
  /** The whole note after the edit. */
  text: string;
  /** Exact bytes that were replaced, and the bytes that replaced them (for an undo by plain replacement). */
  before: string;
  after: string;
}

export interface SplitPartInput {
  speaker: string | null;
  /** Header time in seconds; null keeps the block's own header line (only for the first part). */
  startSec: number | null;
  /** Text lines of the part (unescaped; escaped here). */
  lines: string[];
}

/**
 * Replaces block k (header + text lines) by one block per part, in place: only that block's lines change, the
 * frontmatter, preamble, other blocks, gap lines and blank lines stay byte-identical. New blocks are separated by one
 * blank line, headers use the note's header format. Returns null when the note does not match `from`, when block k
 * has no text, or when a later part has no start time.
 */
export function splitTranscriptBlock(text: string, from: (string | null)[], k: number, parts: SplitPartInput[]): BlockEdit | null {
  const loc = locateBlocks(text, from);
  if (!loc || k < 0 || k >= from.length || parts.length < 2) return null;
  const first = loc.headers[k];
  const last = loc.lastText(k);
  if (last === first) return null;
  const cr = loc.cr(first);
  const out: string[] = [];
  for (let j = 0; j < parts.length; j++) {
    const p = parts[j];
    if (p.lines.length === 0) return null;
    if (j > 0) out.push(cr);
    if (j === 0 && p.startSec === null) {
      const h = HEADER_RE.exec(loc.lines[first].replace(/\r$/, ''));
      out.push(`**[${h?.[1]}]${p.speaker ? ` ${p.speaker}` : ''}**${cr}`);
    } else {
      if (p.startSec === null) return null;
      out.push(`**[${formatHms(p.startSec)}]${p.speaker ? ` ${p.speaker}` : ''}**${cr}`);
    }
    for (const l of p.lines) out.push(`${escapeTextLine(l)}${cr}`);
  }
  const before = loc.lines.slice(first, last + 1).join('\n');
  const after = out.join('\n');
  const lines = [...loc.lines.slice(0, first), after, ...loc.lines.slice(last + 1)];
  return { text: loc.head + lines.join('\n'), before, after };
}

/**
 * Merges block k into block k-1 (same speaker, nothing but blank lines between them): the header of block k and the
 * blank lines before it go away, its text lines follow the previous block's. Everything else stays byte-identical.
 * Returns null on a mismatch with `from`, differing speakers, or a gap line between the blocks.
 */
export function mergeTranscriptBlocks(text: string, from: (string | null)[], k: number): BlockEdit | null {
  const loc = locateBlocks(text, from);
  if (!loc || k < 1 || k >= from.length || from[k] !== from[k - 1]) return null;
  const prevLast = loc.lastText(k - 1);
  const hdr = loc.headers[k];
  for (let i = prevLast + 1; i < hdr; i++) if (loc.lines[i].trim() !== '') return null;
  const last = loc.lastText(k);
  const before = loc.lines.slice(loc.headers[k - 1], last + 1).join('\n');
  const kept = [...loc.lines.slice(loc.headers[k - 1], prevLast + 1), ...loc.lines.slice(hdr + 1, last + 1)];
  const after = kept.join('\n');
  const lines = [...loc.lines.slice(0, loc.headers[k - 1]), after, ...loc.lines.slice(last + 1)];
  return { text: loc.head + lines.join('\n'), before, after };
}

/** Undo of a `BlockEdit`: puts `before` back where `after` is. Null unless `after` occurs exactly once in the note. */
export function revertBlockEdit(text: string, edit: { before: string; after: string }): string | null {
  const i = text.indexOf(edit.after);
  if (i < 0 || text.indexOf(edit.after, i + 1) >= 0) return null;
  return text.slice(0, i) + edit.before + text.slice(i + edit.after.length);
}

export interface TranscriptLineOptions {
  fromSec?: number;
  toSec?: number;
  speakers?: string[];
  includeGaps?: boolean;
}

export function renderTranscriptLines(t: Transcript, opts: TranscriptLineOptions = {}): string {
  if (isMinutesTranscript(t) && !(opts.speakers && opts.speakers.length > 0)) return minutesText(t);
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
