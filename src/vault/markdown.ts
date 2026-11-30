/** Pure markdown utilities shared by context building and clipboard text. */
import { BEGIN_RE, END_RE, ENTRY_BEGIN_RE, ENTRY_END_RE, META_RE, unescapePayload } from './blocks';

/** CRLF/CR to LF, then strip trailing whitespace at the end of the text. */
export function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
}

/** NFC, lowercase, remove whitespace and punctuation/symbols. */
export function normalizeForCompare(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[\p{P}\p{S}]/gu, '');
}

/** Dice coefficient over character bigrams of the normalised texts: 1 = same, 0 = nothing in common (or empty). */
export function textSimilarity(a: string, b: string): number {
  const x = normalizeForCompare(a);
  const y = normalizeForCompare(b);
  if (x === '' || y === '') return 0;
  if (x === y) return 1;
  const grams = (t: string): Map<string, number> => {
    const m = new Map<string, number>();
    const cps = Array.from(t);
    for (let i = 0; i + 1 < cps.length; i++) {
      const g = cps[i] + cps[i + 1];
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const gx = grams(x);
  const gy = grams(y);
  let nx = 0;
  let ny = 0;
  let common = 0;
  for (const v of gx.values()) nx += v;
  for (const v of gy.values()) ny += v;
  if (nx === 0 || ny === 0) return 0;
  for (const [g, c] of gx) common += Math.min(c, gy.get(g) ?? 0);
  return (2 * common) / (nx + ny);
}

/** At most one blank line in a row (whitespace-only lines count as blank and become empty). */
export function collapseBlankLines(text: string): string {
  const out: string[] = [];
  let prevBlank = false;
  for (const line of text.split('\n')) {
    const blank = line.trim() === '';
    if (blank && prevBlank) continue;
    out.push(blank ? '' : line);
    prevBlank = blank;
  }
  return out.join('\n');
}

export function truncateChars(text: string, max: number, marker = '\n…(이하 생략)'): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max);
  if (end > 0) {
    const c = text.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  }
  return text.slice(0, end) + marker;
}

// ---------------------------------------------------------------- fences

interface FenceState {
  char: string;
  len: number;
}

/** Returns the new fence state after seeing `line` (null = outside). */
function fenceStep(line: string, fence: FenceState | null): FenceState | null {
  const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!m) return fence;
  const ch = m[1][0];
  const len = m[1].length;
  if (!fence) return { char: ch, len };
  if (ch === fence.char && len >= fence.len && line.trim() === m[1].trim()) return null;
  return fence;
}

/** Sections whose `## ` heading text is in `headings`, with their heading lines, joined by one blank line. */
export function extractSections(markdown: string, headings: string[]): string {
  const wanted = new Set(headings.map((h) => h.trim()));
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const sections: string[] = [];
  let cur: string[] | null = null;
  let fence: FenceState | null = null;
  for (const line of lines) {
    const wasInFence = fence !== null;
    fence = fenceStep(line, fence);
    const inFenceNow = wasInFence || fence !== null;
    if (!inFenceNow) {
      const h2 = /^## (.*?)\s*$/.exec(line);
      if (h2 || /^# /.test(line)) {
        if (cur) sections.push(cur.join('\n').replace(/\s+$/, ''));
        cur = h2 && wanted.has(h2[1].trim()) ? [line] : null;
        continue;
      }
    }
    if (cur) cur.push(line);
  }
  if (cur) sections.push(cur.join('\n').replace(/\s+$/, ''));
  return sections.join('\n\n');
}

// ---------------------------------------------------------------- stripObsidian

const EMOJI_FIELDS: Array<[string, string]> = [
  ['📅', '기한'],
  ['✅', '완료'],
  ['⏳', '예정'],
  ['🛫', '시작'],
  ['➕', '생성'],
];

function isMarkerLine(line: string): boolean {
  return (
    BEGIN_RE.test(line) || END_RE.test(line) || META_RE.test(line) || ENTRY_BEGIN_RE.test(line) || ENTRY_END_RE.test(line)
  );
}

function basenameOf(target: string): string {
  const t = target.split('#')[0].trim();
  return t.slice(t.lastIndexOf('/') + 1);
}

