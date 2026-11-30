/**
 * Hand-rolled YAML subset used for frontmatter. Only what this plugin emits (plus common user edits)
 * is parsed; everything else is preserved byte-for-byte by patchFrontmatter and never re-emitted.
 */
export type YamlValue = string | number | boolean | null | string[];

export interface ParsedFrontmatter {
  present: boolean;
  data: Record<string, YamlValue>;
  /** Keys whose value is outside the subset (nested maps etc.); never re-emitted by us. */
  unsupported: string[];
  /** Text after the closing '---' line. */
  body: string;
  /** Char offset of body in the original text. */
  bodyStart: number;
}

const PLAIN_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.\-]*$/u;
const RESERVED = new Set(['true', 'false', 'yes', 'no', 'on', 'off', 'null', '~']);
const ISO_DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function formatScalar(s: string): string {
  const plain =
    PLAIN_RE.test(s) &&
    !s.endsWith(' ') &&
    !RESERVED.has(s.toLowerCase()) &&
    (!/^[0-9+\-]/.test(s) || ISO_DATE_SHAPE.test(s));
  return plain ? s : JSON.stringify(s);
}

export function formatYamlValue(v: YamlValue): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
  if (typeof v === 'string') return formatScalar(v);
  if (v.length === 0) return '[]';
  return `[${v.map(formatScalar).join(', ')}]`;
}

function formatLine(key: string, value: YamlValue): string {
  if (!KEY_RE.test(key)) throw new Error(`invalid frontmatter key: ${key}`);
  return `${key}: ${formatYamlValue(value)}`;
}

