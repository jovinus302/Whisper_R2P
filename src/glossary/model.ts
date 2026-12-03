/** Pure model of the vault glossary note (`R2P/00 Context/Glossary.md`): line-oriented, edited by line patches. */
import { SPEAKER_LABEL_RE } from '../vault/model';
import { normalizeForCompare } from '../vault/markdown';
import { unwikilink } from '../vault/paths';

export const GLOSSARY_CATEGORIES = ['과제', '제품', '사람', '약어', '기타'] as const;
export type GlossaryCategory = (typeof GLOSSARY_CATEGORIES)[number];
export const GLOSSARY_SECTION = '용어'; // '## 용어'

export const GLOSSARY_TEMPLATE = `---
type: glossary
---
# 용어집

R2P 플러그인이 전사할 때 힌트로 쓰고, 새 전사에서 틀린 표기를 바른 표기로 자동으로 고치는 데 씁니다.
한 줄에 용어 하나를 \`- 바른 표기 (분류) ← 틀린 표기, 틀린 표기 — 메모\` 형식으로 적습니다. 분류·틀린 표기·메모는 없어도 됩니다.
분류: 과제, 제품, 사람, 약어, 기타. 직접 고쳐도 되고, 형식에 맞지 않는 줄은 그대로 둡니다.

## 용어

`;

export interface GlossaryEntry {
  /** Right form, as written. */
  term: string;
  category: GlossaryCategory | null;
  /** Wrong forms, as written, de-duplicated (termKey). */
  variants: string[];
  note: string | null;
  /** 0-based line numbers of every line that contributed (duplicates included); first = where edits go. */
  lines: number[];
}

export interface ParsedGlossary {
  /** File order of the first line. */
  entries: GlossaryEntry[];
  /** Lines merged into an earlier entry. */
  duplicateLines: number;
  /** `<<<<<<<` / `=======` / `>>>>>>>` seen. */
  conflictMarkers: boolean;
  /** Korean warnings for the screen. */
  warnings: string[];
}

export function termKey(s: string): string {
  return normalizeForCompare(unwikilink(s.replace(/\*\*/g, '')));
}

const LINE_RE = /^\s{0,3}[-*+]\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/;
const CONFLICT_RE = /^(?:<{7}|={7}|>{7})/;

function isCategory(s: string): s is GlossaryCategory {
  return (GLOSSARY_CATEGORIES as readonly string[]).includes(s);
}

function cleanTerm(head: string): string {
  let t = head.replace(/\*\*/g, '').trim();
  t = t.replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, '$1').replace(/\[\[([^\]]*)\]\]/g, '$1');
  return t.trim();
}

export function parseGlossaryLine(line: string): Omit<GlossaryEntry, 'lines'> | null {
  const m = LINE_RE.exec(line.replace(/\r$/, ''));
  if (!m) return null;
  let body = m[1];
  let note: string | null = null;
  const sep = /( — | -- )/.exec(body);
  if (sep) {
    const i = sep.index;
    const n = body.slice(i + sep[1].length).trim();
    note = n === '' ? null : n;
    body = body.slice(0, i);
  }
  let head = body;
  const variants: string[] = [];
  const am = /(←|<-)/.exec(body);
  if (am) {
    head = body.slice(0, am.index);
    const seen = new Set<string>();
    for (const part of body.slice(am.index + am[1].length).split(/[,，、;]/)) {
      const v = part.trim();
      if (v === '') continue;
      const k = termKey(v);
      if (seen.has(k)) continue;
      seen.add(k);
      variants.push(v);
    }
  }
  head = head.trim();
  let category: GlossaryCategory | null = null;
  const cm = /[(（]([^()（）]+)[)）]$/.exec(head);
  if (cm && isCategory(cm[1].trim())) {
    category = cm[1].trim() as GlossaryCategory;
    head = head.slice(0, cm.index).trim();
  }
  const term = cleanTerm(head);
  if (termKey(term) === '') return null;
  return { term, category, variants, note };
}

