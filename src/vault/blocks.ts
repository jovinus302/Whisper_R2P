/**
 * Managed blocks (`<!-- r2p:begin NAME --> ... <!-- r2p:end NAME -->`), payload escaping, marker JSON,
 * callout quoting and entry codec. Everything outside blocks is copied by slicing, never re-rendered.
 */
import { NoteParseError } from './model';

export const BLOCK = {
  canonical: 'canonical',
  analyses: 'analyses',
  history: 'history',
  state: 'state',
  stateHistory: 'state-history',
  decisions: 'decisions',
  actions: 'actions',
  meetings: 'meetings',
  index: 'index',
} as const;
export type BlockName = (typeof BLOCK)[keyof typeof BLOCK];

export interface BlockSpan {
  name: string;
  contentStart: number;
  contentEnd: number;
  content: string;
}

export type MissingBlockPlacement =
  | { kind: 'append'; heading: string | null }
  | { kind: 'before-heading'; heading: string; ownHeading: string | null }
  | { kind: 'after-title' }
  | { kind: 'error' };

export const BEGIN_RE = /^<!-- r2p:begin ([a-z][a-z0-9-]*) -->$/;
export const END_RE = /^<!-- r2p:end ([a-z][a-z0-9-]*) -->$/;
export const META_RE = /^<!-- r2p:meta (\{.*\}) -->$/;
export const ENTRY_BEGIN_RE = /^<!-- r2p:entry (\{.*\}) -->$/;
export const ENTRY_END_RE = /^<!-- r2p:entry-end ([A-Za-z0-9-]+) -->$/;

export function beginMarker(name: string): string {
  return `<!-- r2p:begin ${name} -->`;
}

export function endMarker(name: string): string {
  return `<!-- r2p:end ${name} -->`;
}

export function renderBlock(name: string, content: string): string {
  return `${beginMarker(name)}\n${content === '' ? '' : content + '\n'}${endMarker(name)}`;
}

interface LineInfo {
  /** offset of first char */
  start: number;
  /** offset just after the last char before the line terminator */
  end: number;
  /** offset of the next line's first char */
  next: number;
  /** text without terminator and without one trailing \r */
  text: string;
}

function scanLines(text: string): LineInfo[] {
  const out: LineInfo[] = [];
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl < 0 ? text.length : nl;
    const next = nl < 0 ? text.length : nl + 1;
    let end = lineEnd;
    if (end > pos && text[end - 1] === '\r') end -= 1;
    out.push({ start: pos, end, next, text: text.slice(pos, end) });
    pos = next;
  }
  return out;
}

export function findBlocks(text: string, path = '(text)'): BlockSpan[] {
  const spans: BlockSpan[] = [];
  const seen = new Set<string>();
  let open: { name: string; contentStart: number } | null = null;
  for (const ln of scanLines(text)) {
    const b = BEGIN_RE.exec(ln.text);
    if (b) {
      if (open) throw new NoteParseError(path, `block "${open.name}" is not terminated before "${b[1]}"`);
      if (seen.has(b[1])) throw new NoteParseError(path, `duplicate block "${b[1]}"`);
      seen.add(b[1]);
      open = { name: b[1], contentStart: ln.next };
      continue;
    }
    const e = END_RE.exec(ln.text);
    if (e) {
      if (!open) throw new NoteParseError(path, `end marker "${e[1]}" without begin`);
      if (open.name !== e[1]) throw new NoteParseError(path, `end marker "${e[1]}" does not match open block "${open.name}"`);
      const contentStart = open.contentStart;
      const contentEnd = ln.start;
      let content = text.slice(contentStart, contentEnd);
      if (content.endsWith('\r\n')) content = content.slice(0, -2);
      else if (content.endsWith('\n')) content = content.slice(0, -1);
      spans.push({ name: open.name, contentStart, contentEnd, content });
      open = null;
    }
  }
  if (open) throw new NoteParseError(path, `block "${open.name}" has no end marker`);
  return spans;
}

export function findBlock(text: string, name: string, path?: string): BlockSpan | null {
  return findBlocks(text, path).find((b) => b.name === name) ?? null;
}

function ensureBlankLineEnd(text: string): string {
  if (text === '') return text;
  let t = text;
  if (!t.endsWith('\n')) t += '\n';
  if (!t.endsWith('\n\n')) t += '\n';
  return t;
}

function appendBlock(text: string, name: string, content: string, heading: string | null): string {
  return (
    ensureBlankLineEnd(text) + (heading ? `## ${heading}\n\n` : '') + renderBlock(name, content) + '\n'
  );
}

function headingRe(heading: string): RegExp {
  return new RegExp(`^## ${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*$`);
}