export function renderFrontmatter(entries: Array<[string, YamlValue | undefined]>): string {
  const lines: string[] = ['---'];
  for (const [k, v] of entries) {
    if (v === undefined) continue;
    lines.push(formatLine(k, v));
  }
  lines.push('---');
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------- reading

/** Split into lines, each keeping its terminator. */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function stripEol(line: string): string {
  return line.replace(/\r?\n$/, '');
}

interface FmRegion {
  lines: string[];
  /** index of closing '---' line in lines */
  closeIdx: number;
}

function findRegion(text: string): FmRegion | null {
  const lines = splitLines(text);
  if (lines.length < 2 || stripEol(lines[0]) !== '---') return null;
  for (let i = 1; i < lines.length; i++) {
    if (stripEol(lines[i]) === '---') return { lines, closeIdx: i };
  }
  return null;
}

/** Index just after the closing quote of a quoted scalar starting at s[0], or -1. */
function quotedEnd(s: string): number {
  const q = s[0];
  for (let i = 1; i < s.length; i++) {
    if (q === '"' && s[i] === '\\') {
      i++;
      continue;
    }
    if (s[i] === q) {
      if (q === "'" && s[i + 1] === "'") {
        i++;
        continue;
      }
      return i + 1;
    }
  }
  return -1;
}

function parseQuoted(s: string): string {
  if (s[0] === '"') {
    try {
      const v: unknown = JSON.parse(s);
      if (typeof v === 'string') return v;
    } catch {
      /* fall through: keep inner text raw */
    }
    return s.slice(1, s.length - 1);
  }
  return s.slice(1, s.length - 1).split("''").join("'");
}

/** Parse one scalar token (already trimmed). */
function parseScalar(raw: string): string | number | boolean | null {
  const s = raw.trim();
  if (s === '') return null;
  if (s[0] === '"' || s[0] === "'") {
    const end = quotedEnd(s);
    if (end > 0) {
      const rest = s.slice(end).trim();
      if (rest === '' || rest.startsWith('#')) return parseQuoted(s.slice(0, end));
    }
    return s;
  }
  const plain = s.replace(/\s+#.*$/, '').trim();
  if (plain === '' || plain === 'null' || plain === '~') return null;
  if (plain === 'true') return true;
  if (plain === 'false') return false;
  if (ISO_DATE_SHAPE.test(plain)) return plain;
  if (/^-?\d+(\.\d+)?$/.test(plain)) return Number(plain);
  return plain;
}

function parseFlowSequence(s: string): string[] | null {
  const t = s.trim();
  if (!t.startsWith('[')) return null;
  const closeAt = t.lastIndexOf(']');
  if (closeAt < 0) return null;
  const inner = t.slice(1, closeAt);
  const items: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (quote) {
      cur += c;
      if (quote === '"' && c === '\\' && i + 1 < inner.length) {
        cur += inner[++i];
      } else if (c === quote) {
        if (quote === "'" && inner[i + 1] === "'") cur += inner[++i];
        else quote = null;
      }
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === ',') {
      items.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  if (quote) return null;
  if (cur.trim() !== '' || items.length > 0) items.push(cur);
  const out: string[] = [];
  for (const it of items) {
    if (it.trim() === '') continue;
    const v = parseScalar(it);
    out.push(v === null ? '' : String(v));
  }
  return out;
}

export function parseFrontmatter(text: string): ParsedFrontmatter {
  const region = findRegion(text);
  if (!region) return { present: false, data: {}, unsupported: [], body: text, bodyStart: 0 };
  const { lines, closeIdx } = region;
  const data: Record<string, YamlValue> = {};
  const unsupported: string[] = [];
  let i = 1;
  while (i < closeIdx) {
    const line = stripEol(lines[i]);
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/.exec(line);
    if (!m) {
      i++;
      continue;
    }
    const key = m[1];
    const rawValue = (m[2] ?? '').trim();
    // gather continuation lines (indented, or '- ' list items at column 0)
    let j = i + 1;
    const cont: string[] = [];
    while (j < closeIdx) {
      const l = stripEol(lines[j]);
      if (/^[ \t]/.test(l) || /^-(?:\s|$)/.test(l)) {
        cont.push(l);
        j++;
      } else if (l.trim() === '' && j + 1 < closeIdx && /^[ \t]/.test(stripEol(lines[j + 1]))) {
        cont.push(l);
        j++;
      } else break;
    }
    i = j;
    if (rawValue === '' || rawValue.startsWith('#')) {
      const nonEmpty = cont.filter((c) => c.trim() !== '');
      if (nonEmpty.length === 0) {
        data[key] = null;
      } else if (nonEmpty.every((c) => /^\s*-(?:\s|$)/.test(c))) {
        const items: string[] = [];
        for (const c of nonEmpty) {
          const v = parseScalar(c.replace(/^\s*-\s*/, ''));
          items.push(v === null ? '' : String(v));
        }
        data[key] = items;
      } else {
        unsupported.push(key);
      }
      continue;
    }
    if (cont.length > 0 || /^[|>][+-]?\d*$/.test(rawValue) || rawValue.startsWith('{') || rawValue.startsWith('&') || rawValue.startsWith('*') || rawValue.startsWith('!')) {
      unsupported.push(key);
      continue;
    }
    if (rawValue.startsWith('[')) {
      const seq = parseFlowSequence(rawValue);
      if (seq) data[key] = seq;
      else unsupported.push(key);
      continue;
    }
    data[key] = parseScalar(rawValue);
  }
  let bodyStart = 0;
  for (let k = 0; k <= closeIdx; k++) bodyStart += lines[k].length;
  return { present: true, data, unsupported, body: text.slice(bodyStart), bodyStart };
}

// ---------------------------------------------------------------- patching

export function patchFrontmatter(
  text: string,
  updates: Array<[string, YamlValue | undefined]>,
  /** Keys to delete (with their continuation lines) if present. */
  removeKeys: string[] = [],
): string {
  const effective = updates.filter(([, v]) => v !== undefined) as Array<[string, YamlValue]>;
  const region = findRegion(text);
  if (!region) {
    if (effective.length === 0) return text;
    return renderFrontmatter(effective) + text;
  }
  const lines = [...region.lines];
  let closeIdx = region.closeIdx;
  const eolOf = (l: string): string => (l.endsWith('\r\n') ? '\r\n' : l.endsWith('\n') ? '\n' : '');
  const fileEol = eolOf(lines[0]) || '\n';

  for (const key of removeKeys) {
    const keyRe = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(?:[ \\t]|$)`);
    for (let i = 1; i < closeIdx; i++) {
      if (!keyRe.test(stripEol(lines[i]))) continue;
      let end = i + 1;
      while (end < closeIdx && /^(?:[ \t]|-(?:\s|$))/.test(stripEol(lines[end]))) end++;
      lines.splice(i, end - i);
      closeIdx -= end - i;
      break;
    }
  }

  for (const [key, value] of effective) {
    const newLine = formatLine(key, value);
    const keyRe = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(?:[ \\t]|$)`);
    let at = -1;
    for (let i = 1; i < closeIdx; i++) {
      if (keyRe.test(stripEol(lines[i]))) {
        at = i;
        break;
      }
    }
    if (at >= 0) {
      let end = at + 1;
      while (end < closeIdx && /^(?:[ \t]|-(?:\s|$))/.test(stripEol(lines[end]))) end++;
      const eol = eolOf(lines[at]) || fileEol;
      lines.splice(at, end - at, newLine + eol);
      closeIdx -= end - at - 1;
    } else {
      // make sure the line before the closing '---' is terminated
      const prev = lines[closeIdx - 1];
      if (closeIdx - 1 >= 0 && eolOf(prev) === '') lines[closeIdx - 1] = prev + fileEol;
      lines.splice(closeIdx, 0, newLine + fileEol);
      closeIdx += 1;
    }
  }
  return lines.join('');
}