export function renderGlossaryLine(e: Pick<GlossaryEntry, 'term' | 'category' | 'variants' | 'note'>): string {
  return (
    '- ' +
    e.term +
    (e.category ? ` (${e.category})` : '') +
    (e.variants.length > 0 ? ` ← ${e.variants.join(', ')}` : '') +
    (e.note ? ` — ${e.note}` : '')
  );
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

function eolOf(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/** Lines that may hold entries: outside frontmatter, fences and comments. Conflict markers are reported separately. */
function scanLines(lines: string[]): { entryLines: { i: number; e: Omit<GlossaryEntry, 'lines'> }[]; conflictMarkers: boolean } {
  const entryLines: { i: number; e: Omit<GlossaryEntry, 'lines'> }[] = [];
  let conflictMarkers = false;
  let i = 0;
  if (lines[0]?.trim() === '---') {
    let j = 1;
    while (j < lines.length && lines[j].trim() !== '---') j++;
    if (j < lines.length) i = j + 1;
  }
  let fence: string | null = null;
  let inComment = false;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (CONFLICT_RE.test(line)) {
      conflictMarkers = true;
      continue;
    }
    const t = line.trim();
    if (fence !== null) {
      if (t.startsWith(fence)) fence = null;
      continue;
    }
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    if (t.startsWith('```') || t.startsWith('~~~')) {
      fence = t.slice(0, 3);
      continue;
    }
    if (t.startsWith('<!--')) {
      if (!line.includes('-->')) inComment = true;
      continue;
    }
    const e = parseGlossaryLine(line);
    if (e) entryLines.push({ i, e });
  }
  return { entryLines, conflictMarkers };
}

export function parseGlossary(text: string): ParsedGlossary {
  const { entryLines, conflictMarkers } = scanLines(splitLines(text));
  const byKey = new Map<string, GlossaryEntry>();
  const entries: GlossaryEntry[] = [];
  let duplicateLines = 0;
  for (const { i, e } of entryLines) {
    const k = termKey(e.term);
    const prev = byKey.get(k);
    if (!prev) {
      const ne: GlossaryEntry = { ...e, variants: [...e.variants], lines: [i] };
      byKey.set(k, ne);
      entries.push(ne);
      continue;
    }
    duplicateLines++;
    prev.lines.push(i);
    const have = new Set(prev.variants.map(termKey));
    for (const v of e.variants) {
      if (!have.has(termKey(v))) {
        have.add(termKey(v));
        prev.variants.push(v);
      }
    }
    if (prev.category === null) prev.category = e.category;
    if (prev.note === null) prev.note = e.note;
  }

  const warnings: string[] = [];
  const owners = new Map<string, string[]>(); // variant key -> terms (as written)
  const display = new Map<string, string>();
  for (const e of entries) {
    for (const v of e.variants) {
      const k = termKey(v);
      if (!owners.has(k)) {
        owners.set(k, []);
        display.set(k, v);
      }
      owners.get(k)?.push(e.term);
    }
  }
  const termKeys = new Map<string, string>();
  for (const e of entries) termKeys.set(termKey(e.term), e.term);
  for (const [k, terms] of owners) {
    const v = display.get(k) as string;
    if (terms.length > 1) warnings.push(`‘${v}’가 ‘${terms[0]}’와 ‘${terms[1]}’ 두 용어의 틀린 표기로 적혀 있습니다.`);
    const other = termKeys.get(k);
    if (other !== undefined && terms.some((t) => termKey(t) !== k)) {
      warnings.push(`‘${v}’는 다른 용어의 바른 표기라 자동 교정에서 뺍니다.`);
    }
  }
  return { entries, duplicateLines, conflictMarkers, warnings };
}

// ------------------------------------------------------------------ edits

export interface GlossaryUpsert {
  term: string;
  category?: GlossaryCategory | null;
  variants?: string[];
  note?: string | null;
}

function dedupeVariants(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of list) {
    const t = v.trim();
    const k = termKey(t);
    if (t === '' || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

function sameFields(a: Omit<GlossaryEntry, 'lines'>, b: Omit<GlossaryEntry, 'lines'>): boolean {
  return (
    a.term === b.term &&
    a.category === b.category &&
    a.note === b.note &&
    a.variants.length === b.variants.length &&
    a.variants.every((v, i) => v === b.variants[i])
  );
}

export function upsertGlossaryEntry(
  text: string | null,
  u: GlossaryUpsert,
  mode: 'merge' | 'replace',
  oldTerm?: string,
): { text: string; changed: boolean; moved: { variant: string; from: string }[] } {
  const input = text ?? '';
  const base = input === '' ? GLOSSARY_TEMPLATE : input;
  const eol = eolOf(base);
  const lines = splitLines(base);
  const parsed = parseGlossary(base);
  const key = termKey(oldTerm ?? u.term);
  const newKey = termKey(u.term);
  const existing = parsed.entries.find((e) => termKey(e.term) === key);

  const variants = dedupeVariants(
    mode === 'merge' ? [...(existing?.variants ?? []), ...(u.variants ?? [])] : (u.variants ?? existing?.variants ?? []),
  ).filter((v) => termKey(v) !== newKey);
  const category =
    mode === 'merge' ? (u.category ?? existing?.category ?? null) : u.category !== undefined ? u.category : (existing?.category ?? null);
  const note = mode === 'merge' ? (u.note ?? existing?.note ?? null) : u.note !== undefined ? u.note : (existing?.note ?? null);
  const term = mode === 'merge' && existing ? existing.term : u.term;
  const fields = { term, category, variants, note };

  const edits = new Map<number, string | null>(); // line index -> replacement (null = delete)
  const moved: { variant: string; from: string }[] = [];

  // A variant listed by another entry moves here.
  const incoming = new Set(dedupeVariants(u.variants ?? []).map(termKey));
  for (const other of parsed.entries) {
    const ok = termKey(other.term);
    if (ok === key || ok === newKey) continue;
    const gone = other.variants.filter((v) => incoming.has(termKey(v)));
    if (gone.length === 0) continue;
    for (const v of gone) moved.push({ variant: v, from: other.term });
    const kept = other.variants.filter((v) => !incoming.has(termKey(v)));
    edits.set(other.lines[0], renderGlossaryLine({ ...other, variants: kept }));
    for (const l of other.lines.slice(1)) edits.set(l, null);
  }

  let insertAt: number | null = null;
  let appendTail = false;
  if (existing) {
    const cur: Omit<GlossaryEntry, 'lines'> = {
      term: existing.term,
      category: existing.category,
      variants: existing.variants,
      note: existing.note,
    };
    if (!(existing.lines.length === 1 && sameFields(cur, fields))) {
      edits.set(existing.lines[0], renderGlossaryLine(fields));
      for (const l of existing.lines.slice(1)) edits.set(l, null);
    }
  } else {
    const headingRe = new RegExp(`^##\\s+${GLOSSARY_SECTION}\\s*$`);
    const h = lines.findIndex((l) => headingRe.test(l));
    if (h < 0) {
      appendTail = true;
    } else {
      let end = lines.length;
      for (let i = h + 1; i < lines.length; i++) {
        if (/^#{1,2}\s/.test(lines[i])) {
          end = i;
          break;
        }
      }
      const inSection = parsed.entries.filter((e) => e.lines[0] > h && e.lines[0] < end);
      const after = inSection.find((e) => termKey(e.term).localeCompare(newKey, 'ko') > 0);
      if (after) {
        insertAt = after.lines[0];
      } else {
        let last = end - 1;
        while (last > h && lines[last].trim() === '') last--;
        if (last === h) insertAt = h + 1 < end && lines[h + 1].trim() === '' ? h + 2 : h + 1;
        else insertAt = last + 1;
      }
    }
  }

  const out: string[] = [];
  const newLine = renderGlossaryLine(fields);
  for (let i = 0; i < lines.length; i++) {
    if (insertAt === i) out.push(newLine);
    if (edits.has(i)) {
      const r = edits.get(i);
      if (r !== null && r !== undefined) out.push(r);
    } else out.push(lines[i]);
  }
  if (insertAt !== null && insertAt >= lines.length) out.push(newLine);
  let result = out.join(eol);
  if (appendTail) {
    result = result.replace(/\s+$/, '') + eol + eol + `## ${GLOSSARY_SECTION}` + eol + eol + newLine + eol;
  }
  return { text: result, changed: result !== input, moved };
}

export function removeGlossaryEntry(text: string, term: string): { text: string; changed: boolean } {
  const eol = eolOf(text);
  const lines = splitLines(text);
  const e = parseGlossary(text).entries.find((x) => termKey(x.term) === termKey(term));
  if (!e) return { text, changed: false };
  const drop = new Set(e.lines);
  const result = lines.filter((_, i) => !drop.has(i)).join(eol);
  return { text: result, changed: result !== text };
}

export function stripConflictMarkers(text: string): { text: string; changed: boolean } {
  const eol = eolOf(text);
  const result = splitLines(text)
    .filter((l) => !CONFLICT_RE.test(l))
    .join(eol);
  return { text: result, changed: result !== text };
}

// ------------------------------------------------------------------ validation

const BAD_TERM_RE = /[\r\n←→,[\]|^`]|<-|->|<!--|-->| — | -- /;
const BAD_VARIANT_RE = /[\r\n←→,，、;[\]|]|<-|->| — | -- /;

function cpLength(s: string): number {
  return Array.from(s).length;
}

export function validateGlossaryTerm(term: string): string | null {
  const t = term.trim();
  if (t === '') return '바른 표기를 입력해 주세요.';
  if (cpLength(t) > 60) return '바른 표기는 60자까지입니다.';
  if (BAD_TERM_RE.test(t)) return '바른 표기에 쓸 수 없는 문자가 있습니다.';
  return null;
}

/** The checks of `validateGlossaryVariant` that do not compare with the right form. */
export function validateVariantShape(variant: string): string | null {
  const v = variant.trim();
  if (cpLength(v) < 2) return '틀린 표기는 두 글자 이상이어야 합니다.';
  if (SPEAKER_LABEL_RE.test(v)) return '화자 이름표(화자1 등)는 용어로 고칠 수 없습니다.';
  if (BAD_VARIANT_RE.test(v)) return '틀린 표기에 쓸 수 없는 문자가 있습니다.';
  return null;
}

export function validateGlossaryVariant(variant: string, term: string): string | null {
  const v = variant.trim();
  if (cpLength(v) < 2) return '틀린 표기는 두 글자 이상이어야 합니다.';
  if (termKey(v) === termKey(term)) return '틀린 표기와 바른 표기가 같습니다.';
  return validateVariantShape(v);
}