export function replaceBlock(
  text: string,
  name: string,
  content: string,
  placement: MissingBlockPlacement,
  path?: string,
): string {
  const existing = findBlock(text, name, path);
  const inner = content === '' ? '' : content + '\n';
  if (existing) return text.slice(0, existing.contentStart) + inner + text.slice(existing.contentEnd);

  switch (placement.kind) {
    case 'error':
      throw new NoteParseError(path ?? '(text)', `missing block "${name}"`);
    case 'append':
      return appendBlock(text, name, content, placement.heading);
    case 'before-heading': {
      const re = headingRe(placement.heading);
      const target = scanLines(text).find((l) => re.test(l.text));
      if (!target) return appendBlock(text, name, content, placement.ownHeading);
      const insert = (placement.ownHeading ? `## ${placement.ownHeading}\n\n` : '') + renderBlock(name, content) + '\n\n';
      return text.slice(0, target.start) + insert + text.slice(target.start);
    }
    case 'after-title': {
      const lines = scanLines(text);
      const fmEnd = frontmatterEnd(lines);
      const title = lines.find((l) => l.start >= fmEnd && /^# /.test(l.text));
      if (title) {
        const head = text.slice(0, title.next);
        const sep = head.endsWith('\n') ? '' : '\n';
        const rest = text.slice(title.next);
        return `${head}${sep}\n${renderBlock(name, content)}\n${rest === '' || rest.startsWith('\n') ? '' : '\n'}${rest}`;
      }
      const head = text.slice(0, fmEnd);
      const rest = text.slice(fmEnd);
      return `${head}${renderBlock(name, content)}\n${rest === '' || rest.startsWith('\n') ? '' : '\n'}${rest}`;
    }
  }
}

/** Offset just after the closing '---' line of a frontmatter block, or 0 if none. */
function frontmatterEnd(lines: LineInfo[]): number {
  if (lines.length < 2 || lines[0].text !== '---') return 0;
  for (let i = 1; i < lines.length; i++) if (lines[i].text === '---') return lines[i].next;
  return 0;
}

// ---------------------------------------------------------------- payload escaping

/** Insert ONE extra backslash between 'r2p' and the backslashes/colon in `<!--\s*r2p\\*:`. */
export function escapePayload(text: string): string {
  return text.replace(/<!--(\s*)r2p(\\*):/g, '<!--$1r2p\\$2:');
}

export function unescapePayload(text: string): string {
  return text.replace(/<!--(\s*)r2p\\(\\*):/g, '<!--$1r2p$2:');
}

export function encodeMarkerJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

export function decodeMarkerJson(json: string): unknown {
  return JSON.parse(json);
}

export function metaLine(value: unknown): string {
  return `<!-- r2p:meta ${encodeMarkerJson(value)} -->`;
}

export function parseMetaLine(line: string): unknown | null {
  const m = META_RE.exec(line.replace(/\r$/, ''));
  if (!m) return null;
  try {
    return decodeMarkerJson(m[1]);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- callout quoting

export function quoteLines(text: string): string {
  return text
    .split('\n')
    .map((l) => (l === '' ? '>' : `> ${l}`))
    .join('\n');
}

export function unquoteLines(text: string): string {
  return text
    .split('\n')
    .map((l) => {
      if (l === '>') return '';
      if (l.startsWith('> ')) return l.slice(2);
      if (l.startsWith('>')) return l.slice(1);
      return l;
    })
    .join('\n');
}

// ---------------------------------------------------------------- entries

export interface EntryMeta {
  id: string;
  [k: string]: unknown;
}

export interface ParsedEntry {
  meta: EntryMeta;
  body: string;
  raw: string;
}

export function renderEntry(meta: EntryMeta, calloutHeader: string, preamble: string[], body: string): string {
  const lines: string[] = [`<!-- r2p:entry ${encodeMarkerJson(meta)} -->`, calloutHeader];
  for (const p of preamble) lines.push(quoteLines(p));
  if (body !== '') {
    if (preamble.length > 0) lines.push('>');
    lines.push(quoteLines(escapePayload(body)));
  }
  lines.push(`<!-- r2p:entry-end ${meta.id} -->`);
  return lines.join('\n');
}

export interface ParsedEntries {
  entries: ParsedEntry[];
  /** Non-entry, non-blank lines outside entries. */
  stray: string[];
  /** Raw text of entries that could not be parsed (bad JSON, missing end marker). */
  broken: string[];
}

export function parseEntries(blockContent: string, preambleCount: number): ParsedEntries {
  const lines = scanLines(blockContent);
  const entries: ParsedEntry[] = [];
  const stray: string[] = [];
  const broken: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const ln = lines[i];
    const b = ENTRY_BEGIN_RE.exec(ln.text);
    if (!b) {
      if (ln.text.trim() !== '') stray.push(ln.text);
      i++;
      continue;
    }
    let meta: EntryMeta | null = null;
    try {
      const v = decodeMarkerJson(b[1]) as unknown;
      if (v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string') meta = v as EntryMeta;
    } catch {
      meta = null;
    }
    // find the matching end marker
    let endIdx = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (ENTRY_BEGIN_RE.test(lines[j].text)) break;
      const e = ENTRY_END_RE.exec(lines[j].text);
      if (e && (meta === null || e[1] === meta.id)) {
        endIdx = j;
        break;
      }
    }
    if (endIdx < 0) {
      broken.push(ln.text);
      i++;
      continue;
    }
    const raw = blockContent.slice(ln.start, lines[endIdx].end);
    if (meta === null) {
      broken.push(raw);
      i = endIdx + 1;
      continue;
    }
    let from = i + 2 + preambleCount; // begin, header, preamble
    if (preambleCount > 0 && from < endIdx && lines[from].text === '>') from += 1;
    const bodyLines = from < endIdx ? lines.slice(from, endIdx).map((l) => l.text) : [];
    entries.push({ meta, body: unescapePayload(unquoteLines(bodyLines.join('\n'))), raw });
    i = endIdx + 1;
  }
  return { entries, stray, broken };
}

/** Splice a new entry at the end of existing block content. */
export function appendEntryText(existing: string, entry: string): string {
  return existing === '' ? entry : `${existing}\n\n${entry}`;
}

/** Splice a new entry at the start of existing block content. */
export function prependEntryText(existing: string, entry: string): string {
  return existing === '' ? entry : `${entry}\n\n${existing}`;
}