function stripLine(input: string): string {
  let line = input;
  // embeds
  line = line.replace(/!\[\[([^\]]*)\]\]/g, (_m, inner: string) => {
    const pipe = inner.indexOf('|');
    const alias = pipe >= 0 ? inner.slice(pipe + 1).trim() : '';
    return `(첨부: ${alias !== '' ? alias : basenameOf(pipe >= 0 ? inner.slice(0, pipe) : inner)})`;
  });
  // wikilinks
  line = line.replace(/\[\[([^\]]*)\]\]/g, (_m, inner: string) => {
    const pipe = inner.indexOf('|');
    if (pipe >= 0) return inner.slice(pipe + 1).trim();
    return basenameOf(inner).replace(/\.md$/, '');
  });
  // block ids
  line = line.replace(/ \^[A-Za-z0-9-]+$/, '');
  // tasks emoji (recurrence first: its text ends at the next emoji field)
  line = line.replace(/ 🔁 (.+?)(?= [📅✅⏳🛫➕🔺⏫🔼🔽⏬]|$)/gu, ' (반복: $1)');
  for (const [emoji, label] of EMOJI_FIELDS) {
    line = line.replace(new RegExp(` ${emoji} ?(\\d{4}-\\d{2}-\\d{2})`, 'gu'), ` (${label} $1)`);
  }
  line = line.replace(/ ?[🔺⏫🔼🔽⏬]/gu, '');
  // callout header
  line = line.replace(/^(\s*)> \[!([^\]]+)\][+-]?(?: (.*))?$/, (_m, ind: string, type: string, title?: string) => {
    const t = (title ?? '').trim();
    return `${ind}> **${t !== '' ? t : type}**`;
  });
  return line;
}

/** Remove `%%...%%` comments (inline and multi-line) from one line, tracking multi-line state. */
function stripComments(line: string, state: { open: boolean }): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (state.open) {
      const end = line.indexOf('%%', i);
      if (end < 0) return out;
      state.open = false;
      i = end + 2;
    } else {
      const start = line.indexOf('%%', i);
      if (start < 0) {
        out += line.slice(i);
        break;
      }
      out += line.slice(i, start);
      state.open = true;
      i = start + 2;
    }
  }
  return out;
}

export function stripObsidian(markdown: string): string {
  let text = markdown.replace(/\r\n?/g, '\n');
  // 1. frontmatter
  if (text.startsWith('---\n')) {
    const lines = text.split('\n');
    for (let i = 1; i < lines.length; i++) {
      if (lines[i] === '---') {
        text = lines.slice(i + 1).join('\n');
        break;
      }
    }
  }
  const out: string[] = [];
  let fence: FenceState | null = null;
  const comment = { open: false };
  for (const raw of text.split('\n')) {
    const wasInFence = fence !== null;
    fence = fenceStep(raw, fence);
    if (wasInFence || fence !== null) {
      out.push(raw);
      continue;
    }
    if (isMarkerLine(raw)) continue;
    let line = unescapePayload(raw);
    const hadComment = comment.open || line.includes('%%');
    line = stripComments(line, comment);
    if (hadComment && line.trim() === '' && raw.trim() !== '') continue;
    out.push(stripLine(line));
  }
  return collapseBlankLines(out.join('\n')).trim();
}

/** Removes leading markdown block markers (list bullets, numbering, checkboxes, quotes, headings) from one line. */
export function stripLineMarkers(line: string): string {
  let t = line.replace(/[​﻿]/g, '').trim();
  for (let i = 0; i < 6; i++) {
    const next = t
      .replace(/^>\s*/, '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^(?:[-*+•‣◦▪∙·–—]|\d{1,3}[.)])(?:\s+|$)/u, '')
      .replace(/^\[[ xX]\]\s*/, '')
      .trim();
    if (next === t) break;
    t = next;
  }
  return t;
}

/** First line that still has text after its markers are stripped ('' if none). */
export function firstTextLine(text: string): string {
  for (const l of text.split(/\r?\n/)) {
    const t = stripLineMarkers(l);
    if (t !== '') return t;
  }
  return '';
}
